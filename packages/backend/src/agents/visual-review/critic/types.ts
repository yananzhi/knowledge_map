/**
 * types.ts — critic（视觉评审）的类型契约。
 *
 * 设计要点：
 *  · findings 是**给人看也给人修**的：`observed`/`expected`/`suggestion` 三个字段
 *    缺一不可——只有"哪里不对"没有"该改成什么"，S3 的修复者没法动手。
 *  · `verdict` 与 `findings` **可能自相矛盾**（模型常见），解析层负责归一（见 parse-findings）。
 */

/** 问题定位到哪个容器。 */
export type FindingTarget = string;

/** 严重度。 */
export type FindingSeverity = "high" | "medium" | "low";

/** 问题类别（决定 S3 交给谁修、怎么修）。 */
export type FindingKind =
  | "layout" // 版面重叠/错位/溢出
  | "geometry" // 图形本身画错（角度、比例、位置关系）
  | "label" // 文字/标签错误、缺失、被遮挡
  | "animation" // 动画不动、方向错、时序错
  | "missing" // 该有的东西没有（按钮、图元、整块内容）
  | "other";

export interface VisualFinding {
  /** 容器 id，或整页用 `__fullpage__`。 */
  readonly target: FindingTarget;
  readonly severity: FindingSeverity;
  readonly kind: FindingKind;
  /** 意图声明里**没被满足的那一条**（无意图声明时省略）。 */
  readonly intentClause?: string;
  /** 画面里**实际看到什么**（必须可核对，不能是"看起来不对"）。 */
  readonly observed: string;
  /** 应该是什么。 */
  readonly expected: string;
  /** 建议怎么改（S3 修复者的执行依据）。 */
  readonly suggestion: string;
  /** 动图问题定位到第几帧（0-based）。 */
  readonly frameIndex?: number;
}

/** 评审结论。 */
export type CriticVerdict = "pass" | "issues" | "error";

export interface CriticResult {
  readonly verdict: CriticVerdict;
  readonly findings: readonly VisualFinding[];
  /** 模型原始输出（进 trace，便于排查"模型到底说了什么"）。 */
  readonly rawText: string;
  /** 解析过程中的降级说明（不阻断，但必须可见）。 */
  readonly notes: readonly string[];
  readonly usage?: { readonly inputTokens?: number; readonly outputTokens?: number };
}
