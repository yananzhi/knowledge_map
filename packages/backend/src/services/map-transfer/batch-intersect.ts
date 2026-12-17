/**
 * batch-intersect.ts — R04：跨图操作与源/目标图运行中批次的相交检查。
 *
 * 规则：
 *   · 只读各图 `tasks/` 下的批次文件；损坏/非法文件跳过并 warn（参考 listOperations），
 *     不阻断预览；
 *   · 批次“活跃” = status ∈ {planning, running, reviewing}，或任一
 *     task.status ∈ {pending, running, suspended}；
 *   · 热区 = 活跃批次各任务的 spec.inputs.nodeId/parentId +
 *     已有 result.artifacts.updatedNodeIds；
 *   · interrupted 任务的触点不计：崩溃态不代表正在写，等重启恢复（变 running）后再拦；
 *     恢复后写已迁走的节点由 orchestrator 按缺节点失败处理，不在本门职责内；
 *   · 终态批次（completed/failed 全终态）= 冷区，不拦——cancel 后重预览即放行。
 *
 * 调用方（transfer-service.ts）：move/move-undo 相交抛 BATCH_INTERSECT（409）；
 * copy 相交只加 warnings（confirm 重校验 stale 已是安全网）。
 */

import type { DataSpacePaths } from "../knowledge-maps/paths.js";
import type { TaskBatch, TaskNode } from "@knowledge-world/shared";
import { TaskBatchService } from "../task-batch-service.js";
import { logWarn } from "../logger.js";

export interface IntersectingBatch {
  readonly batchId: string;
  /** 与给定节点集合相交的任务 id。 */
  readonly taskIds: readonly string[];
  /** 与给定节点集合相交的节点 id。 */
  readonly nodeIds: readonly string[];
}

const ACTIVE_BATCH_STATUSES: ReadonlySet<TaskBatch["status"]> = new Set([
  "planning",
  "running",
  "reviewing",
]);

/** 视为“正在写/将写”的任务状态（interrupted 排除，见文件头）。 */
const ACTIVE_TASK_STATUSES: ReadonlySet<TaskNode["status"]> = new Set([
  "pending",
  "running",
  "suspended",
]);

function taskTouches(task: TaskNode): string[] {
  const touches: string[] = [];
  const nodeId = task.spec.inputs.nodeId;
  if (typeof nodeId === "string" && nodeId.length > 0) touches.push(nodeId);
  const parentId = task.spec.inputs.parentId;
  if (typeof parentId === "string" && parentId.length > 0) touches.push(parentId);
  for (const id of task.result?.artifacts.updatedNodeIds ?? []) {
    if (typeof id === "string" && id.length > 0) touches.push(id);
  }
  return touches;
}

function isBatchActive(batch: TaskBatch): boolean {
  if (ACTIVE_BATCH_STATUSES.has(batch.status)) return true;
  return Object.values(batch.tasks).some((task) => ACTIVE_TASK_STATUSES.has(task.status));
}

/**
 * 列出某图触及给定节点集合的活跃批次。tasks/ 目录缺席返回空；
 * 单个批次文件损坏只跳过该文件（warn），不阻断调用方。
 */
export async function findIntersectingBatches(
  space: DataSpacePaths,
  mapId: string,
  nodeIds: readonly string[],
): Promise<IntersectingBatch[]> {
  if (nodeIds.length === 0) return [];
  const wanted = new Set(nodeIds);
  const service = new TaskBatchService(space.mapsDir);
  let batchIds: string[];
  try {
    batchIds = await service.listBatches(mapId);
  } catch (err) {
    logWarn("batch-intersect: 列举批次失败，按无相交处理", {
      mapId,
      err: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
  const hits: IntersectingBatch[] = [];
  for (const batchId of batchIds) {
    let batch: TaskBatch;
    try {
      batch = await service.readBatch(mapId, batchId);
    } catch (err) {
      logWarn("batch-intersect: 跳过损坏的批次文件", {
        mapId,
        batchId,
        err: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    if (!isBatchActive(batch)) continue;
    const taskIds: string[] = [];
    const hitNodes = new Set<string>();
    for (const task of Object.values(batch.tasks)) {
      // completed/failed 任务的 artifacts 也算热区（批次未终态时后续任务可能基于其输出）；
      // 只有 interrupted 任务整体排除。
      if (task.status === "interrupted") continue;
      const touched = taskTouches(task).filter((id) => wanted.has(id));
      if (touched.length > 0) {
        taskIds.push(task.id);
        for (const id of touched) hitNodes.add(id);
      }
    }
    if (taskIds.length > 0) {
      hits.push({ batchId, taskIds, nodeIds: [...hitNodes] });
    }
  }
  return hits;
}

/** move/move-undo 阻塞文案（用户可读，进 transfer-error）。 */
export function batchBlockedMessage(
  hits: readonly IntersectingBatch[],
  sideLabel = "源图",
): string {
  const ids = hits.map((hit) => hit.batchId).join("、");
  return (
    `${sideLabel}有 ${hits.length} 个运行中批量任务正在使用本次操作的节点（${ids}），` +
    `请等待完成或停止后重新预览`
  );
}

/** copy 相交警告文案（不断行，进 preview.warnings）。 */
export function batchCopyWarning(hits: readonly IntersectingBatch[]): string {
  const ids = hits.map((hit) => hit.batchId).join("、");
  return (
    `源图有 ${hits.length} 个运行中批量任务正在使用本次复制的节点（${ids}），` +
    `复制期间若任务写入，确认时需重新预览`
  );
}
