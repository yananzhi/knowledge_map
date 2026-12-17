/**
 * run-visual-review.ts — 视觉审核 pipeline 的编排（S3.1 / S3.3 / S3.4）。
 *
 * 流程：**门禁 → 截图 → 评审 → （有值得修的问题）修复 → 复验**（最多 K 轮）
 *
 * ## 三条地基
 * 1. **能力门在截图之前**：先确认有能用的视觉模型再启 chromium。
 *    反过来写会每次都白启一次浏览器，最后才发现没模型。
 * 2. **self_check 通过才跑视觉**（§5.1）：页面结构本身有问题时应先修结构。
 *    `self_check` 状态**未知**时按 **fail-closed** 处理（拿不到"结构没问题"的证据就不跑）。
 * 3. **任何基础设施失败都不表示"页面失败"**（§17.8.7）：只有 `skipped` / `degraded`，
 *    没有 `failed`。标 failed 会让页面进用户可见失败清单、耗 `retry_task` 预算，
 *    若根因是"模型没视觉"还会让 planner 无限重试。
 *
 * ## 全部依赖注入
 * 截图 / 评审 / 修复 / 图像编码 都由调用方注入，因此 46 个用例
 * 可在**无浏览器、无网络、无真实模型**下跑完（真实组合验证属 S7）。
 */

import type { LanguageModelV3 } from "@ai-sdk/provider";
import type { LLMConfig } from "../../../services/llm/llm.js";
import { logWarn } from "../../../services/logger.js";
import type { CapturePageOptions, PageCaptureResult } from "../capture/capture-page.js";
import type { CaptureOk, CriticPromptInput } from "../critic/prompt.js";
import { buildCriticPrompt } from "../critic/prompt.js";
import type { RunCriticInput, RunCriticOutcome } from "../critic/run-critic.js";
import type { CriticLlmResolution } from "../critic/critic-llm.js";
import type { VisualFinding } from "../critic/types.js";
import { findingsToProblem, selectFixWorthy } from "./findings-to-problem.js";
import type { PreparedImages } from "./prepare-images.js";
import type { DegradeReason, SkipReason, VisualReviewResult } from "./types.js";

/**
 * `self_check` 的结果（由调用方查询后传入）。
 *
 * ⚠️ **`not-applicable` 与 `unknown` 必须分开**（S4 发现的设计缺陷）：
 * `unknown` 是"**有**自检，但拿不到结果"⇒ fail-closed 跳过；
 * 而**主 Agent 路径根本没有自检**（`self_check_mode` 是 page-gen 子代理的配置）。
 * 若把两者混为一谈，主 Agent（默认 `simple` 模式）会永远被跳过——功能名存实亡。
 */
export type SelfCheckState = "passed" | "failed" | "unknown" | "not-applicable";

/** 修复动作的结果。 */
export type FixOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly detail: string };

export interface VisualReviewDeps {
  readonly capturePage: (opts: CapturePageOptions) => Promise<PageCaptureResult>;
  readonly prepareImages: (capture: CaptureOk, signal?: AbortSignal) => Promise<PreparedImages>;
  readonly resolveCritic: () => CriticLlmResolution;
  readonly resolveModel: (config: LLMConfig) => LanguageModelV3;
  readonly runCritic: (input: RunCriticInput) => Promise<RunCriticOutcome>;
  readonly runFix: (problem: string, signal?: AbortSignal) => Promise<FixOutcome>;
  /** 注入时钟（确定性测试用）。 */
  readonly now?: () => number;
}

export interface VisualReviewInput {
  readonly nodeId: string;
  readonly nodeLabel?: string;
  readonly htmlPath: string;
  readonly mode: "off" | "auto" | "always";
  readonly selfCheck: SelfCheckState;
  readonly signal?: AbortSignal;
  /** 覆盖修复轮数上限（默认按 mode：auto=1，always=2）。 */
  readonly maxFixRounds?: number;
  /** 单次运行内的最大图片数。 */
  readonly maxImages?: number;
  /**
   * 页面出自哪条生成路径（§17.8.9）。
   *
   * 两条 agent 路径对"空占位符"的说法**互相矛盾**（page-gen 说"占位，框架会替换为
   * iframe"，single-file 说"不用 iframe、不建 viz 子目录"，simple 说"禁止空占位符"），
   * 所以 critic 必须知道页面来源，否则会把"**合法空占位**"与"**该填没填**"判反。
   */
  readonly generationPath?: "main-agent-simple" | "main-agent-single-file" | "page-gen-subagent";
}

/** 该 mode 下的修复轮数上限。 */
export function fixRoundsForMode(mode: "off" | "auto" | "always"): number {
  return mode === "always" ? 2 : 1;
}

/**
 * 修复轮数的**硬上限**（任何来源都不能突破）。
 *
 * ⚠️ 审查发现：`input.maxFixRounds` 曾是裸 `number` 且直接进循环——
 * `Infinity` 会让循环**永不终止**（每轮都启一次 chromium + 调两次 LLM +
 * **改写用户页面**）；`NaN`/负数则让循环体不执行却谎报"已达上限"。
 * 同仓 `maxImages` 早就做了 `Number.isFinite` 防护，这里补上同样的标准。
 */
export const HARD_MAX_FIX_ROUNDS = 3;

/** 把任意来源的轮数钳到 `[0, HARD_MAX_FIX_ROUNDS]` 的整数。非法值回落 mode 默认。 */
export function clampFixRounds(value: number | undefined, mode: "off" | "auto" | "always"): number {
  const fallback = fixRoundsForMode(mode);
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const int = Math.floor(value);
  if (int < 0) return fallback;
  return Math.min(int, HARD_MAX_FIX_ROUNDS);
}

/** 构造一个"跳过"结果。 */
function skipped(
  nodeId: string,
  reason: SkipReason,
  notes: string[],
  durationMs: number,
): VisualReviewResult {
  return {
    nodeId,
    outcome: "skipped",
    findings: [],
    fixedFindings: [],
    fixRounds: 0,
    notes,
    skipReason: reason,
    durationMs,
  };
}

/** 构造一个"降级"结果（**注意：不是 failed**）。 */
function degraded(
  nodeId: string,
  reason: DegradeReason,
  detail: string,
  notes: string[],
  durationMs: number,
  findings: readonly VisualFinding[] = [],
  fixedFindings: readonly VisualFinding[] = [],
  fixRounds = 0,
): VisualReviewResult {
  return {
    nodeId,
    outcome: "degraded",
    findings,
    fixedFindings,
    fixRounds,
    notes,
    degradeReason: reason,
    degradeDetail: detail,
    durationMs,
  };
}

/**
 * 跑一次视觉审核。
 *
 * @returns **永不返回"页面失败"**；失败一律表达为 `skipped` / `degraded`
 * @throws 仅当 `signal` 已取消（取消必须传播，不能被吞成 degraded）
 */
export async function runVisualReview(
  input: VisualReviewInput,
  deps: VisualReviewDeps,
): Promise<VisualReviewResult> {
  const now = deps.now ?? (() => Date.now());
  const startedAt = now();
  const elapsed = (): number => now() - startedAt;
  const notes: string[] = [];
  const { nodeId, signal } = input;

  signal?.throwIfAborted();

  // ---- 门禁 ①：开关 ----
  if (input.mode === "off") {
    return skipped(nodeId, "mode-off", ["visual_review_mode = off"], elapsed());
  }

  // ---- 门禁 ②：自检（fail-closed）----
  if (input.selfCheck === "failed") {
    return skipped(nodeId, "self-check-failed", ["结构自检未通过，先修结构再跑视觉审核"], elapsed());
  }
  if (input.selfCheck === "unknown") {
    return skipped(
      nodeId,
      "self-check-unknown",
      ["拿不到结构自检结果，按 fail-closed 跳过视觉审核（避免评一张必然有结构问题的图）"],
      elapsed(),
    );
  }
  // `not-applicable`（这条路径没有自检，如主 Agent）与 `passed` 一样放行——
  // 视觉审核本身就是这条路径的最后一道检查

  // ---- 门禁 ③：能力门（**必须在截图之前**）----
  const criticLlm = deps.resolveCritic();
  if (!criticLlm.ok) {
    return skipped(nodeId, "critic-unavailable", [criticLlm.hint], elapsed());
  }

  const maxFixRounds = clampFixRounds(input.maxFixRounds, input.mode);

  // ---- ① 截图 ----
  let capture: CaptureOk;
  try {
    const out = await deps.capturePage({
      filePath: input.htmlPath,
      ...(signal ? { signal } : {}),
    });
    if (!out.ok) {
      // 页面文件不存在等：**不标 failed**——但也不能说"审过了"
      return degraded(nodeId, "capture-failed", `${out.reason}: ${out.detail}`, notes, elapsed());
    }
    capture = out;
    notes.push(...out.warnings);
  } catch (err) {
    if (isCancellation(err, signal)) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    logWarn("visual-review: 截图失败", { nodeId, err: detail });
    // 浏览器不可用是可区分的一类（用户可修：装 chromium）
    return degraded(nodeId, classifyCaptureFailure(detail), detail, notes, elapsed());
  }

  // ---- ② 图像编码 / 拼图 ----
  let images: PreparedImages;
  try {
    images = await deps.prepareImages(capture, signal);
    notes.push(...images.notes);
  } catch (err) {
    if (isCancellation(err, signal)) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    // 同一故障（如没装 chromium）在**任何**步骤抛错都必须归成同一个 reason，
    // 否则"用户可修"会被写成"基础设施故障"（审查发现 capture 与 prepare 两条路径分类不一致）
    return degraded(nodeId, classifyCaptureFailure(detail), `图像编码失败：${detail}`, notes, elapsed());
  }

  // ---- ③ 评审 ----
  const promptInput: CriticPromptInput = {
    nodeId,
    capture,
    fullPageJpeg: images.fullPageJpeg,
    strips: images.strips,
    ...(input.maxImages !== undefined ? { maxImages: input.maxImages } : {}),
    ...(input.generationPath !== undefined ? { generationPath: input.generationPath } : {}),
  };
  const prompt = buildCriticPrompt(promptInput);

  const first = await reviewOnce(deps, criticLlm, prompt, signal);
  if (!first.ok) {
    // 语义区分（重要）：
    //  · 能力缺失 / 已熔断 ⇒ 这是"**没有能用的视觉模型**"，属于**门禁**问题（skip），
    //    不是基础设施故障；下次会自动被熔断跳过，用户去换模型即可。
    //  · 网络/超时等瞬时故障 ⇒ 才是 **degrade**（这次没跑成，下次可能就好）。
    if (first.reason === "vision-capability" || first.reason === "breaker-open") {
      return skipped(
        nodeId,
        "critic-unavailable",
        [...notes, ...(first.hint !== undefined ? [first.hint] : [first.detail])],
        elapsed(),
      );
    }
    return degraded(
      nodeId,
      "critic-call-failed",
      first.detail,
      [...notes, ...(first.hint !== undefined ? [first.hint] : [])],
      elapsed(),
    );
  }
  if (first.result.verdict === "error") {
    // 解析失败**不等于审核通过**：必须显式表达为降级
    return degraded(nodeId, "critic-unparsable", "模型输出无法解析为 findings", [
      ...notes,
      ...first.result.notes,
    ], elapsed());
  }

  notes.push(...first.result.notes);
  const findings = first.result.findings;

  // ---- ④ 无值得修的问题 ⇒ 结束 ----
  const worthy = selectFixWorthy(findings);
  if (worthy.length === 0) {
    return {
      nodeId,
      outcome: "pass",
      findings,
      fixedFindings: [],
      fixRounds: 0,
      notes,
      durationMs: elapsed(),
    };
  }

  // ---- ⑤ 修复 + 复验循环（硬上限 maxFixRounds）----
  /**
   * "被修掉的问题" = **修复前存在、复验后不再存在**的问题。
   *
   * ⚠️ 审查发现：早先的写法把每轮"送修的"问题都并进 fixedFindings，
   * 于是第二轮会把**复验后仍然存在**的问题也标成"已修复"——
   * 报告里同一条同时出现在 fixedFindings 与 findings，读者会以为修好了。
   */
  const fixedFindings: VisualFinding[] = [];
  let remaining: readonly VisualFinding[] = findings;
  /** 上一轮修复前的快照（用于算"修掉了哪些"）。 */
  let beforeFix: readonly VisualFinding[] = findings;

  for (let round = 0; round < maxFixRounds; round++) {
    signal?.throwIfAborted();

    const problem = findingsToProblem(remaining, input.nodeLabel);
    if (problem.length === 0) break;

    const fix = await safeFix(deps, problem, signal, nodeId);
    if (!fix.ok) {
      // 修复失败：**不重试**（避免"修复失败→以为没修好→再修"的放大）
      return degraded(
        nodeId,
        "fix-failed",
        fix.detail,
        [...notes, `第 ${round + 1} 轮修复失败`],
        elapsed(),
        remaining,
        fixedFindings,
        // 这一轮修复**确实被调用了**，计数要算上（与复核路径一致）
        round + 1,
      );
    }

    beforeFix = remaining;
    signal?.throwIfAborted();

    // 复验
    let again: PageCaptureResult;
    try {
      again = await deps.capturePage({ filePath: input.htmlPath, ...(signal ? { signal } : {}) });
    } catch (err) {
      if (isCancellation(err, signal)) throw err;
      return degraded(
        nodeId,
        "verify-failed",
        `复验截图失败：${err instanceof Error ? err.message : String(err)}`,
        [...notes, "已修复但未能复验"],
        elapsed(),
        beforeFix,
        fixedFindings,
        round + 1,
      );
    }
    if (!again.ok) {
      return degraded(
        nodeId,
        "verify-failed",
        `复验截图失败：${again.reason}`,
        [...notes, "已修复但未能复验"],
        elapsed(),
        beforeFix,
        fixedFindings,
        round + 1,
      );
    }

    let verifyImages: PreparedImages;
    try {
      verifyImages = await deps.prepareImages(again, signal);
    } catch (err) {
      // ⚠️ 这里**必须**判取消（审查发现早先漏了）：否则用户取消会被吞成
      // degraded(verify-failed)，还会把"用户取消"永久记成"基础设施故障"。
      if (isCancellation(err, signal)) throw err;
      return degraded(
        nodeId,
        "verify-failed",
        `复验图像编码失败：${err instanceof Error ? err.message : String(err)}`,
        [...notes, "已修复但未能复验"],
        elapsed(),
        beforeFix,
        fixedFindings,
        round + 1,
      );
    }

    signal?.throwIfAborted();

    const verifyPrompt = buildCriticPrompt({
      nodeId,
      capture: again,
      fullPageJpeg: verifyImages.fullPageJpeg,
      strips: verifyImages.strips,
      ...(input.maxImages !== undefined ? { maxImages: input.maxImages } : {}),
    });
    const second = await reviewOnce(deps, criticLlm, verifyPrompt, signal);
    if (!second.ok || second.result.verdict === "error") {
      // 复验失败**不重试、不续修**——否则会把"复验坏了"读成"没修好"再修一轮
      return degraded(
        nodeId,
        "verify-failed",
        second.ok ? "复验输出无法解析" : second.detail,
        [...notes, "已修复但复验未成功"],
        elapsed(),
        beforeFix,
        fixedFindings,
        round + 1,
      );
    }

    remaining = second.result.findings;
    // 快照差集：修之前有、修之后没有的，才算"修掉了"
    fixedFindings.push(...diffFindings(beforeFix, remaining));

    if (selectFixWorthy(remaining).length === 0) {
      return {
        nodeId,
        outcome: "fixed",
        findings: remaining,
        fixedFindings,
        fixRounds: round + 1,
        notes,
        durationMs: elapsed(),
      };
    }
  }

  // 达到轮数上限仍有问题 ⇒ 如实报告，**不续修**
  return {
    nodeId,
    outcome: "issues-remain",
    findings: remaining,
    fixedFindings,
    fixRounds: maxFixRounds,
    notes: [...notes, `已达修复轮数上限（${maxFixRounds}），仍有未解决的问题`],
    durationMs: elapsed(),
  };
}

/**
 * 把错误文本归类到降级原因。
 *
 * 「浏览器/依赖不可用」是**用户可自行修复**的一类（装 chromium），
 * 必须与一般基础设施故障区分；且**任何步骤**抛出的同类错误都要归成同一类。
 */
function classifyCaptureFailure(detail: string): DegradeReason {
  return /browser|chromium|playwright|executable doesn't exist/i.test(detail)
    ? "browser-unavailable"
    : "capture-failed";
}

/**
 * 判断一个错误是否属于"取消"。
 *
 * 判据用**名字**（真正的 AbortError）优先；signal 已取消时不认识的错误也算取消
 * ——但**必须**原样抛出而不是吞成 degraded，否则"用户取消"会被永久记成"基础设施故障"。
 */
function isCancellation(err: unknown, signal: AbortSignal | undefined): boolean {
  if (err instanceof Error && err.name === "AbortError") return true;
  return signal?.aborted === true;
}

/** 一条 finding 的稳定指纹（用于算"修掉了哪些"）。 */
function findingKey(f: VisualFinding): string {
  return `${f.target}|${f.kind}|${f.observed}|${f.expected}`;
}

/** 差集：`before` 里有、`after` 里没有的（即被修复轮次真正解决掉的）。 */
function diffFindings(before: readonly VisualFinding[], after: readonly VisualFinding[]): VisualFinding[] {
  const afterKeys = new Set(after.map(findingKey));
  const seen = new Set<string>();
  const out: VisualFinding[] = [];
  for (const f of before) {
    const k = findingKey(f);
    if (afterKeys.has(k) || seen.has(k)) continue;
    seen.add(k);
    out.push(f);
  }
  return out;
}

/** 跑一次 critic（把异常统一转成类型化失败）。 */
async function reviewOnce(
  deps: VisualReviewDeps,
  criticLlm: Extract<CriticLlmResolution, { ok: true }>,
  prompt: ReturnType<typeof buildCriticPrompt>,
  signal: AbortSignal | undefined,
): Promise<RunCriticOutcome> {
  try {
    return await deps.runCritic({
      model: deps.resolveModel(criticLlm.config),
      prompt,
      llmConfig: criticLlm.config,
      ...(signal ? { abortSignal: signal } : {}),
    });
  } catch (err) {
    if (signal?.aborted === true || (err instanceof Error && err.name === "AbortError")) throw err;
    return {
      ok: false,
      reason: "call-failed",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

/** 跑修复（把异常统一转成 FixOutcome）。 */
async function safeFix(
  deps: VisualReviewDeps,
  problem: string,
  signal: AbortSignal | undefined,
  nodeId: string,
): Promise<FixOutcome> {
  try {
    return await deps.runFix(problem, signal);
  } catch (err) {
    if (signal?.aborted === true || (err instanceof Error && err.name === "AbortError")) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    logWarn("visual-review: 修复调用抛错", { nodeId, err: detail });
    return { ok: false, detail };
  }
}
