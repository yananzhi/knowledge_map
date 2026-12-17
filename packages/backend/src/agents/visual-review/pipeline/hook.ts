/**
 * hook.ts — 接线层：决策 + 并发 + 结果落地（S4.1/S4.3/S4.4/S4.5/S4.6）。
 *
 * 这一层的职责是"把 pipeline 挂到真实路径上，并且**不要挂错**"。
 *
 * ## 三个必须记住的坑（都是审计出来的）
 *
 * 1. **门只能读 `visual_review_mode`**（§17.8.3）。`agent-flow.ts` 既有的后置校验门是
 *    `introGenerationMode === "single-file"`，而**默认是 `"simple"`**——
 *    照抄那个门，功能会在默认配置下**静默失效**（连报错都没有）。
 *
 * 2. **不要用"有没有 `.animation-container`"决定是否截图**（§17.8.8）。
 *    `validate-html.ts` 的语义是"零容器 = 通过"，即**无容器是既存合法态**；
 *    纯文字页恰恰是截图审核的强项（版面/排版可读性）。容器有无只该决定
 *    是否跑"动画专项清单"。
 *
 * 3. **`page:quiz` / `page:exercise` 只报告不自动修**（§17.8.8）。quiz 规范段通篇是
 *    `data-q-id`/`data-answer`/`form` 结构要求，**无可视化要求**；让视觉 LLM 去
 *    "修版面"有诱导它重写答题脚本的风险。
 */

import { Semaphore } from "../../../services/llm/llm-concurrency.js";
import { logWarn } from "../../../services/logger.js";
import type { VisualFinding } from "../critic/types.js";
import type { SelfCheckState } from "./run-visual-review.js";
import { runVisualReview, type VisualReviewDeps } from "./run-visual-review.js";
import type { SkipReason, VisualReviewReport, VisualReviewResult } from "./types.js";
import { toReport, writeVisualReviewReport } from "./store.js";

/** 节点页面类型（`node.json` 的 `node_type`）。 */
export type NodePageType = string;

/** quiz 类节点：跑审核但**不自动修**。 */
export const REPORT_ONLY_NODE_TYPES: readonly string[] = ["page:quiz", "page:exercise"];
/** 系统托管：直接跳过。 */
export const SYSTEM_MANAGED_NODE_TYPES: readonly string[] = ["page:wrongbook"];

/** 钩子决策的跳过原因（比 `SkipReason` 多两个**接线层特有**的）。 */
export type HookSkipReason = SkipReason | "animation-review-off" | "wrongbook-skip";

export interface HookDecision {
  readonly run: boolean;
  /** 不跑时的原因。 */
  readonly skipReason?: HookSkipReason;
  /** 允许自动修复吗（quiz 类为 false ⇒ 只报告）。 */
  readonly allowAutoFix: boolean;
  /** 跳过时面向用户的说明。 */
  readonly note?: string;
}

export interface HookDecisionInput {
  readonly visualReviewMode: "off" | "auto" | "always";
  readonly reviewAnimationMode: "off" | "auto" | "always";
  readonly nodeType: NodePageType | undefined;
  readonly selfCheck: SelfCheckState;
}

/**
 * 纯函数：决定这个节点要不要跑视觉审核、要不要允许自动修。
 *
 * 顺序（先便宜后昂贵，且**任何拦截都在启浏览器之前**）：
 *   视觉开关 → 动画开关（D-3）→ 系统托管类型 → 自检 → quiz 类降级为只报告
 */
export function decideHook(input: HookDecisionInput): HookDecision {
  if (input.visualReviewMode === "off") {
    return { run: false, skipReason: "mode-off", allowAutoFix: false };
  }
  // 决策 D-3：动画审核关了，视觉自检一并停用（两者是同一件事的两面）
  if (input.reviewAnimationMode === "off") {
    return {
      run: false,
      skipReason: "animation-review-off",
      allowAutoFix: false,
      note: "动画审核已关闭（review_animation_mode = off），视觉审核一并停用。",
    };
  }
  if (input.nodeType !== undefined && SYSTEM_MANAGED_NODE_TYPES.includes(input.nodeType)) {
    return {
      run: false,
      skipReason: "wrongbook-skip",
      allowAutoFix: false,
      note: "错题本节点由系统托管，不做视觉审核。",
    };
  }
  if (input.selfCheck === "failed") {
    return { run: false, skipReason: "self-check-failed", allowAutoFix: false };
  }
  if (input.selfCheck === "unknown") {
    return { run: false, skipReason: "self-check-unknown", allowAutoFix: false };
  }

  const reportOnly = input.nodeType !== undefined && REPORT_ONLY_NODE_TYPES.includes(input.nodeType);
  return { run: true, allowAutoFix: !reportOnly };
}

// ---------------------------------------------------------------------------
// 并发控制（S4.3）
// ---------------------------------------------------------------------------

/**
 * 全局截图/编码并发信号量（决策 D1：2）。
 *
 * **语义**：限的是"同时跑几个 pipeline"（每个 pipeline 会启 chromium 做截图与图像编码）。
 * LLM 调用本就由 `guard-config.max_parallel_llm_calls = 1` 串行，不受这里影响。
 *
 * 为什么要限：单节点最多 ~5 次 chromium 启动（S3 审查发现），批量并行多节点就是 5×N——
 * 不设上限会把机器打爆。
 */
export const DEFAULT_VISUAL_REVIEW_CONCURRENCY = 2;
const semaphore = new Semaphore(DEFAULT_VISUAL_REVIEW_CONCURRENCY);

// ---------------------------------------------------------------------------
// 运行 + 落地
// ---------------------------------------------------------------------------

export interface RunForNodeInput {
  readonly userId: string;
  readonly dataDir: string;
  readonly nodeId: string;
  readonly nodeLabel?: string;
  /** 节点页面类型（`node.json` 的 `node_type`）；读不到就不传。 */
  readonly nodeType?: NodePageType;
  readonly htmlPath: string;
  readonly visualReviewMode: "off" | "auto" | "always";
  readonly reviewAnimationMode: "off" | "auto" | "always";
  readonly selfCheck: SelfCheckState;
  readonly signal?: AbortSignal;
  /**
   * 页面出自哪条生成路径（§17.8.9：两条 agent 路径对"空占位符"的说法互相矛盾，
   * critic 必须知道页面来源才能判对"合法空占位"与"该填没填"）。
   */
  readonly generationPath?: "main-agent-simple" | "main-agent-single-file" | "page-gen-subagent";
  /**
   * **禁止自动修复**（不传则按 mode 决定）。
   *
   * ⚠️ 这不是"少调一次修复函数"那么简单：置 0 同时会**跳过整轮复验**
   * （那要重新截图 + 重新编码 + 再调一次 critic）。主 Agent 路径不做事后改写，
   * 若忘了传，就会每个节点白跑一轮完整复验；而一旦复验失败，
   * 结果会变成 `degraded(verify-failed)`，**findings 被"未能完成"吞掉**，
   * Agent 下一轮根本不知道该修什么。
   */
  readonly noAutoFix?: boolean;
}

export interface RunForNodeOutcome {
  readonly decision: HookDecision;
  /** 真正跑了才有结果。 */
  readonly result?: VisualReviewResult;
  /** 报告是否成功落盘。 */
  readonly reportWritten: boolean;
}

/** 运行一次节点级视觉审核（含决策 + 并发 + 落盘）。做的工作单位是"一个节点"。 */
export async function runVisualReviewForNode(
  input: RunForNodeInput,
  deps: VisualReviewDeps,
): Promise<RunForNodeOutcome> {
  const decision = decideHook({
    visualReviewMode: input.visualReviewMode,
    reviewAnimationMode: input.reviewAnimationMode,
    nodeType: input.nodeType,
    selfCheck: input.selfCheck,
  });

  if (!decision.run) {
    // 跳过也要落盘：用户看到"没审"必须能分清是关了功能、自检没过、还是错题本
    const skippedResult: VisualReviewResult = {
      nodeId: input.nodeId,
      outcome: "skipped",
      findings: [],
      fixedFindings: [],
      fixRounds: 0,
      notes: decision.note !== undefined ? [decision.note] : [],
      ...(isPipelineSkipReason(decision.skipReason) ? { skipReason: decision.skipReason } : {}),
      durationMs: 0,
    };
    const reportWritten = await safeWriteReport(input, skippedResult);
    return { decision, result: skippedResult, reportWritten };
  }

  // 排队期间也要能取消：等到信号量后再查一次
  const result = await semaphore.runExclusive(async () => {
    input.signal?.throwIfAborted();
    return runVisualReview(
      {
        nodeId: input.nodeId,
        ...(input.nodeLabel !== undefined ? { nodeLabel: input.nodeLabel } : {}),
        htmlPath: input.htmlPath,
        mode: input.visualReviewMode,
        selfCheck: input.selfCheck,
        // quiz 类或调用方明确要求"不自动修" ⇒ 修复轮数 0（**同时省掉整轮复验**）
        ...(decision.allowAutoFix && input.noAutoFix !== true ? {} : { maxFixRounds: 0 }),
        ...(input.generationPath !== undefined ? { generationPath: input.generationPath } : {}),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      },
      deps,
    );
  });

  const reportWritten = await safeWriteReport(input, result);
  return { decision, result, reportWritten };
}

/** `HookSkipReason` 里属于 pipeline 枚举的那些（另两个是接线层特有的，不写进报告）。 */
function isPipelineSkipReason(r: HookSkipReason | undefined): r is SkipReason {
  return r === "mode-off" || r === "self-check-failed" || r === "self-check-unknown" || r === "critic-unavailable";
}

/** 落盘；失败只 logWarn，**绝不影响主流程**（报告写不进去不该让页面生成失败）。 */
async function safeWriteReport(input: RunForNodeInput, result: VisualReviewResult): Promise<boolean> {
  try {
    const report: VisualReviewReport = toReport(result);
    return await writeVisualReviewReport(input.dataDir, input.userId, report);
  } catch (err) {
    // 禁止空 catch：磁盘满/权限/非法路径导致的"报告写不进去"必须可搜索
    logWarn("visual-review: 报告落盘抛错", {
      userId: input.userId,
      nodeId: input.nodeId,
      err: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

// ---------------------------------------------------------------------------
// 报告文本（S4.6）
// ---------------------------------------------------------------------------

/**
 * 纯函数：把结果渲染成给用户/Agent 看的一段文本。
 *
 * @returns 空串表示"不必打扰用户"（`pass`，或本就静默的跳过）
 */
export function renderVisualReviewReport(result: VisualReviewResult): string {
  const head = (t: string): string => `**视觉审核**：${t}`;

  switch (result.outcome) {
    case "pass":
      // 没问题就不打扰（但若有 low 级观察，值得提一句）
      return result.findings.length > 0
        ? head(`未发现需要修复的问题（另有 ${result.findings.length} 条轻微观察）。`)
        : "";
    case "fixed": {
      const lines = [head(`发现 ${result.fixedFindings.length} 个问题，已自动修复。`)];
      return lines.join("\n");
    }
    case "issues-remain": {
      const lines = [
        head(
          result.fixedFindings.length > 0
            ? `已修复 ${result.fixedFindings.length} 个问题，仍有 ${result.findings.length} 个未解决：`
            : `发现 ${result.findings.length} 个未解决的问题：`,
        ),
      ];
      for (const f of result.findings) lines.push(`- [${f.severity}] ${f.observed}（应为：${f.expected}）`);
      return lines.join("\n");
    }
    case "skipped":
      return `**视觉审核**：本次未执行${describeWhy(result)}。`;
    case "degraded":
      // ⚠️ 降级时**必须仍列出 findings**：那可能是真问题，只是复验没跑成。
      // 只说"未能完成"会把真实缺陷一起吞掉（审查发现的严重问题）。
      return (
        `**视觉审核**：本次未能完成（${result.degradeReason ?? "未知原因"}）${describeWhy(result)}。页面本身不受影响。` +
        (result.findings.length > 0 ? `\n复核前发现的问题（**未经验证**）：\n${bullet(result.findings)}` : "")
      );
  }
  // 判别联合已穷尽；这里只是防御（将来新增 outcome 时 TS 会在此报错提醒）
  return "";
}

/** 跳过/降级的原因说明（同时用 skipReason/degradeReason 与 notes，避免信息丢失）。 */
function describeWhy(result: VisualReviewResult): string {
  const parts: string[] = [];
  const reasonText = SKIP_REASON_TEXT[result.skipReason ?? ""] ?? DEGRADE_REASON_TEXT[result.degradeReason ?? ""];
  if (reasonText !== undefined) parts.push(reasonText);
  parts.push(...result.notes);
  return parts.length > 0 ? `——${parts.join("；")}` : "";
}

function bullet(findings: readonly VisualFinding[]): string {
  return findings.map((f) => `- [${f.severity}] ${f.observed}（应为：${f.expected}）`).join("\n");
}

/** 跳过原因 → 用户能据此自救的说法。 */
const SKIP_REASON_TEXT: Readonly<Record<string, string>> = {
  "mode-off": "视觉审核已关闭（visual_review_mode = off）",
  "self-check-failed": "页面结构自检未通过，先修结构再跑视觉审核",
  "self-check-unknown": "拿不到结构自检结果，按保守策略跳过",
  "critic-unavailable": "没有可用的视觉模型（请到设置里为支持图片的模型勾选「支持图片输入」）",
};

/** 降级原因 → 用户能据此自救的说法。 */
const DEGRADE_REASON_TEXT: Readonly<Record<string, string>> = {
  "browser-unavailable": "浏览器运行时不可用（检查发布包内 ms-playwright，或重新运行 npm run setup:browser）",
  "capture-failed": "截图失败",
  "critic-call-failed": "视觉模型调用失败",
  "critic-unparsable": "视觉模型输出无法解析",
  "fix-failed": "自动修复失败",
  "verify-failed": "复验未成功",
};

/** 供接线方/诊断读取并发上限（**不提供重置**——信号量是进程级共享的基础设施）。 */
export function visualReviewConcurrency(): number {
  return semaphore.maxConcurrency;
}

/** 诊断：当前在跑的 pipeline 数（**注意不含排队数**，别据它判断"没在跑"）。 */
export function activeVisualReviews(): number {
  return semaphore.activeCount;
}

// 类型再导出（接线方常常只需要这几个）
export type { VisualFinding, VisualReviewResult };
