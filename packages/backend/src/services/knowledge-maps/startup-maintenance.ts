/**
 * startup-maintenance.ts — 启动期数据维护顺序（I04.4 + I06.4）。
 *
 * 顺序（设计 01-基础设施.md I04.4）：
 *   1. 清理残留暂存目录（上次迁移/发布中断留下的 `_knowledge-maps.staging-*`）；
 *   2. 升级旧布局业务数据（保持既有 `upgradeAllUsers` 行为，旧地址仍可用）；
 *   3. 把旧布局迁到 V1（原目录保留；已发布清单的用户跳过）；
 *   4. 升级 V1 清单内每张图的业务数据。
 *
 * 单个用户/地图失败只记录，不阻断启动——进程健康独立于地图可用状态。
 */

import { GitStateService } from "../git-state-service.js";
import fse from "fs-extra";
import { logWarn } from "../logger.js";
import { upgradeAllUsers, type MigrationResult } from "../data-migrators.js";
import { completeConcurrencyStartup } from "../concurrency/startup.js";
import {
  cleanupStaleStaging,
  migrateAllUserLayouts,
  upgradeAllMaps,
  type MigrateAllResult,
  type UpgradeMapsResult,
} from "./layout-migration.js";
import { listPendingOperations } from "./operation-service.js";
import { cleanupStalePreviews } from "./preview-service.js";
import { finalizePublish, recoverOperation } from "./publish-service.js";
import { listDataScopes, resolveDataSpace, resolveLayout } from "./paths.js";
import {
  flushAllPendingSnapshots,
  type SnapshotFlushResult,
} from "./snapshot-service.js";

export interface OperationRecoveryResult {
  readonly resumed: number;
  readonly rolledBack: number;
  readonly failed: number;
}

export interface StalePreviewSweepAllResult {
  readonly removedPreviews: number;
  readonly cancelledOperations: number;
}

export interface StartupMaintenanceResult {
  readonly removedStaging: string[];
  readonly legacyUpgrades: MigrationResult[];
  readonly layoutMigrations: MigrateAllResult;
  readonly mapUpgrades: UpgradeMapsResult[];
  readonly operationRecovery: OperationRecoveryResult;
  readonly previewSweep: StalePreviewSweepAllResult;
  readonly snapshotFlush: SnapshotFlushResult[];
}

/**
 * 启动恢复：对每个 V1 数据空间的未终态操作决定回滚或续做。
 *   prepared   → 回滚（预览未确认；清理预览文件）
 *   committing → 续做并标记 completed（内容已发布，不应再让用户看到中间态）
 */
export async function recoverAllPendingOperations(
  dataRoot: string,
): Promise<OperationRecoveryResult> {
  const layout = resolveLayout(dataRoot);
  const scopes = await listDataScopes(dataRoot);
  let resumed = 0;
  let rolledBack = 0;
  let failed = 0;
  const seen = new Set<string>();

  for (const scope of scopes) {
    if (scope.layout !== "v1") continue;
    if (seen.has(scope.userId)) continue;
    seen.add(scope.userId);
    const space = resolveDataSpace(layout, scope.userId);
    let pending;
    try {
      pending = await listPendingOperations(space);
    } catch (err) {
      logWarn("startup-maintenance: 读取未终态操作失败", {
        userId: scope.userId,
        err: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    for (const operation of pending) {
      try {
        const action = await recoverOperation(space, operation.operation_id);
        if (action === "resumed") {
          // 用 finalizePublish 收尾：除了标记 completed，还要清掉暂存目录
          // （带 summary/objects 透传，避免把创建时写入的摘要抹成 null）。
          await finalizePublish(space, operation.operation_id, {
            summary: operation.summary,
            objects: operation.objects,
          });
          resumed++;
        } else if (action === "rolled-back") {
          await fse.remove(space.operationPreviewPathOf(operation.operation_id)).catch(() => undefined);
          rolledBack++;
        }
      } catch (err) {
        failed++;
        logWarn("startup-maintenance: 操作恢复失败（保留原状态）", {
          userId: scope.userId,
          operationId: operation.operation_id,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  return { resumed, rolledBack, failed };
}

export async function runStartupMaintenance(dataRoot: string): Promise<StartupMaintenanceResult> {
  const removedStaging = await cleanupStaleStaging(dataRoot);

  let legacyUpgrades: MigrationResult[] = [];
  try {
    const scopes = await listDataScopes(dataRoot);
    const activeLegacy = new Set(scopes.filter(scope => scope.layout === "v0").map(scope => scope.userId));
    legacyUpgrades = await upgradeAllUsers(dataRoot, new GitStateService(dataRoot), activeLegacy);
  } catch {
    // upgradeAllUsers 自身已按用户吞错并记日志；这里只兜底遍历失败。
  }

  const layoutMigrations = await migrateAllUserLayouts(dataRoot);
  const mapUpgrades = await upgradeAllMaps(dataRoot);
  await completeConcurrencyStartup(dataRoot);

  const operationRecovery = await recoverAllPendingOperations(dataRoot);
  const previewSweep = await sweepAllStalePreviews(dataRoot);
  const snapshotFlush = await flushAllPendingSnapshots(dataRoot);

  return {
    removedStaging,
    legacyUpgrades,
    layoutMigrations,
    mapUpgrades,
    operationRecovery,
    previewSweep,
    snapshotFlush,
  };
}

/**
 * P2-3a 启动清理：对每个 V1 数据空间清过期/残留预览（过期 prepared 直接取消）。
 * 跑在操作恢复之后（committing 已续做 settled，不会被误删）。
 */
export async function sweepAllStalePreviews(dataRoot: string): Promise<StalePreviewSweepAllResult> {
  const layout = resolveLayout(dataRoot);
  const scopes = await listDataScopes(dataRoot);
  let removedPreviews = 0;
  let cancelledOperations = 0;
  const seen = new Set<string>();
  for (const scope of scopes) {
    if (scope.layout !== "v1") continue;
    if (seen.has(scope.userId)) continue;
    seen.add(scope.userId);
    const space = resolveDataSpace(layout, scope.userId);
    try {
      const result = await cleanupStalePreviews(space, { cancelExpiredPrepared: true });
      removedPreviews += result.removedPreviews;
      cancelledOperations += result.cancelledOperations;
    } catch (err) {
      logWarn("startup-maintenance: 清理过期预览失败", {
        userId: scope.userId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { removedPreviews, cancelledOperations };
}
