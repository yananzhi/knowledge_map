/**
 * run-visual-review.test.ts — S3.1 / S3.3 / S3.4：pipeline 编排。
 *
 * 覆盖 D1（三层门禁，8 取值）、D2（失败语义，6 取值）、D3（findings→修复，5 取值）、
 * D4（复验循环，5 取值）。**全部依赖注入** ⇒ 零浏览器、零网络、零真实模型。
 *
 * 本阶段最重要的一条不变量：**没有任何路径返回"页面失败"**（§17.8.7）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import { createMockModel } from "../../mock-llm.js";
import type { LLMConfig } from "../../../services/llm/llm.js";
import type { CaptureOk } from "../critic/prompt.js";
import type { CriticResult, VisualFinding } from "../critic/types.js";
import type { PageCaptureResult } from "../capture/capture-page.js";
import {
  HARD_MAX_FIX_ROUNDS,
  clampFixRounds,
  fixRoundsForMode,
  runVisualReview,
  type VisualReviewDeps,
  type VisualReviewInput,
} from "./run-visual-review.js";

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------

function llm(): LLMConfig {
  return {
    protocol: "openai",
    provider: "p",
    model: "vision-model",
    api_key: "sk-x",
    base_url: "https://x",
    vision: true,
  };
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

function result(over: Partial<CriticResult> = {}): CriticResult {
  return { verdict: "pass", findings: [], rawText: "{}", notes: [], ...over };
}

interface CallLog {
  capture: number;
  prepare: number;
  critic: number;
  fix: number;
  fixProblems: string[];
}

/** 造一套假依赖；可用 over 覆盖任意一项。 */
function makeDeps(over: Partial<VisualReviewDeps> = {}): { deps: VisualReviewDeps; calls: CallLog } {
  const calls: CallLog = { capture: 0, prepare: 0, critic: 0, fix: 0, fixProblems: [] };
  const deps: VisualReviewDeps = {
    capturePage: async (): Promise<PageCaptureResult> => {
      calls.capture++;
      return okCapture;
    },
    prepareImages: async () => {
      calls.prepare++;
      return { fullPageJpeg: Buffer.from("jpeg"), strips: [], notes: [] };
    },
    resolveCritic: () => ({ ok: true, name: "vision-model", config: llm() }),
    resolveModel: () => createMockModel({ text: "{}" }) as unknown as LanguageModelV3,
    runCritic: async () => {
      calls.critic++;
      return { ok: true, result: result() };
    },
    runFix: async (problem) => {
      calls.fix++;
      calls.fixProblems.push(problem);
      return { ok: true };
    },
    now: () => 1_000,
    ...over,
  };
  return { deps, calls };
}

function input(over: Partial<VisualReviewInput> = {}): VisualReviewInput {
  return {
    nodeId: "math-fraction",
    htmlPath: "/tmp/x/math-fraction.html",
    mode: "auto",
    selfCheck: "passed",
    ...over,
  };
}

const simplest = (): Parameters<typeof createMockModel>[0] => ({ text: '{"verdict":"pass","findings":[]}' });

// ---------------------------------------------------------------------------
// D1 三层门禁
// ---------------------------------------------------------------------------

describe("pipeline / D1 三层门禁", () => {
  it("① mode=off → skipped(mode-off)，**绝不启浏览器**", async () => {
    const { deps, calls } = makeDeps();
    const r = await runVisualReview(input({ mode: "off" }), deps);
    assert.equal(r.outcome, "skipped");
    assert.equal(r.skipReason, "mode-off");
    assert.equal(calls.capture, 0, "off 档不得截图");
    assert.equal(calls.critic, 0);
  });

  it("② self_check 未通过 → skipped，不启浏览器", async () => {
    const { deps, calls } = makeDeps();
    const r = await runVisualReview(input({ selfCheck: "failed" }), deps);
    assert.equal(r.outcome, "skipped");
    assert.equal(r.skipReason, "self-check-failed");
    assert.equal(calls.capture, 0);
  });

  it("③ self_check 状态未知 → skipped（**fail-closed**）", async () => {
    const { deps, calls } = makeDeps();
    const r = await runVisualReview(input({ selfCheck: "unknown" }), deps);
    assert.equal(r.outcome, "skipped");
    assert.equal(r.skipReason, "self-check-unknown");
    assert.equal(calls.capture, 0, "拿不到自检结果就不该评一张必然有结构问题的图");
  });

  it("④ 能力门不可用 → skipped，且**在截图之前**拦住", async () => {
    const { deps, calls } = makeDeps({
      resolveCritic: () => ({ ok: false, reason: "no-vision-capable-llm", hint: "请去勾选支持图片的模型" }),
    });
    const r = await runVisualReview(input(), deps);
    assert.equal(r.outcome, "skipped");
    assert.equal(r.skipReason, "critic-unavailable");
    assert.ok(r.notes.some((n) => n.includes("勾选")), "hint 必须传给用户");
    assert.equal(calls.capture, 0, "**能力门在截图之前**，不能白启浏览器");
  });

  it("⑤ auto → 跑，且修复轮数上限为 1", async () => {
    const { deps } = makeDeps();
    const r = await runVisualReview(input({ mode: "auto" }), deps);
    assert.equal(r.outcome, "pass");
    assert.equal(fixRoundsForMode("auto"), 1);
  });

  it("⑥ always → 修复轮数上限为 2", async () => {
    assert.equal(fixRoundsForMode("always"), 2);
    assert.equal(fixRoundsForMode("off"), 1, "off 用不到，但不应返回 0 造成死循环风险");
  });

  it("⑦ 浏览器不可用 → degraded(browser-unavailable)，**不是 failed**", async () => {
    const { deps } = makeDeps({
      capturePage: async () => {
        throw new Error("chromium launch failed: Executable doesn't exist");
      },
    });
    const r = await runVisualReview(input(), deps);
    assert.equal(r.outcome, "degraded");
    assert.equal(r.degradeReason, "browser-unavailable");
    assert.notEqual(r.outcome as string, "failed");
  });

  it("⑧ 取消（signal 已 abort）→ 立刻抛出，不启浏览器", async () => {
    const { deps, calls } = makeDeps();
    const c = new AbortController();
    c.abort();
    await assert.rejects(
      () => runVisualReview(input({ signal: c.signal }), deps),
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );
    assert.equal(calls.capture, 0);
  });
});

// ---------------------------------------------------------------------------
// D2 失败语义（§17.8.7：绝不标 failed）
// ---------------------------------------------------------------------------

describe("pipeline / D2 失败语义", () => {
  it("页面文件不存在 → degraded(capture-failed)，**不抛**", async () => {
    const { deps } = makeDeps({
      capturePage: async () => ({ ok: false, reason: "file-missing", detail: "no such file" }),
    });
    const r = await runVisualReview(input(), deps);
    assert.equal(r.outcome, "degraded");
    assert.equal(r.degradeReason, "capture-failed");
    assert.ok(r.degradeDetail?.includes("file-missing"));
  });

  it("图像编码失败 → degraded，不抛", async () => {
    const { deps } = makeDeps({
      prepareImages: async () => {
        throw new Error("canvas boom");
      },
    });
    const r = await runVisualReview(input(), deps);
    assert.equal(r.outcome, "degraded");
    assert.equal(r.degradeReason, "capture-failed");
  });

  it("critic 瞬时失败 → degraded(critic-call-failed)", async () => {
    const { deps } = makeDeps({
      runCritic: async () => ({ ok: false, reason: "call-failed", detail: "504 gateway timeout" }),
    });
    const r = await runVisualReview(input(), deps);
    assert.equal(r.outcome, "degraded");
    assert.equal(r.degradeReason, "critic-call-failed");
  });

  it("【语义】critic 能力缺失 → **skipped**（这是门禁问题，不是基础设施故障）", async () => {
    const { deps } = makeDeps({
      runCritic: async () => ({
        ok: false,
        reason: "vision-capability",
        detail: "does not support image",
        hint: "该模型似不支持图片输入，请改用支持图片的模型。",
      }),
    });
    const r = await runVisualReview(input(), deps);
    assert.equal(r.outcome, "skipped", "能力缺失是 skip 而非 degrade");
    assert.equal(r.skipReason, "critic-unavailable");
    assert.ok(r.notes.some((n) => n.includes("不支持图片")));
  });

  it("【语义】已熔断 → 同样 skipped", async () => {
    const { deps } = makeDeps({
      runCritic: async () => ({ ok: false, reason: "breaker-open", detail: "breaker open", hint: "已跳过" }),
    });
    const r = await runVisualReview(input(), deps);
    assert.equal(r.outcome, "skipped");
    assert.equal(r.skipReason, "critic-unavailable");
  });

  it("【关键】critic 输出无法解析 → degraded，**不等于审核通过**", async () => {
    const { deps } = makeDeps({
      runCritic: async () => ({ ok: true, result: result({ verdict: "error", notes: ["解析不出 JSON"] }) }),
    });
    const r = await runVisualReview(input(), deps);
    assert.equal(r.outcome, "degraded");
    assert.equal(r.degradeReason, "critic-unparsable");
    assert.equal(r.fixRounds, 0, "解析失败不得触发修复");
  });

  it("critic 抛异常 → degraded，不抛给调用方", async () => {
    const { deps } = makeDeps({
      runCritic: async () => {
        throw new Error("unexpected socket error");
      },
    });
    const r = await runVisualReview(input(), deps);
    assert.equal(r.outcome, "degraded");
    assert.equal(r.degradeReason, "critic-call-failed");
  });

  it("【总不变量】所有失败路径的 outcome 都不是 failed", async () => {
    const scenarios: Partial<VisualReviewDeps>[] = [
      { capturePage: async () => ({ ok: false, reason: "file-missing", detail: "x" }) },
      { capturePage: async () => { throw new Error("boom"); } },
      { prepareImages: async () => { throw new Error("boom"); } },
      { runCritic: async () => ({ ok: false, reason: "call-failed", detail: "x" }) },
      { runCritic: async () => { throw new Error("boom"); } },
      { resolveCritic: () => ({ ok: false, reason: "mode-off", hint: "x" }) },
    ];
    for (const [i, over] of scenarios.entries()) {
      const { deps } = makeDeps(over);
      const r = await runVisualReview(input(), deps);
      assert.notEqual(r.outcome as string, "failed", `场景 ${i} 不得返回 failed`);
      assert.ok(["skipped", "degraded"].includes(r.outcome), `场景 ${i} 实际 ${r.outcome}`);
    }
  });
});

// ---------------------------------------------------------------------------
// D3 findings → 修复
// ---------------------------------------------------------------------------

describe("pipeline / D3 findings → 修复", () => {
  it("无 findings（pass）→ **不调修复**", async () => {
    const { deps, calls } = makeDeps();
    const r = await runVisualReview(input(), deps);
    assert.equal(r.outcome, "pass");
    assert.equal(calls.fix, 0);
    assert.equal(calls.capture, 1, "只截一次图");
  });

  it("只有 low → **不调修复**（不值得为它动页面）", async () => {
    const { deps, calls } = makeDeps({
      runCritic: async () => ({ ok: true, result: result({ verdict: "issues", findings: [finding({ severity: "low" })] }) }),
      capturePage: async (): Promise<PageCaptureResult> => okCapture,
    });
    const r = await runVisualReview(input(), deps);
    assert.equal(calls.fix, 0, "low 不触发修复");
    assert.equal(r.outcome, "pass", "没有值得修的问题即视为 pass");
    assert.equal(r.findings.length, 1, "但仍要如实报告这条 low");
  });

  it("有 high → 调修复，problem 文本含该 finding", async () => {
    let criticCall = 0;
    const { deps, calls } = makeDeps({
      runCritic: async () => {
        criticCall++;
        return criticCall === 1
          ? { ok: true, result: result({ verdict: "issues", findings: [finding()] }) }
          : { ok: true, result: result() };
      },
    });
    const r = await runVisualReview(input(), deps);
    assert.equal(calls.fix, 1);
    assert.match(calls.fixProblems[0], /折射角画反了/);
    assert.equal(r.outcome, "fixed");
  });

  it("修复返回失败 → degraded(fix-failed)，保留 findings", async () => {
    const { deps } = makeDeps({
      runCritic: async () => ({ ok: true, result: result({ verdict: "issues", findings: [finding()] }) }),
      runFix: async () => ({ ok: false, detail: "模型拒绝修改" }),
    });
    const r = await runVisualReview(input(), deps);
    assert.equal(r.outcome, "degraded");
    assert.equal(r.degradeReason, "fix-failed");
    assert.equal(r.findings.length, 1, "findings 必须保留供报告");
  });

  it("修复抛异常 → degraded，不抛给调用方", async () => {
    const { deps } = makeDeps({
      runCritic: async () => ({ ok: true, result: result({ verdict: "issues", findings: [finding()] }) }),
      runFix: async () => {
        throw new Error("agent exploded");
      },
    });
    const r = await runVisualReview(input(), deps);
    assert.equal(r.outcome, "degraded");
    assert.equal(r.degradeReason, "fix-failed");
  });

  it("修复失败时**不重试**（避免放大）", async () => {
    // 注意：覆盖 runFix 后不会走 makeDeps 的计数器，必须自己数
    let fixCalls = 0;
    const { deps } = makeDeps({
      runCritic: async () => ({ ok: true, result: result({ verdict: "issues", findings: [finding()] }) }),
      runFix: async () => {
        fixCalls++;
        return { ok: false, detail: "x" };
      },
    });
    const r = await runVisualReview(input({ mode: "always" }), deps);
    assert.equal(fixCalls, 1, "always 档也不该在修复失败后重试");
    assert.equal(r.outcome, "degraded");
  });
});

// ---------------------------------------------------------------------------
// D4 复验循环
// ---------------------------------------------------------------------------

describe("pipeline / D4 复验循环", () => {
  /** 第一轮有问题、复验通过。 */
  function fixedOnce() {
    let n = 0;
    return async () => {
      n++;
      return n === 1
        ? { ok: true as const, result: result({ verdict: "issues" as const, findings: [finding()] }) }
        : { ok: true as const, result: result() };
    };
  }

  it("K=1：修 1 次 → 复验通过 → outcome=fixed", async () => {
    const { deps, calls } = makeDeps({ runCritic: fixedOnce() });
    const r = await runVisualReview(input({ mode: "auto" }), deps);
    assert.equal(r.outcome, "fixed");
    assert.equal(r.fixRounds, 1);
    assert.equal(calls.fix, 1);
    assert.equal(calls.capture, 2, "初检 + 复验各一次截图");
    assert.equal(r.fixedFindings.length, 1);
    assert.deepEqual(r.findings, [], "复验后无残留");
  });

  it("K=1：复验仍有问题 → 结束（**不续修**），issues-remain", async () => {
    const { deps, calls } = makeDeps({
      runCritic: async () => ({ ok: true, result: result({ verdict: "issues", findings: [finding()] }) }),
    });
    const r = await runVisualReview(input({ mode: "auto" }), deps);
    assert.equal(r.outcome, "issues-remain");
    assert.equal(calls.fix, 1, "auto 档只修一次");
    assert.equal(r.findings.length, 1, "如实报告残留问题");
  });

  it("K=2（always）：第一轮没修好 → 再修一次", async () => {
    let n = 0;
    const { deps, calls } = makeDeps({
      runCritic: async () => {
        n++;
        // 第 1、2 次评审有问题；第 3 次（第二轮复验）通过
        return n <= 2
          ? { ok: true, result: result({ verdict: "issues", findings: [finding()] }) }
          : { ok: true, result: result() };
      },
    });
    const r = await runVisualReview(input({ mode: "always" }), deps);
    assert.equal(calls.fix, 2, "always 档修两次");
    assert.equal(r.outcome, "fixed");
    assert.equal(r.fixRounds, 2);
  });

  it("K=2：两轮都没修好 → issues-remain + 说明达上限", async () => {
    const { deps, calls } = makeDeps({
      runCritic: async () => ({ ok: true, result: result({ verdict: "issues", findings: [finding()] }) }),
    });
    const r = await runVisualReview(input({ mode: "always" }), deps);
    assert.equal(r.outcome, "issues-remain");
    assert.equal(calls.fix, 2);
    assert.ok(r.notes.some((n) => n.includes("上限")));
  });

  it("【硬上限】maxFixRounds 给 5 会被钳到 HARD_MAX_FIX_ROUNDS（真硬上限）", async () => {
    // ⚠️ 这条用例**曾经是错的**：老版本名叫"硬上限"却断言"给 5 就走 5"，
    // 等于证明没有硬上限。审查据此发现 `maxFixRounds` 无校验 ⇒ `Infinity` 可无界循环。
    const { deps, calls } = makeDeps({
      runCritic: async () => ({ ok: true, result: result({ verdict: "issues", findings: [finding()] }) }),
    });
    const r = await runVisualReview(input({ maxFixRounds: 5 }), deps);
    assert.equal(calls.fix, HARD_MAX_FIX_ROUNDS, "任何来源都不得突破硬上限");
    assert.equal(r.fixRounds, HARD_MAX_FIX_ROUNDS);
    assert.ok(r.notes.some((n) => n.includes("上限")));
  });

  it("【关键·审查修复】maxFixRounds = Infinity 不得无界循环", async () => {
    const { deps, calls } = makeDeps({
      runCritic: async () => ({ ok: true, result: result({ verdict: "issues", findings: [finding()] }) }),
    });
    const r = await runVisualReview(input({ maxFixRounds: Number.POSITIVE_INFINITY }), deps);
    // 非法值**回落 mode 默认**（而不是拿硬上限当奖励）：非法输入不该换来更多轮次
    assert.equal(r.fixRounds, fixRoundsForMode("auto"));
    assert.equal(calls.fix, fixRoundsForMode("auto"));
    assert.ok(r.fixRounds <= HARD_MAX_FIX_ROUNDS, "无论怎样都不得突破硬上限");
    assert.ok(Number.isInteger(r.fixRounds), "fixRounds 必须是整数");
  });

  it("【边界】maxFixRounds = NaN / 负数 → 回落 mode 默认（且不谎报达上限）", async () => {
    for (const bad of [Number.NaN, -1, -100]) {
      const { deps, calls } = makeDeps({
        runCritic: async () => ({ ok: true, result: result({ verdict: "issues", findings: [finding()] }) }),
      });
      const r = await runVisualReview(input({ mode: "auto", maxFixRounds: bad }), deps);
      assert.equal(calls.fix, 1, `${bad} 应回落 auto 默认 1`);
      assert.equal(r.fixRounds, 1, "fixRounds 必须是非负整数，不能是 NaN/负数");
      assert.ok(Number.isInteger(r.fixRounds) && r.fixRounds >= 0);
    }
  });

  it("clampFixRounds 的纯函数行为", () => {
    assert.equal(clampFixRounds(undefined, "auto"), 1);
    assert.equal(clampFixRounds(undefined, "always"), 2);
    assert.equal(clampFixRounds(0, "always"), 0, "显式 0 是合法值（不修）");
    assert.equal(clampFixRounds(2.7, "auto"), 2, "向下取整");
    assert.equal(clampFixRounds(99, "auto"), HARD_MAX_FIX_ROUNDS);
    assert.equal(clampFixRounds(Number.POSITIVE_INFINITY, "auto"), 1, "非法值回落默认");
    assert.equal(clampFixRounds(Number.NaN, "always"), 2);
    assert.equal(clampFixRounds(-3, "auto"), 1);
  });

  it("复验截图失败 → degraded(verify-failed)，**不续修**（避免「复验坏了」被读成「没修好」）", async () => {
    let n = 0;
    const { deps, calls } = makeDeps({
      runCritic: async () => ({ ok: true, result: result({ verdict: "issues", findings: [finding()] }) }),
      capturePage: async (): Promise<PageCaptureResult> => {
        n++;
        return n === 1 ? okCapture : { ok: false, reason: "navigation-failed", detail: "boom" };
      },
    });
    const r = await runVisualReview(input({ mode: "always" }), deps);
    assert.equal(r.outcome, "degraded");
    assert.equal(r.degradeReason, "verify-failed");
    assert.equal(calls.fix, 1, "复验失败后不得再修");
    assert.equal(r.fixRounds, 1);
  });

  it("复验 critic 解析失败 → degraded(verify-failed)，不续修", async () => {
    let n = 0;
    const { deps, calls } = makeDeps({
      runCritic: async () => {
        n++;
        return n === 1
          ? { ok: true, result: result({ verdict: "issues", findings: [finding()] }) }
          : { ok: true, result: result({ verdict: "error" }) };
      },
    });
    const r = await runVisualReview(input({ mode: "always" }), deps);
    assert.equal(r.outcome, "degraded");
    assert.equal(r.degradeReason, "verify-failed");
    assert.equal(calls.fix, 1);
  });

  it("复验发现新问题（原问题修了但引入新问题）→ 按残留报告", async () => {
    let n = 0;
    const { deps } = makeDeps({
      runCritic: async () => {
        n++;
        return n === 1
          ? { ok: true, result: result({ verdict: "issues", findings: [finding({ observed: "旧问题" })] }) }
          : { ok: true, result: result({ verdict: "issues", findings: [finding({ observed: "新问题" })] }) };
      },
    });
    const r = await runVisualReview(input({ mode: "auto" }), deps);
    assert.equal(r.outcome, "issues-remain");
    assert.equal(r.findings[0].observed, "新问题", "报告的是最终残留，不是最初的问题");
    assert.equal(r.fixedFindings[0].observed, "旧问题");
  });
});

// ---------------------------------------------------------------------------
// 门禁与开销
// ---------------------------------------------------------------------------

describe("pipeline / 开销与顺序", () => {
  it("【顺序】能力门在截图之前：不可用时 prepareImages 也不该被调用", async () => {
    const { deps, calls } = makeDeps({
      resolveCritic: () => ({ ok: false, reason: "no-llm-configured", hint: "x" }),
    });
    await runVisualReview(input(), deps);
    assert.equal(calls.prepare, 0);
  });

  it("pass 路径只截一次图、编码一次、评审一次、不修", async () => {
    const { deps, calls } = makeDeps();
    await runVisualReview(input(), deps);
    assert.deepEqual(
      { capture: calls.capture, prepare: calls.prepare, critic: calls.critic, fix: calls.fix },
      { capture: 1, prepare: 1, critic: 1, fix: 0 },
    );
  });

  it("durationMs 来自注入的时钟（确定性）", async () => {
    let t = 1_000;
    const { deps } = makeDeps({ now: () => (t += 250) });
    const r = await runVisualReview(input(), deps);
    assert.equal(r.durationMs, 250);
  });

  it("模型由 resolveModel 提供（不自己 createModel）", async () => {
    let resolved = 0;
    const { deps } = makeDeps({
      resolveModel: () => {
        resolved++;
        return createMockModel(simplest()) as unknown as LanguageModelV3;
      },
    });
    await runVisualReview(input(), deps);
    assert.equal(resolved, 1);
  });
});
