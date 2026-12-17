import fse from "fs-extra";
import path from "node:path";
import { logWarn } from "../services/logger.js";
import type { LearningPlanService } from "../services/learning-plan-service.js";
import type { MapService } from "../services/map-service.js";
import type { TaskBatchService } from "../services/task-batch-service.js";
import type { ChatService } from "../services/chat-service.js";
import type { PrebuildSidecar, PrebuildSlot } from "../services/learning-prebuild-service.js";
import { normalizePrebuildPlacement, placePrebuildSlot } from "../services/learning-prebuild-placement.js";
import type { BatchProgressEvent } from "./orchestrator/progress-types.js";
import { CANCEL_TASK_REPORT } from "./orchestrator/background-batch.js";

/**
 * prebuild-followup — 预构建跟进：单页回填 + 位置/顺序放置 + 失败清单上报（agents 层，S4）。
 *
 * 对照表（tasks/{batchId}.prebuild.json）由 starter 落盘：任务 id 即 nodeId，
 * 槽位指回计划条目（含期望父节点 → 放置阶段用）。
 * subtask_end completed → 回填对应槽位 node_id + 把该页搬到期望父并收敛兄弟顺序；
 * 批次收尾 → 全量重排（补漏）+ 有失败任务则向原会话追加失败清单。
 * 后台路径永不抛错：读坏/写坏只记日志。
 * 边界：本文件只管 prebuild 批次的回填、放置与失败清单上报；batch 终态通知走 orchestrator/batch-terminal-followup.ts（M8-D9/D10 物理隔离），不在此处理。
 */

export interface PrebuildFollowupDeps {
  dataDir: string;
  userId: string;
  plans: LearningPlanService;
  taskService: TaskBatchService;
  chatService: ChatService;
  sessionId: string;
  /** 放置阶段（搬节点 + 重排顺序）用；缺省 = 不做放置（老调用点/纯回填测试） */
  mapService?: MapService;
}

async function readSidecar(dataDir: string, userId: string, batchId: string): Promise<PrebuildSidecar | null> {
  try {
    return (await fse.readJson(path.join(dataDir, userId, "tasks", `${batchId}.prebuild.json`))) as PrebuildSidecar;
  } catch {
    return null;
  }
}

/** 回写 sidecar（放置收尾标记；失败只记日志，标不标都不影响已完成的放置） */
async function writeSidecar(deps: PrebuildFollowupDeps, batchId: string, sidecar: PrebuildSidecar): Promise<void> {
  try {
    await fse.writeJson(
      path.join(deps.dataDir, deps.userId, "tasks", `${batchId}.prebuild.json`),
      sidecar,
      { spaces: 2 },
    );
  } catch (err) {
    logWarn("prebuild-followup: sidecar 回写失败（不阻塞）", {
      batchId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

async function backfillSlot(
  deps: PrebuildFollowupDeps,
  planId: string,
  slot: PrebuildSlot,
): Promise<void> {
  const plan = await deps.plans.getPlan(deps.userId, planId);
  if (!plan) return;
  if (slot.kind === "concept-task" && slot.concept_id !== undefined && slot.task_index !== undefined) {
    const concepts = plan.concepts.map((c) =>
      c.id !== slot.concept_id
        ? c
        : { ...c, tasks: c.tasks.map((t, i) => (i === slot.task_index ? { ...t, node_id: slot.node_id } : t)) },
    );
    await deps.plans.updatePlan(deps.userId, planId, { concepts });
  } else if (slot.kind === "application" && slot.application_id) {
    const applications = plan.applications.map((a) =>
      a.id === slot.application_id ? { ...a, node_id: slot.node_id } : a,
    );
    await deps.plans.updatePlan(deps.userId, planId, { applications });
  } else if (slot.kind === "extension" && slot.extension_id) {
    const extensions = plan.extensions.map((e) =>
      e.id === slot.extension_id ? { ...e, node_id: slot.node_id } : e,
    );
    await deps.plans.updatePlan(deps.userId, planId, { extensions });
  }
}

/** 单页完成即回填 + 放置；失败不回填（等收尾统一上报）。 */
export async function handlePrebuildProgressEvent(
  deps: PrebuildFollowupDeps,
  batchId: string,
  event: BatchProgressEvent,
): Promise<void> {
  try {
    if (event.type !== "subtask_end" || event.status !== "completed") return;
    const sidecar = await readSidecar(deps.dataDir, deps.userId, batchId);
    const slot = sidecar?.slots.find((s) => s.node_id === event.taskId);
    if (!sidecar || !slot) {
      logWarn("prebuild-followup: 完成任务无对照槽位，跳过回填", { batchId, taskId: event.taskId });
      return;
    }
    // 先放置后回填：放置失败也必须回填（回填决定"这页已存在"，与位置无关）
    if (deps.mapService) {
      await placePrebuildSlot(deps.mapService, deps.userId, { sidecar, nodeId: event.taskId });
    }
    await backfillSlot(deps, sidecar.plan_id, slot);
  } catch (err) {
    logWarn("prebuild-followup: 回填失败（不阻塞）", {
      batchId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

/** 收尾：先全量重排（补增量阶段漏掉的父），有失败任务则向原会话追加失败清单；全成功不打扰。 */
export async function handlePrebuildBatchDone(
  deps: PrebuildFollowupDeps,
  batchId: string,
): Promise<void> {
  try {
    await finalizePrebuildPlacement(deps, batchId);
    const batch = await deps.taskService.readBatch(deps.userId, batchId);
    // C4-G2：纯取消任务不算失败（用户已收到取消确认，cancelBatchJob 落 CANCEL_TASK_REPORT）。
    // 生产者/消费者同源（background-batch.ts），前缀匹配即可。
    const failed = Object.values(batch.tasks).filter(
      (t) => t.id !== batch.rootTaskId && t.status === "failed"
        && !(t.result?.report ?? "").startsWith(CANCEL_TASK_REPORT),
    );
    if (failed.length === 0) return;
    const sidecar = await readSidecar(deps.dataDir, deps.userId, batchId);
    const labelOf = (taskId: string): string => {
      const slot = sidecar?.slots.find((s) => s.node_id === taskId);
      return slot ? `${slot.label}（${taskId}）` : taskId;
    };
    const succeeded = Object.values(batch.tasks).filter(
      (t) => t.id !== batch.rootTaskId && t.status === "completed",
    ).length;
    const content =
      `预构建收尾：${succeeded} 页成功，${failed.length} 页失败：` +
      failed.map((t) => labelOf(t.id)).join("、") +
      `。请直接说「修复某页」即可重试（如：修复 ${failed[0].id}）。`;
    if (!deps.sessionId) {
      logWarn("prebuild-followup: 无会话可上报失败清单", { batchId, content });
      return;
    }
    await deps.chatService.appendMessage(deps.userId, deps.sessionId, {
      role: "assistant",
      content,
      ts: new Date().toISOString(),
    });
  } catch (err) {
    logWarn("prebuild-followup: 收尾上报失败（不阻塞）", {
      batchId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

/** 包给后台执行器：onProgress 同步回调内转异步（返回忽略），onDone 直调收尾。 */
export function createPrebuildFollowup(deps: PrebuildFollowupDeps, batchId: string): {
  onProgress: (event: BatchProgressEvent) => void;
  onDone: () => Promise<void>;
} {
  return {
    onProgress: (event) => {
      void handlePrebuildProgressEvent(deps, batchId, event);
    },
    onDone: () => handlePrebuildBatchDone(deps, batchId),
  };
}

/**
 * 收尾重排（批次终态调用，幂等）：对老批次（无放置信息的 sidecar）直接跳过，
 * 已重排过的（`placement_normalized`）也跳过；两者都只走一次盘读 + 一次标记回写。
 * 增量放置（每页完成时）不受此标记限制 —— 那是它自己的收敛路径。
 */
export async function finalizePrebuildPlacement(
  deps: PrebuildFollowupDeps,
  batchId: string,
): Promise<void> {
  if (!deps.mapService) return;
  const sidecar = await readSidecar(deps.dataDir, deps.userId, batchId);
  if (!sidecar?.plan_parent_node_id || sidecar.placement_normalized) return;
  await normalizePrebuildPlacement(deps.mapService, deps.userId, sidecar);
  await writeSidecar(deps, batchId, { ...sidecar, placement_normalized: true });
}

/**
 * 重启收敛用 headless 回填重放（C4-G2）：把已完成任务的槽位 node_id 写入计划，
 * 并对已建出的页面补做一次放置（重启可能中断在「建完但没放置」的窗口）。
 * 与 onProgress 单页回填同一映射（preset node_id == taskId），幂等（写相同值），
 * 失败槽位跳过。后台路径永不抛错。
 */
export async function replayPrebuildBackfill(
  deps: PrebuildFollowupDeps,
  batchId: string,
): Promise<void> {
  try {
    const batch = await deps.taskService.readBatch(deps.userId, batchId);
    const sidecar = await readSidecar(deps.dataDir, deps.userId, batchId);
    if (!sidecar) {
      logWarn("prebuild-followup: 重放无对照表，跳过", { batchId });
      return;
    }
    for (const task of Object.values(batch.tasks)) {
      if (task.id === batch.rootTaskId || task.status !== "completed") continue;
      const slot = sidecar.slots.find((s) => s.node_id === task.id);
      if (!slot) {
        logWarn("prebuild-followup: 完成任务无对照槽位，跳过回填", { batchId, taskId: task.id });
        continue;
      }
      if (deps.mapService) {
        await placePrebuildSlot(deps.mapService, deps.userId, { sidecar, nodeId: task.id });
      }
      await backfillSlot(deps, sidecar.plan_id, slot);
    }
  } catch (err) {
    logWarn("prebuild-followup: 回填重放失败（不阻塞）", {
      batchId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}
