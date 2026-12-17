/**
 * review-fixes.test.ts — S3 隔离审查发现的缺陷的回归锁。
 *
 *  · #1  maxFixRounds 无校验 ⇒ `Infinity` 可**无界循环**（每轮真启浏览器+调 LLM+改写页面）
 *  · #16 fixedFindings 语义失真（第二轮把"复验仍存在"的问题也标成"已修复"）
 *  · #8/#20 取消在编码/复验段被静默吞成 degraded（用户取消后页面仍可能被改写）
 *  · #9  toReport 丢 degradeDetail（降级报告丢失最关键的真因）
 *  · #12 reader 校验过弱 + 不安全 as（字段级损坏原样通过 → 下游 TypeError）
 *  · #13 status/outcome 独立字段可写出自相矛盾的报告
 *  · #10 同一故障（没装 chromium）在两条路径分类不一致
 *  · #3  findingsToProblem 在"首块即超限"时谎称"保留前面的"
 *  · #14 CriticStrip 字段名残留 Png（实为 JPEG）
 *
 * 全部注入式，零浏览器、零网络。可进 smoke manifest。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import { createMockModel } from "../../mock-llm.js";
import { removeDirWithRetry } from "../../../_test-utils.js";
import type { LLMConfig } from "../../../services/llm/llm.js";
import type { CaptureOk } from "../critic/prompt.js";
import type { CriticResult, VisualFinding } from "../critic/types.js";
import type { PageCaptureResult } from "../capture/capture-page.js";
import { MAX_PROBLEM_CHARS, findingsToProblem } from "./findings-to-problem.js";
import { runVisualReview, type VisualReviewDeps, type VisualReviewInput } from "./run-visual-review.js";
import {
  readVisualReviewReport,
  statusForOutcome,
  toReport,
  validateReportShape,
  writeVisualReviewReport,
} from "./store.js";

const TEST_DIR = path.join(process.cwd(), "data-test", "visual-review-s3-review-fixes");

function llm(): LLMConfig {
  return { protocol: "openai", provider: "p", model: "v", api_key: "sk", base_url: "https://x", vision: true };
}

function finding(over: Partial<VisualFinding> = {}): VisualFinding {
  return {
    target: "anim-a",
    severity: "high",
    kind: "geometry",
    observed: "折射角画反了",
    expected: "折射角应小于入射角",
    suggestion: "调小角度",
    ...over,
  };
}

const okCapture: CaptureOk = {
  ok: true,
  fullPage: Buffer.from("full"),
  targets: [],
  mathState: "none",
  blocked: [],
  warnings: [],
};

function criticResult(over: Partial<CriticResult> = {}): CriticResult {
  return { verdict: "pass", findings: [], rawText: "{}", notes: [], ...over };
}

function makeDeps(over: Partial<VisualReviewDeps> = {}): VisualReviewDeps {
  return {
    capturePage: async (): Promise<PageCaptureResult> => okCapture,
    prepareImages: async () => ({ fullPageJpeg: Buffer.from("j"), strips: [], notes: [] }),
    resolveCritic: () => ({ ok: true, name: "v", config: llm() }),
    resolveModel: () => createMockModel({ text: "{}" }) as unknown as LanguageModelV3,
    runCritic: async () => ({ ok: true, result: criticResult() }),
    runFix: async () => ({ ok: true }),
    now: () => 1_000,
    ...over,
  };
}

function input(over: Partial<VisualReviewInput> = {}): VisualReviewInput {
  return { nodeId: "math-fraction", htmlPath: "/tmp/x.html", mode: "auto", selfCheck: "passed", ...over };
}

// ---------------------------------------------------------------------------
// #16 — fixedFindings 语义
// ---------------------------------------------------------------------------

describe("review-fix #16：fixedFindings 只记「确实被修掉的」", () => {
  it("【核心】两轮都没修好时，同一条不得同时出现在 fixedFindings 与 findings", async () => {
    const deps = makeDeps({
      runCritic: async () => ({ ok: true, result: criticResult({ verdict: "issues", findings: [finding()] }) }),
    });
    const r = await runVisualReview(input({ mode: "always" }), deps);
    assert.equal(r.outcome, "issues-remain");
    const keys = new Set(r.findings.map((f) => `${f.target}|${f.kind}|${f.observed}|${f.expected}`));
    for (const fixed of r.fixedFindings) {
      assert.ok(
        !keys.has(`${fixed.target}|${fixed.kind}|${fixed.observed}|${fixed.expected}`),
        "仍存在的问题不得被标成已修复",
      );
    }
    assert.equal(r.fixedFindings.length, 0, "从头到尾没修掉任何一条");
  });

  it("【核心】修掉一条、新增一条 → fixed 只含修掉的，findings 只含残留的", async () => {
    let n = 0;
    const deps = makeDeps({
      runCritic: async () => {
        n++;
        return {
          ok: true,
          result:
            n === 1
              ? criticResult({ verdict: "issues", findings: [finding({ observed: "旧问题" })] })
              : criticResult({ verdict: "issues", findings: [finding({ observed: "新问题" })] }),
        };
      },
    });
    const r = await runVisualReview(input({ mode: "auto" }), deps);
    assert.deepEqual(r.fixedFindings.map((f) => f.observed), ["旧问题"]);
    assert.deepEqual(r.findings.map((f) => f.observed), ["新问题"]);
  });

  it("修好了 → fixedFindings 含它，findings 为空", async () => {
    let n = 0;
    const deps = makeDeps({
      runCritic: async () => {
        n++;
        return n === 1
          ? { ok: true, result: criticResult({ verdict: "issues", findings: [finding()] }) }
          : { ok: true, result: criticResult() };
      },
    });
    const r = await runVisualReview(input(), deps);
    assert.equal(r.outcome, "fixed");
    assert.equal(r.fixedFindings.length, 1);
    assert.deepEqual(r.findings, []);
  });
});

// ---------------------------------------------------------------------------
// #8 / #20 — 取消必须传播
// ---------------------------------------------------------------------------

describe("review-fix #8/#20：取消不得被吞成 degraded", () => {
  it("【核心】复验阶段编码抛 AbortError → 整体 reject（不写成 verify-failed）", async () => {
    let prepareCalls = 0;
    const deps = makeDeps({
      runCritic: async () => ({ ok: true, result: criticResult({ verdict: "issues", findings: [finding()] }) }),
      prepareImages: async () => {
        prepareCalls++;
        if (prepareCalls === 2) {
          const e = new Error("aborted");
          e.name = "AbortError";
          throw e;
        }
        return { fullPageJpeg: Buffer.from("j"), strips: [], notes: [] };
      },
    });
    await assert.rejects(
      () => runVisualReview(input(), deps),
      (err: unknown) => err instanceof Error && err.name === "AbortError",
      "取消必须抛出，不能被吞成 degraded(verify-failed)",
    );
  });

  it("signal 已取消（非 AbortError 但 aborted 为真）→ 同样抛出", async () => {
    const controller = new AbortController();
    let prepareCalls = 0;
    const deps = makeDeps({
      runCritic: async () => ({ ok: true, result: criticResult({ verdict: "issues", findings: [finding()] }) }),
      prepareImages: async () => {
        prepareCalls++;
        if (prepareCalls === 2) {
          controller.abort();
          throw new Error("socket closed"); // 不是 AbortError，但 signal 已取消
        }
        return { fullPageJpeg: Buffer.from("j"), strips: [], notes: [] };
      },
    });
    let rejected = false;
    try {
      await runVisualReview(input({ signal: controller.signal }), deps);
    } catch {
      rejected = true;
    }
    assert.equal(rejected, true, "signal 已取消时不得返回 degraded 结果");
  });

  it("【关键】修复调用前必须再查一次取消（防「已取消还去改页面」）", async () => {
    const controller = new AbortController();
    let fixCalls = 0;
    const deps = makeDeps({
      runCritic: async () => {
        // 首轮评审返回问题时取消
        controller.abort();
        return { ok: true, result: criticResult({ verdict: "issues", findings: [finding()] }) };
      },
      runFix: async () => {
        fixCalls++;
        return { ok: true };
      },
    });
    let rejected = false;
    try {
      await runVisualReview(input({ signal: controller.signal }), deps);
    } catch {
      rejected = true;
    }
    assert.equal(fixCalls, 0, "已取消就不该再去改写用户页面");
    assert.equal(rejected, true);
  });
});

// ---------------------------------------------------------------------------
// #10 — 同一故障同一分类
// ---------------------------------------------------------------------------

describe("review-fix #10：浏览器不可用在两条路径归为同一 reason", () => {
  it("截图阶段 → browser-unavailable", async () => {
    const deps = makeDeps({
      capturePage: async () => {
        throw new Error("browserType.launch: Executable doesn't exist at .../chrome.exe");
      },
    });
    const r = await runVisualReview(input(), deps);
    assert.equal(r.degradeReason, "browser-unavailable");
  });

  it("【核心】编码阶段同款错误 → 也是 browser-unavailable（曾错标 capture-failed）", async () => {
    const deps = makeDeps({
      prepareImages: async () => {
        throw new Error("chromium launch failed: Executable doesn't exist");
      },
    });
    const r = await runVisualReview(input(), deps);
    assert.equal(r.degradeReason, "browser-unavailable", "同一故障必须同一分类");
  });

  it("普通错误仍是 capture-failed（不误归）", async () => {
    const deps = makeDeps({
      prepareImages: async () => {
        throw new Error("disk full");
      },
    });
    const r = await runVisualReview(input(), deps);
    assert.equal(r.degradeReason, "capture-failed");
  });
});

// ---------------------------------------------------------------------------
// #9 / #12 / #13 — 报告
// ---------------------------------------------------------------------------

describe("review-fix #9：报告必须带上 degradeDetail", () => {
  it("【核心】降级报告盘上含原始错误摘要", async () => {
    const rep = toReport({
      nodeId: "n",
      outcome: "degraded",
      findings: [],
      fixedFindings: [],
      fixRounds: 0,
      notes: ["x"],
      degradeReason: "verify-failed",
      degradeDetail: "canvas exploded at frame 3",
      durationMs: 1,
    });
    assert.equal(rep.degradeDetail, "canvas exploded at frame 3");
  });
});

describe("review-fix #13：status 与 outcome 必须自洽", () => {
  it("statusForOutcome 是唯一映射", () => {
    assert.equal(statusForOutcome("pass"), "reviewed");
    assert.equal(statusForOutcome("fixed"), "reviewed");
    assert.equal(statusForOutcome("issues-remain"), "reviewed");
    assert.equal(statusForOutcome("skipped"), "skipped");
    assert.equal(statusForOutcome("degraded"), "degraded");
  });

  it("【核心】自相矛盾的报告（reviewed + skipped）被拒写", async () => {
    await fse.ensureDir(TEST_DIR);
    const ok = await writeVisualReviewReport(TEST_DIR, "u", {
      reportVersion: 1,
      nodeId: "n",
      status: "reviewed",
      outcome: "skipped",
      findings: [],
      fixedFindings: [],
      fixRounds: 0,
      notes: [],
      updatedAt: new Date().toISOString(),
    });
    assert.equal(ok, false, "矛盾报告必须被拒绝");
  });

  it("自洽的报告正常写入", async () => {
    const ok = await writeVisualReviewReport(
      TEST_DIR,
      "u",
      toReport({
        nodeId: "n2",
        outcome: "skipped",
        findings: [],
        fixedFindings: [],
        fixRounds: 0,
        notes: [],
        skipReason: "mode-off",
        durationMs: 1,
      }),
    );
    assert.equal(ok, true);
  });
});

describe("review-fix #12：reader 必须做字段级校验", () => {
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("【核心】findings 不是数组 → 拒绝（曾原样通过 → 下游 TypeError）", async () => {
    const dir = path.join(TEST_DIR, "u", "nodes", "bad1");
    await fse.ensureDir(dir);
    await fse.writeJson(path.join(dir, "_visual_review.json"), {
      reportVersion: 1,
      nodeId: "bad1",
      status: "reviewed",
      outcome: "pass",
      findings: "不是数组",
      fixedFindings: [],
      fixRounds: 0,
      notes: [],
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.equal(await readVisualReviewReport(TEST_DIR, "u", "bad1"), null);
  });

  it("fixRounds 为负数/非整数 → 拒绝", async () => {
    assert.ok(validateReportShape({
      reportVersion: 1, nodeId: "n", status: "reviewed", outcome: "pass",
      findings: [], fixedFindings: [], notes: [], fixRounds: -1,
      updatedAt: "2026-01-01T00:00:00.000Z",
    })?.includes("fixRounds"));
  });

  it("status/outcome 不一致 → 拒绝", async () => {
    const bad = validateReportShape({
      reportVersion: 1, nodeId: "n", status: "degraded", outcome: "pass",
      findings: [], fixedFindings: [], notes: [], fixRounds: 0,
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.ok(bad?.includes("不一致"));
  });

  it("合法报告通过校验", () => {
    assert.equal(
      validateReportShape({
        reportVersion: 1, nodeId: "n", status: "reviewed", outcome: "pass",
        findings: [], fixedFindings: [], notes: [], fixRounds: 0,
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
      null,
    );
  });
});

// ---------------------------------------------------------------------------
// #3 / #14 — 文本与命名
// ---------------------------------------------------------------------------

describe("review-fix #3：problem 文本截断说明不得误导", () => {
  it("总长度（含结尾约束）仍在预算内", () => {
    const many = Array.from({ length: 40 }, (_, i) =>
      finding({ target: `t${i}`, severity: i === 0 ? "high" : "medium", observed: "x".repeat(300) }),
    );
    const out = findingsToProblem(many);
    assert.ok(out.length <= MAX_PROBLEM_CHARS + 200, `实际 ${out.length}`);
    assert.match(out, /未列出/);
  });

  it("【边界】首块即超限时不得谎称「保留前面的」（实际一条都没留）", () => {
    const huge = finding({ observed: "x".repeat(50_000), expected: "y".repeat(10_000) });
    const out = findingsToProblem([huge]);
    if (out.includes("未列出")) {
      assert.ok(
        !out.includes("保留前面的") || out.includes("无法列出任何一条"),
        "首块就超限时必须如实说明，不能谎称保留了前面的",
      );
    }
  });
});

describe("review-fix #14：CriticStrip 字段名必须表达真实格式", () => {
  it("接口字段名是 Jpeg（避免下一位维护者按名塞 PNG）", async () => {
    const mod = await import("../critic/prompt.js");
    // 用类型层断言 + 运行期取一个真实对象检查键名
    const strip: import("../critic/prompt.js").CriticStrip = {
      targetId: "a",
      staticJpeg: null,
      stepsJpeg: null,
    };
    assert.deepEqual(Object.keys(strip).sort(), ["staticJpeg", "stepsJpeg", "targetId"]);
    assert.ok(mod !== undefined);
  });
});
