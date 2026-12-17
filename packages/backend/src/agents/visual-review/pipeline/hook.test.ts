/**
 * hook.test.ts — S4：接线层（决策 / 并发 / 落地 / 报告文本）。
 *
 * 覆盖 D1（9 取值）、D2（3）、D3（5）、D4（4）。全部依赖注入 ⇒ 零浏览器、零网络。
 *
 * 本文件锁住三条审计结论：
 *  · 门**只读** `visual_review_mode`（照抄 single-file 门会让功能在默认 simple 下静默失效）
 *  · **不得**用"有没有 .animation-container"决定是否截图
 *  · `page:quiz`/`page:exercise` **只报告不自动修**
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
import type { VisualReviewDeps } from "./run-visual-review.js";
import type { VisualReviewResult } from "./types.js";
import {
  DEFAULT_VISUAL_REVIEW_CONCURRENCY,
  REPORT_ONLY_NODE_TYPES,
  SYSTEM_MANAGED_NODE_TYPES,
  activeVisualReviews,
  decideHook,
  renderVisualReviewReport,
  runVisualReviewForNode,
  visualReviewConcurrency,
} from "./hook.js";
import { readVisualReviewReport } from "./store.js";

const TEST_DIR = path.join(process.cwd(), "data-test", "visual-review-hook");
const USER = "u1";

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

function baseInput(over: Record<string, unknown> = {}) {
  return {
    userId: USER,
    dataDir: TEST_DIR,
    nodeId: "math-fraction",
    nodeType: "page:intro",
    htmlPath: "/tmp/x.html",
    visualReviewMode: "auto" as const,
    reviewAnimationMode: "auto" as const,
    selfCheck: "not-applicable" as const,
    ...over,
  };
}

// ---------------------------------------------------------------------------
// D1 决策（纯函数）
// ---------------------------------------------------------------------------

describe("hook / D1 钩子决策", () => {
  it("① 视觉开关 off → 不跑（**不启浏览器**）", () => {
    const d = decideHook({
      visualReviewMode: "off",
      reviewAnimationMode: "auto",
      nodeType: "page:intro",
      selfCheck: "not-applicable",
    });
    assert.equal(d.run, false);
    assert.equal(d.skipReason, "mode-off");
  });

  it("② 动画开关 off → 视觉一并停（决策 D-3）", () => {
    const d = decideHook({
      visualReviewMode: "auto",
      reviewAnimationMode: "off",
      nodeType: "page:intro",
      selfCheck: "not-applicable",
    });
    assert.equal(d.run, false);
    assert.equal(d.skipReason, "animation-review-off");
    assert.match(d.note ?? "", /动画审核已关闭/);
  });

  it("③ page:wrongbook → 跳过（系统托管，禁 LLM 生成）", () => {
    const d = decideHook({
      visualReviewMode: "auto",
      reviewAnimationMode: "auto",
      nodeType: "page:wrongbook",
      selfCheck: "not-applicable",
    });
    assert.equal(d.run, false);
    assert.equal(d.skipReason, "wrongbook-skip");
    assert.deepEqual([...SYSTEM_MANAGED_NODE_TYPES], ["page:wrongbook"]);
  });

  it("④ page:quiz / page:exercise → **跑但不自动修**", () => {
    for (const t of REPORT_ONLY_NODE_TYPES) {
      const d = decideHook({
        visualReviewMode: "auto",
        reviewAnimationMode: "auto",
        nodeType: t,
        selfCheck: "not-applicable",
      });
      assert.equal(d.run, true, `${t} 应仍被审核`);
      assert.equal(d.allowAutoFix, false, `${t} 只报告不自动修`);
    }
  });

  it("⑤ 普通页面 → 跑且允许自动修", () => {
    for (const t of ["page:intro", "page:reference", "knowledge", undefined]) {
      const d = decideHook({
        visualReviewMode: "auto",
        reviewAnimationMode: "auto",
        nodeType: t,
        selfCheck: "not-applicable",
      });
      assert.equal(d.run, true, `${String(t)} 应跑`);
      assert.equal(d.allowAutoFix, true);
    }
  });

  it("⑥ self_check 未通过 / 未知 → 跳过", () => {
    for (const s of ["failed", "unknown"] as const) {
      const d = decideHook({
        visualReviewMode: "auto",
        reviewAnimationMode: "auto",
        nodeType: "page:intro",
        selfCheck: s,
      });
      assert.equal(d.run, false, `selfCheck=${s} 应跳过`);
    }
  });

  it("⑦【关键】self_check = not-applicable（主 Agent 路径）→ **跑**", () => {
    // 这是 S3 的设计缺陷所在：主 Agent 没有 self_check，
    // 若把它当 "unknown" 跳过，功能在默认 simple 模式下永远不会跑。
    const d = decideHook({
      visualReviewMode: "auto",
      reviewAnimationMode: "auto",
      nodeType: "page:intro",
      selfCheck: "not-applicable",
    });
    assert.equal(d.run, true, "主 Agent 路径必须能跑");
  });

  it("⑧ mode=always 同样跑", () => {
    const d = decideHook({
      visualReviewMode: "always",
      reviewAnimationMode: "auto",
      nodeType: "page:intro",
      selfCheck: "not-applicable",
    });
    assert.equal(d.run, true);
  });

  it("⑨ 优先级：视觉 off 优先于动画 off 优先于 wrongbook", () => {
    const d = decideHook({
      visualReviewMode: "off",
      reviewAnimationMode: "off",
      nodeType: "page:wrongbook",
      selfCheck: "failed",
    });
    assert.equal(d.skipReason, "mode-off", "最先判视觉开关");
  });

  it("【审计锁】决策只看 visual_review_mode，不看 intro_generation_mode", () => {
    // 决策签名里**根本没有** introGenerationMode —— 若将来有人加回这个门，
    // 这条用例的签名断言会失败，提醒他默认 simple 会让功能静默失效。
    const keys = Object.keys(
      decideHook({ visualReviewMode: "auto", reviewAnimationMode: "auto", nodeType: "x", selfCheck: "passed" }),
    );
    assert.ok(!keys.some((k) => /intro/i.test(k)));
    assert.deepEqual(keys.sort(), ["allowAutoFix", "run"]);
  });
});

// ---------------------------------------------------------------------------
// D2 并发
// ---------------------------------------------------------------------------

describe("hook / D2 并发", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("默认并发上限为 2（决策 D1）", () => {
    assert.equal(DEFAULT_VISUAL_REVIEW_CONCURRENCY, 2);
    assert.equal(visualReviewConcurrency(), 2);
  });

  it("【关键】多个节点同时审核时，同时在跑的 pipeline 不超过 2", async () => {
    let inFlight = 0;
    let peak = 0;
    const deps = makeDeps({
      capturePage: async (): Promise<PageCaptureResult> => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 20));
        inFlight--;
        return okCapture;
      },
    });

    await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        runVisualReviewForNode(baseInput({ nodeId: `n${i}` }), deps),
      ),
    );
    assert.ok(peak <= 2, `同时在跑的数量不得超过 2，实际峰值 ${peak}`);
    assert.ok(peak >= 1);
  });

  it("跑完后不残留占用（信号量正确释放）", async () => {
    await runVisualReviewForNode(baseInput(), makeDeps());
    assert.equal(activeVisualReviews(), 0);
  });

  it("排队期间取消 → 该节点抛出，不进入 pipeline", async () => {
    const controller = new AbortController();
    const slow = makeDeps({
      capturePage: async (): Promise<PageCaptureResult> => {
        await new Promise((r) => setTimeout(r, 30));
        return okCapture;
      },
    });

    // 先占满 2 个并发
    const running = [0, 1].map((i) =>
      runVisualReviewForNode(baseInput({ nodeId: `hold${i}` }), slow),
    );
    // 第 3 个必然排队
    const queued = runVisualReviewForNode(
      baseInput({ nodeId: "queued", signal: controller.signal }),
      slow,
    );
    controller.abort();

    await assert.rejects(() => queued, (err: unknown) => err instanceof Error && err.name === "AbortError");
    await Promise.all(running);
  });
});

// ---------------------------------------------------------------------------
// D3 结果消费与落地
// ---------------------------------------------------------------------------

describe("hook / D3 结果落地", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("跳过时**也要落盘**（用户要能分清为什么没审）", async () => {
    const out = await runVisualReviewForNode(
      baseInput({ visualReviewMode: "off" }),
      makeDeps(),
    );
    assert.equal(out.decision.run, false);
    assert.equal(out.reportWritten, true);

    const rep = await readVisualReviewReport(TEST_DIR, USER, "math-fraction");
    assert.ok(rep !== null);
    assert.equal(rep!.status, "skipped");
    assert.equal(rep!.skipReason, "mode-off");
  });

  it("动画开关关闭时报告里也留痕", async () => {
    await runVisualReviewForNode(baseInput({ reviewAnimationMode: "off" }), makeDeps());
    const rep = await readVisualReviewReport(TEST_DIR, USER, "math-fraction");
    assert.equal(rep!.status, "skipped");
    assert.ok(rep!.notes.some((n) => n.includes("动画审核已关闭")));
  });

  it("wrongbook 跳过且报告留痕", async () => {
    await runVisualReviewForNode(baseInput({ nodeType: "page:wrongbook" }), makeDeps());
    const rep = await readVisualReviewReport(TEST_DIR, USER, "math-fraction");
    assert.equal(rep!.status, "skipped");
    assert.ok(rep!.notes.some((n) => n.includes("错题本")));
  });

  it("正常审核 → reportWritten 为真且报告是 reviewed", async () => {
    const out = await runVisualReviewForNode(baseInput(), makeDeps());
    assert.equal(out.reportWritten, true);
    assert.equal(out.result?.outcome, "pass");
    const rep = await readVisualReviewReport(TEST_DIR, USER, "math-fraction");
    assert.equal(rep!.status, "reviewed");
    assert.equal(rep!.outcome, "pass");
  });

  it("【关键】quiz 类节点跑审核但**修复轮数为 0**（只报告）", async () => {
    let fixCalls = 0;
    const deps = makeDeps({
      runCritic: async () => ({ ok: true, result: criticResult({ verdict: "issues", findings: [finding()] }) }),
      runFix: async () => {
        fixCalls++;
        return { ok: true };
      },
    });
    const out = await runVisualReviewForNode(baseInput({ nodeType: "page:quiz" }), deps);
    assert.equal(fixCalls, 0, "quiz 类不得自动改页面");
    assert.equal(out.result?.outcome, "issues-remain");
    assert.equal(out.result?.fixRounds, 0);
  });

  it("普通页面同样输入 → 会走修复（对照）", async () => {
    let fixCalls = 0;
    let n = 0;
    const deps = makeDeps({
      runCritic: async () => {
        n++;
        return n === 1
          ? { ok: true, result: criticResult({ verdict: "issues", findings: [finding()] }) }
          : { ok: true, result: criticResult() };
      },
      runFix: async () => {
        fixCalls++;
        return { ok: true };
      },
    });
    const out = await runVisualReviewForNode(baseInput({ nodeType: "page:intro" }), deps);
    assert.equal(fixCalls, 1);
    assert.equal(out.result?.outcome, "fixed");
  });

  it("【容错】报告写不进去不影响返回（只 reportWritten=false）", async () => {
    // dataDir 指向一个不存在且无法创建的位置（用文件占位当目录）
    const bogus = path.join(TEST_DIR, "not-a-dir");
    await fse.outputFile(bogus, "x");
    const out = await runVisualReviewForNode(baseInput({ dataDir: bogus }), makeDeps());
    assert.equal(out.reportWritten, false);
    assert.equal(out.result?.outcome, "pass", "主流程不受影响");
  });
});

// ---------------------------------------------------------------------------
// D4 报告文本
// ---------------------------------------------------------------------------

describe("hook / D4 报告文本", () => {
  function res(over: Partial<VisualReviewResult> = {}): VisualReviewResult {
    return {
      nodeId: "n",
      outcome: "pass",
      findings: [],
      fixedFindings: [],
      fixRounds: 0,
      notes: [],
      durationMs: 1,
      ...over,
    };
  }

  it("pass 且无 findings → 空串（不打扰用户）", () => {
    assert.equal(renderVisualReviewReport(res()), "");
  });

  it("pass 但有 low 观察 → 提一句", () => {
    const t = renderVisualReviewReport(res({ findings: [finding({ severity: "low" })] }));
    assert.match(t, /轻微观察/);
  });

  it("fixed → 交代修了几个", () => {
    const t = renderVisualReviewReport(res({ outcome: "fixed", fixedFindings: [finding()] }));
    assert.match(t, /已自动修复/);
  });

  it("issues-remain → 列出未解决的问题", () => {
    const t = renderVisualReviewReport(
      res({ outcome: "issues-remain", findings: [finding({ observed: "角度画反了" })] }),
    );
    assert.match(t, /未解决/);
    assert.match(t, /角度画反了/);
  });

  it("skipped → 说明为什么没审（用户能自救）", () => {
    const t = renderVisualReviewReport(
      res({ outcome: "skipped", skipReason: "critic-unavailable", notes: ["请去勾选支持图片的模型"] }),
    );
    assert.match(t, /未执行/);
    assert.match(t, /勾选支持图片/);
  });

  it("degraded → 说明未完成 + 页面不受影响", () => {
    const t = renderVisualReviewReport(res({ outcome: "degraded", degradeReason: "capture-failed" }));
    assert.match(t, /未能完成/);
    assert.match(t, /页面本身不受影响/);
  });

  it("【审计锁】degraded 文本不得说页面失败", () => {
    const t = renderVisualReviewReport(res({ outcome: "degraded", degradeReason: "verify-failed" }));
    assert.ok(!/页面.*失败/.test(t), "降级不等于页面失败");
  });

  it("【审查修复 #7b】skipped 文本必须说明**为什么**没审", () => {
    // 早先只拼 notes，而 hook 自造的 skipped 结果 notes 为空 ⇒ 用户只看到"本次未执行。"
    for (const [reason, expect] of [
      ["mode-off", /视觉审核已关闭/],
      ["self-check-failed", /结构自检未通过/],
      ["critic-unavailable", /勾选/],
    ] as const) {
      const t = renderVisualReviewReport(res({ outcome: "skipped", skipReason: reason }));
      assert.match(t, expect, `skipReason=${reason} 必须给出可自救的说明`);
    }
  });

  it("【审查修复 #5】degraded 文本**仍要列出 findings**（不能只说未能完成）", () => {
    const t = renderVisualReviewReport(
      res({
        outcome: "degraded",
        degradeReason: "verify-failed",
        findings: [finding({ observed: "折射角画反了" })],
      }),
    );
    assert.match(t, /折射角画反了/, "真实缺陷不能被「未能完成」吞掉");
    assert.match(t, /未经验证/, "必须标明这些结论未经验证");
  });
});

// ---------------------------------------------------------------------------
// 审查修复：noAutoFix 与 generationPath
// ---------------------------------------------------------------------------

describe("hook / 审查修复 #2：noAutoFix 必须省掉整轮复验", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("【核心】noAutoFix=true 时不调修复、不跑复验（只截一次图）", async () => {
    let captureCalls = 0;
    let fixCalls = 0;
    const deps = makeDeps({
      capturePage: async (): Promise<PageCaptureResult> => {
        captureCalls++;
        return okCapture;
      },
      runCritic: async () => ({ ok: true, result: criticResult({ verdict: "issues", findings: [finding()] }) }),
      runFix: async () => {
        fixCalls++;
        return { ok: true };
      },
    });
    const out = await runVisualReviewForNode(baseInput({ noAutoFix: true, nodeType: "page:intro" }), deps);
    assert.equal(fixCalls, 0, "不做事后改写");
    assert.equal(captureCalls, 1, "也不该再跑一轮复验截图");
    assert.equal(out.result?.outcome, "issues-remain");
    assert.equal(out.result?.findings.length, 1, "findings 必须原样保留给 Agent");
  });

  it("【关键】noAutoFix 时 findings 不会被 degraded 吞掉", async () => {
    // 若不传 noAutoFix：会走修复+复验，复验截图失败 ⇒ degraded(verify-failed)
    // ⇒ 报告的 degraded 分支若不列 findings，真实问题就消失了
    const deps = makeDeps({
      runCritic: async () => ({ ok: true, result: criticResult({ verdict: "issues", findings: [finding()] }) }),
    });
    const withFlag = await runVisualReviewForNode(baseInput({ noAutoFix: true }), deps);
    assert.equal(withFlag.result?.outcome, "issues-remain");
    assert.match(renderVisualReviewReport(withFlag.result!), /折射角画反了/);
  });

  it("对照：不传 noAutoFix 的普通页面会走修复", async () => {
    let n = 0;
    const deps = makeDeps({
      runCritic: async () => {
        n++;
        return n === 1
          ? { ok: true, result: criticResult({ verdict: "issues", findings: [finding()] }) }
          : { ok: true, result: criticResult() };
      },
    });
    const out = await runVisualReviewForNode(baseInput({ nodeType: "page:intro" }), deps);
    assert.equal(out.result?.outcome, "fixed");
  });
});

describe("hook / 审查修复 #1：generationPath 必须真的到达 critic", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("【核心】prompt 文本里含页面来源说明（不再是死参数）", async () => {
    let capturedPrompt = "";
    const deps = makeDeps({
      runCritic: async (input) => {
        capturedPrompt = (input as { prompt: { userText: string } }).prompt.userText;
        return { ok: true, result: criticResult() };
      },
    });
    await runVisualReviewForNode(
      baseInput({ generationPath: "main-agent-simple", noAutoFix: true }),
      deps,
    );
    assert.match(capturedPrompt, /页面来源/, "必须把来源告诉 critic");
    assert.match(capturedPrompt, /空占位符是非法的/, "simple 模式下空占位应报缺失");
  });

  it("【关键】不同来源给出**相反**的判定指引（§17.8.9 三方矛盾）", async () => {
    const prompts: Record<string, string> = {};
    for (const path of ["main-agent-simple", "page-gen-subagent"] as const) {
      const deps = makeDeps({
        runCritic: async (input) => {
          prompts[path] = (input as { prompt: { userText: string } }).prompt.userText;
          return { ok: true, result: criticResult() };
        },
      });
      await runVisualReviewForNode(baseInput({ generationPath: path, noAutoFix: true }), deps);
    }
    assert.match(prompts["main-agent-simple"], /空占位符是非法的/);
    assert.match(prompts["page-gen-subagent"], /空占位符是合法的/);
    assert.notEqual(prompts["main-agent-simple"], prompts["page-gen-subagent"]);
  });

  it("未提供来源时明确说「无法判断」，而不是默认当缺失", async () => {
    let capturedPrompt = "";
    const deps = makeDeps({
      runCritic: async (input) => {
        capturedPrompt = (input as { prompt: { userText: string } }).prompt.userText;
        return { ok: true, result: criticResult() };
      },
    });
    await runVisualReviewForNode(baseInput({ noAutoFix: true }), deps);
    assert.match(capturedPrompt, /未提供/);
    assert.match(capturedPrompt, /不要\*\*直接判/);
  });
});
