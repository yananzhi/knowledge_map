/**
 * batch-snapshot.ts — 轮询快照→增量事件转换器（A 项）。
 *
 * 轮询拿到的是全量快照（`GET /api/batches/:userId/:batchId`），面板吃的是
 * 增量事件：本模块做差分，把快照翻译成喂给 batchProgressReducer 的
 * BatchProgressEvent 序列，复用已测 reducer 逻辑。
 *
 * 差分规则（prev = 当前 BatchProgressState | null）：
 * - prev 为 null 或 batchId 变了 → 先发 batch_start（旧状态不混）。
 * - 快照任务不在 prev.tasks 里：
 *   running → subtask_start；pending → subtask_pending（轮询合成）；
 *   completed/failed → subtask_start + subtask_end（补 label）。
 * - 已在 prev 里：pending→running 补 subtask_start；非终态→终态发 subtask_end；
 *   其余不发（不重发已有 running，避免 reducer 无意义更新）。
 * - 快照 status=reviewing 且 prev 非 reviewing → batch_review。
 * - 快照终态（completed/failed/interrupted）→ batch_done（计数小结当 summary）。
 */
import type { BatchProgressEvent } from "./batch-progress-types.js";
import type { BatchProgressSnapshot } from "../../services/api/batch.js";
import type { BatchProgressState } from "./batch-progress-reducer.js";

const TERMINAL = new Set(["completed", "failed", "interrupted"]);

export function batchSnapshotToEvents(
  prev: BatchProgressState | null,
  snap: BatchProgressSnapshot,
): BatchProgressEvent[] {
  const events: BatchProgressEvent[] = [];
  const sameBatch = prev !== null && prev.batchId === snap.batchId;

  if (!sameBatch) {
    events.push({
      type: "batch_start",
      batchId: snap.batchId,
      rootRequest: snap.rootRequest,
      taskCount: snap.total,
      concurrency: 0,
    });
  }

  for (const t of snap.tasks) {
    const old = sameBatch ? prev?.tasks[t.taskId] : undefined;
    if (!old) {
      // 新任务：终态的补 start（带 label）再 end；非终态按态发。
      if (t.status === "completed" || t.status === "failed") {
        events.push({ type: "subtask_start", taskId: t.taskId, taskType: t.taskType, parentId: t.parentId, label: t.label });
        events.push({ type: "subtask_end", taskId: t.taskId, status: t.status, reportSummary: t.reportSummary ?? "" });
      } else if (t.status === "running") {
        events.push({ type: "subtask_start", taskId: t.taskId, taskType: t.taskType, parentId: t.parentId, label: t.label });
      } else {
        events.push({ type: "subtask_pending", taskId: t.taskId, taskType: t.taskType, parentId: t.parentId, label: t.label, ...(t.reportSummary ? { reportSummary: t.reportSummary } : {}) });
      }
      continue;
    }
    // 已有任务：只发跃迁。
    if (t.status === "pending" && (old.status === "running" || (old.status === "pending" && old.reportSummary !== t.reportSummary))) {
      events.push({ type: "subtask_pending", taskId: t.taskId, taskType: t.taskType, parentId: t.parentId, label: t.label, ...(t.reportSummary ? { reportSummary: t.reportSummary } : {}) });
    } else if (old.status === "pending" && t.status === "running") {
      events.push({ type: "subtask_start", taskId: t.taskId, taskType: t.taskType, parentId: t.parentId, label: t.label });
    } else if ((old.status === "pending" || old.status === "running") && (t.status === "completed" || t.status === "failed")) {
      events.push({ type: "subtask_end", taskId: t.taskId, status: t.status, reportSummary: t.reportSummary ?? "" });
    }
  }

  if (snap.status === "reviewing" && (!sameBatch || prev?.status !== "reviewing")) {
    events.push({ type: "batch_review", batchId: snap.batchId, phase: "reviewing" });
  }
  if (TERMINAL.has(snap.status)) {
    events.push({
      type: "batch_done",
      batchId: snap.batchId,
      status: snap.status,
      summary: `共${snap.total}，完成${snap.completed}，失败${snap.failed}`,
    });
  }
  return events;
}

/** 快照是否终态（轮询停条件）。 */
export function isBatchSnapshotTerminal(snap: BatchProgressSnapshot): boolean {
  return TERMINAL.has(snap.status);
}
