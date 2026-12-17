/**
 * revert-impact.ts — 单图 Git 回退的影响检查注册表（I05.2）。
 *
 * 回退本身是单图操作，但可能破坏跨图移动的结果（复活已迁出节点、
 * 删掉现用迁入对象）。本模块只提供注册与聚合；具体冲突规则由 F08 注册。
 */

import type { RevertImpact, RevertImpactCheckResult } from "@knowledge-world/shared";

export interface RevertImpactContext {
  readonly dataRoot: string;
  readonly userId: string;
  /** V1 地图 ID；旧布局为 null。 */
  readonly mapId: string | null;
  readonly targetCommit: string;
  readonly headCommit: string;
  /** `targetCommit..headCommit` 之间变更的文件（相对仓库根）。 */
  readonly changedFiles: readonly string[];
}

export type RevertImpactChecker = (
  context: RevertImpactContext,
) => Promise<readonly RevertImpact[]> | readonly RevertImpact[];

const CHECKERS: RevertImpactChecker[] = [];

/** 回退被阻断（路由据此返回 409 + impacts）。 */
export class RevertBlockedError extends Error {
  readonly impacts: readonly RevertImpact[];

  constructor(impacts: readonly RevertImpact[]) {
    super("回退会影响跨图整理的结果");
    this.name = "RevertBlockedError";
    this.impacts = impacts;
  }
}

/** 注册一个影响检查器；按注册顺序执行。 */
export function registerRevertImpactChecker(checker: RevertImpactChecker): void {
  CHECKERS.push(checker);
}

/** 仅测试使用：清空注册表。 */
export function clearRevertImpactCheckersForTest(): void {
  CHECKERS.length = 0;
}

/**
 * 聚合所有检查器结果。
 *
 * 检查器抛错按 **fail-closed** 处理：生成一条 blocking 影响，避免在不了解
 * 跨图后果时继续回退。
 */
export async function checkRevertImpacts(
  context: RevertImpactContext,
): Promise<RevertImpactCheckResult> {
  const impacts: RevertImpact[] = [];
  const warnings: string[] = [];

  for (const checker of CHECKERS) {
    try {
      const result = await checker(context);
      impacts.push(...result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      warnings.push(`回退影响检查失败：${message}`);
      impacts.push({
        code: "checker-error",
        message: `回退影响检查失败，已阻止回退：${message}`,
        blocking: true,
        operation_id: null,
        paths: [],
      });
    }
  }

  return { impacts, warnings };
}

export function hasBlockingRevertImpact(result: RevertImpactCheckResult): boolean {
  return result.impacts.some((impact) => impact.blocking);
}
