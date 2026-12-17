/**
 * batch-query-routes.ts — 只读批次进度查询端点（A 项）。
 *
 * 背景：Skill 路径 `startBatchJob` fire-and-forget，`onProgress` 无人消费；
 * turn 结束 SSE 即关，后台 Job 比连接活得长。前端面板靠轮询此端点拿真相
 * （双模式：两端都走 HttpTransport 直打 Fastify，无 IPC 活）。
 *
 * 端点：GET /api/batches/:userId/:batchId → 200 快照：
 *   { batchId, status, rootRequest, total/pending/running/completed/failed,
 *     tasks: [{ taskId, taskType, parentId, label, status, reportSummary? }], updatedAt }
 *
 * 端点：GET /api/batches/:userId[?sessionId=] → 200 列表（updatedAt 倒序）：
 *   { batches: [{ batch_id, status, root_request, total/pending/running/completed/failed,
 *     updated_at, parent_session_id }] }
 *   sessionId 给了只回该发起会话的（前端切会话恢复下拉用）；损坏批次跳过。
 *
 * 面板口径（计数与 tasks[] 严格一致，都按映射后四态统计）：
 * - root 占位任务（rootTaskId）不计入 tasks/total（与 list_batches 一致，面板只渲染子树）。
 * - 任务四态映射（面板 SubTaskState 只有 pending/running/completed/failed）：
 *   suspended→pending、interrupted→failed。
 * - 批次 planning→running（面板无 planning 态）。
 *
 * 错误分类：userId/batchId 非法 → 400；batch 不存在 → 404；fs/内部错误 → 500。
 */

import type { FastifyInstance, FastifyPluginCallback, FastifyRequest, FastifyReply } from "fastify";
import { config } from "../config.js";
import { TaskBatchService } from "../services/task-batch-service.js";
import { isValidUserId } from "../agents/path-guard.js";
import type { TaskNodeStatus } from "@knowledge-world/shared";
import { markMapScoped, requestDataDir, scopedOr } from "./request-scope.js";

/** batchId 格式：batch-<id> 或 prebuild-<ts>-<rand>（与 batch-control-routes 同口径）。 */
const BATCH_ID_REGEX = /^(batch|prebuild)-[a-zA-Z0-9_-]{1,64}$/;

function isValidBatchId(batchId: string): boolean {
  return BATCH_ID_REGEX.test(batchId);
}

/** 面板任务四态（对齐前端 SubTaskState["status"]）。 */
export type PanelTaskStatus = "pending" | "running" | "completed" | "failed";

function mapTaskStatus(s: TaskNodeStatus): PanelTaskStatus {
  switch (s) {
    case "pending":
    case "suspended":
      return "pending";
    case "running":
      return "running";
    case "completed":
      return "completed";
    case "failed":
    case "interrupted":
      return "failed";
  }
}

/** 面板批次态（对齐前端 BatchProgressState["status"]，无 planning）。 */
function mapBatchStatus(s: string): string {
  return s === "planning" ? "running" : s;
}

/** 面板口径计数（root 占位除外；suspended→pending、interrupted→failed）。 */
function countPanelTasks(tasks: Array<{ id: string; status: TaskNodeStatus }>, rootTaskId: string): {
  total: number;
  pending: number;
  running: number;
  completed: number;
  failed: number;
} {
  let pending = 0;
  let running = 0;
  let completed = 0;
  let failed = 0;
  let total = 0;
  for (const t of tasks) {
    if (t.id === rootTaskId) continue;
    total++;
    switch (mapTaskStatus(t.status)) {
      case "pending":
        pending++;
        break;
      case "running":
        running++;
        break;
      case "completed":
        completed++;
        break;
      case "failed":
        failed++;
        break;
    }
  }
  return { total, pending, running, completed, failed };
}

export interface BatchQueryRoutesOptions {
  /** Override the dataDir (used by tests). If omitted, reads the global config.dataDir. */
  dataDir?: string;
}

export const batchQueryRoutes: FastifyPluginCallback<BatchQueryRoutesOptions> = (app, opts, done) => {
  const dataDir = opts.dataDir ?? config.dataDir;
  if (!opts.dataDir) markMapScoped(app);

  app.get<{ Params: { userId: string; batchId: string } }>(
    "/api/batches/:userId/:batchId",
    async (req: FastifyRequest<{ Params: { userId: string; batchId: string } }>, reply: FastifyReply) => {
      const { userId, batchId } = req.params;
      const scopedDataDir = scopedOr(req, dataDir, requestDataDir);
      if (!isValidUserId(userId) || !isValidBatchId(batchId)) {
        req.log.warn({ userId, batchId }, "batch-query: GET /api/batches/:userId/:batchId — invalid params");
        return reply.code(400).send({ error: "Invalid userId or batchId" });
      }
      let batch;
      try {
        batch = await new TaskBatchService(scopedDataDir).readBatch(userId, batchId);
      } catch {
        req.log.warn({ userId, batchId }, "batch-query: GET /api/batches/:userId/:batchId — not found");
        return reply.code(404).send({ error: "Batch not found" });
      }
      try {
        const tasks = Object.values(batch.tasks).filter((t) => t.id !== batch.rootTaskId);
        const counts = countPanelTasks(Object.values(batch.tasks), batch.rootTaskId);
        const { total, pending, running, completed, failed } = counts;
        const panelTasks = tasks.map((t) => {
          const mapped = mapTaskStatus(t.status);
          const waiting = t.type === "main-agent" && t.status === "suspended" ? t.handoff : undefined;
          const waitingLabel = waiting?.state === "needs_user" ? "等待用户处理" :
            waiting?.state === "uncertain" ? "执行结果不明，需核对" :
            waiting?.state === "retry_wait" ? "等待重试" : undefined;
          const report = waitingLabel ? `${waitingLabel}${waiting?.reason ? `：${waiting.reason}` : ""}` : t.result?.report;
          return {
            taskId: t.id,
            taskType: t.type,
            parentId: t.parentId,
            label: t.spec.description,
            status: mapped,
            ...(report ? { reportSummary: report.slice(0, 200) } : {}),
          };
        });
        return {
          batchId: batch.batchId,
          status: mapBatchStatus(batch.status),
          rootRequest: batch.userRequest,
          total: tasks.length,
          pending,
          running,
          completed,
          failed,
          tasks: panelTasks,
          updatedAt: batch.updatedAt,
        };
      } catch (err) {
        req.log.error({ userId, batchId, err }, "batch-query: GET /api/batches/:userId/:batchId failed");
        return reply.code(500).send({ error: "Internal server error" });
      }
    },
  );

  app.get<{ Params: { userId: string }; Querystring: { sessionId?: string } }>(
    "/api/batches/:userId",
    async (
      req: FastifyRequest<{ Params: { userId: string }; Querystring: { sessionId?: string } }>,
      reply: FastifyReply,
    ) => {
      const { userId } = req.params;
      const sessionId = req.query.sessionId || undefined;
      const scopedDataDir = scopedOr(req, dataDir, requestDataDir);
      if (!isValidUserId(userId) || (sessionId !== undefined && !isValidUserId(sessionId))) {
        req.log.warn({ userId, sessionId }, "batch-query: GET /api/batches/:userId — invalid params");
        return reply.code(400).send({ error: "Invalid userId or sessionId" });
      }
      try {
        const taskService = new TaskBatchService(scopedDataDir);
        const ids = await taskService.listBatches(userId);
        const rows: Array<{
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
        }> = [];
        for (const id of ids) {
          try {
            // eslint-disable-next-line no-await-in-loop
            const b = await taskService.readBatch(userId, id);
            if (sessionId !== undefined && b.parentSessionId !== sessionId) continue;
            const counts = countPanelTasks(Object.values(b.tasks), b.rootTaskId);
            rows.push({
              batch_id: b.batchId,
              status: mapBatchStatus(b.status),
              root_request: b.userRequest,
              ...counts,
              updated_at: b.updatedAt,
              parent_session_id: b.parentSessionId,
            });
          } catch {
            // 单个损坏批次跳过（读失败已在别处记日志），不阻断列表
          }
        }
        rows.sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1));
        return { batches: rows };
      } catch (err) {
        req.log.error({ userId, sessionId, err }, "batch-query: GET /api/batches/:userId failed");
        return reply.code(500).send({ error: "Internal server error" });
      }
    },
  );

  done();
};

export async function registerBatchQueryRoutes(app: FastifyInstance, opts?: BatchQueryRoutesOptions): Promise<void> {
  await app.register(batchQueryRoutes, opts ?? {});
}
