/**
 * types.ts — 视觉审核 pipeline 的结果契约（S3.4）。
 *
 * ## 三态为什么必须显式区分（§17.8.7）
 * 「审了没问题」「审了有问题并修了」「**根本没审成**」是三种完全不同的处境。
 * 尤其是第三种：截图/LLM 基础设施失败**绝不能**被表达成"页面有问题"——
 * 那会让页面进用户可见失败清单、消耗 `retry_task` 预算，
 * 若根因是"模型没视觉"还会让 planner 陷入**无限重试**。
 *
 * 所以本类型里**没有任何一条路径表示"页面失败"**：只有 pass / fixed / issues-remain
 * （页面级真结论）与 skipped / degraded（**基础设施没跑成**）。
 */

import type { VisualFinding } from "../critic/types.js";

/** 页面级或基础设施级的结果。**注意没有 "failed"**（见文件头注释）。 */
export type VisualReviewOutcome =
  /** 审了，没问题。 */
  | "pass"
  /** 审了，有问题，修过（修完可能仍有残留，见 findings）。 */
  | "fixed"
  /** 审了，有问题，但修复未能解决（或未达修复条件）。 */
  | "issues-remain"
  /** **没审**：门禁没放行（关闭/自检未通过/模型不可用）。 */
  | "skipped"
  /** **没审成**：基础设施失败（截图/LLM/修复出错）。页面本身仍算成功。 */
  | "degraded";

export type SkipReason =
  | "mode-off"
  | "self-check-failed"
  | "self-check-unknown"
  | "critic-unavailable";

export type DegradeReason =
  | "browser-unavailable"
  | "capture-failed"
  | "critic-call-failed"
  | "critic-unparsable"
  | "fix-failed"
  | "verify-failed";

export interface VisualReviewResult {
  readonly nodeId: string;
  readonly outcome: VisualReviewOutcome;
  /** **最终仍存在**的问题（修复后复验的结果）。 */
  readonly findings: readonly VisualFinding[];
  /** 被修复轮次"认领"的问题（供报告说明"修了哪些"）。 */
  readonly fixedFindings: readonly VisualFinding[];
  /** 实际执行的修复轮数（0 表示没修）。 */
  readonly fixRounds: number;
  /** 诊断说明（降级原因、跳过原因、采集告警等）。 */
  readonly notes: readonly string[];
  readonly skipReason?: SkipReason;
  readonly degradeReason?: DegradeReason;
  /** 降级的原始错误摘要（进日志/报告用）。 */
  readonly degradeDetail?: string;
  readonly durationMs: number;
}

/** 报告文件 `_visual_review.json` 的形状（S3.5）。 */
export interface VisualReviewReport {
  /** 报告格式版本（便于将来演进）。 */
  readonly reportVersion: 1;
  readonly nodeId: string;
  readonly status: "reviewed" | "skipped" | "degraded";
  readonly outcome: VisualReviewOutcome;
  readonly findings: readonly VisualFinding[];
  readonly fixedFindings: readonly VisualFinding[];
  readonly fixRounds: number;
  readonly notes: readonly string[];
  readonly skipReason?: SkipReason;
  readonly degradeReason?: DegradeReason;
  /** 降级的原始错误摘要（**进日志也进报告**——这是排查降级根因的唯一线索）。 */
  readonly degradeDetail?: string;
  /** 原子写的时间戳（ISO）。 */
  readonly updatedAt: string;
}
