import type { Transport } from "../transport.js";
import { defaultTransport } from "./transport.js";

// ---------------------------------------------------------------------------
// Batch progress snapshot (A 项：Skill 后台 Job 进度轮询)
// ---------------------------------------------------------------------------

/** 后端 GET /api/batches/:userId/:batchId 返回的快照（面板口径四态）。 */
export interface BatchProgressSnapshot {
  batchId: string;
  status: string;
  rootRequest: string;
  total: number;
  pending: number;
  running: number;
  completed: number;
  failed: number;
  tasks: BatchSnapshotTask[];
  updatedAt: string;
}

export interface BatchSnapshotTask {
  taskId: string;
  taskType: string;
  parentId: string | null;
  label: string;
  status: "pending" | "running" | "completed" | "failed";
  reportSummary?: string;
}

/** GET 批次进度快照（只读，可高频轮询；404 = batch 不存在） */
export async function apiGetBatchProgress(
  userId: string,
  batchId: string,
  transport: Transport = defaultTransport(),
): Promise<BatchProgressSnapshot> {
  return transport.request("batch:query", {
    _url: `/api/batches/${userId}/${batchId}`,
    userId,
    batchId,
  }) as Promise<BatchProgressSnapshot>;
}

// ---------------------------------------------------------------------------
// 会话 batch 列表（发起会话恢复下拉用）
// ---------------------------------------------------------------------------

/** 后端 GET /api/batches/:userId[?sessionId=] 返回的行（updatedAt 倒序）。 */
export interface SessionBatchRow {
  batch_id: string;
  status: string;
  root_request: string;
  total: number;
  pending: number;
  running: number;
  completed: number;
  failed: number;
  updated_at: string;
  parent_session_id: string;
}

/** 列某用户（可选限定发起会话）的后台 batch（只读；空用户回空数组不 404）。 */
export async function apiListSessionBatches(
  userId: string,
  sessionId?: string,
  transport: Transport = defaultTransport(),
): Promise<SessionBatchRow[]> {
  const url = sessionId
    ? `/api/batches/${userId}?sessionId=${encodeURIComponent(sessionId)}`
    : `/api/batches/${userId}`;
  const body = await transport.request("batch:list", { _url: url, userId }) as {
    batches: SessionBatchRow[];
  };
  return body.batches;
}
