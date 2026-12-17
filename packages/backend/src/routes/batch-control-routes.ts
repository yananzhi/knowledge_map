/**
 * batch-control-routes.ts — 长程任务批次控制端点（S12b 写操作）。
 *
 * 与 debug-routes.ts（read-only）区分：这里是写操作（暂停/单步/重跑），语义上不属于
 * read-only debug 路由，故独立成文件。但复用相同的访问控制：
 *   - 前缀 /api/debug/batch-control/* 仍命中 app.ts 的 /api/debug/ cookie 豁免（line 86）
 *   - 同一 DEBUG_TOKEN guard（?token= 或 x-debug-token 头）
 *
 * 端点：
 *   POST /api/debug/batch-control/:userId/:batchId/pause   — 暂停派发（不派新的，已 inflight 跑完）
 *   POST /api/debug/batch-control/:userId/:batchId/resume  — 解除暂停（注：dispatchPendingTasks 已 break 返回，
 *                                                            单纯 resume 不自动重新进入派发循环，需配合 step 或重触发）
 *   POST /api/debug/batch-control/:userId/:batchId/step    — 单步：暂停态下派一个 pending 后回暂停
 *   POST /api/debug/batch-control/:userId/:batchId/rerun/:taskId — 强制重跑：把 completed/failed 节点改回 pending
 *
 * rerun 实现细节（见 plan 风险 §4）：不能用 updateTaskStatus——它的 patch 对 undefined 跳过，
 * 无法清除旧 result。必须用 withBatchWrite 直接覆盖：status=pending, result=undefined,
 * startedAt/completedAt=undefined, attempt+1。批次运行中时下次 dispatchPendingTasks 自然 pick；
 * 批次已结束时改盘后无运行中 Orchestrator 重派，返回提示「已改盘，批次需重新触发」。
 */

import type { FastifyPluginCallback, FastifyRequest, FastifyReply } from "fastify";
import { config } from "../config.js";
import { TaskBatchService } from "../services/task-batch-service.js";
import { logWarn } from "../services/logger.js";
import { isValidUserId } from "../agents/path-guard.js";
import { getBatchControl } from "../agents/orchestrator/batch-control.js";
import { markMapScoped, requestDataDir, scopedOr } from "./request-scope.js";

/** batchId 格式：batch-<12字符traceId后缀> 或 prebuild-<ts>-<rand>（学习计划预构建批次）。
 * 放宽到字母数字下划线连字符，容纳未来格式。 */
const BATCH_ID_REGEX = /^(batch|prebuild)-[a-zA-Z0-9_-]{1,64}$/;
/** taskId 格式：父 LLM 生成，宽松校验防路径穿越。 */
const TASK_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;

function isValidBatchId(batchId: string): boolean {
  return BATCH_ID_REGEX.test(batchId);
}
function isValidTaskId(taskId: string): boolean {
  return TASK_ID_REGEX.test(taskId);
}

/** token 解析（与 debug-routes 同模式，独立重复以避免改 debug-routes 现有测试）。 */
function resolveToken(): string | null {
  const env = process.env.DEBUG_TOKEN;
  return env && env.length > 0 ? env : null;
}
function extractToken(req: FastifyRequest): string | null {
  const query = (req.query ?? {}) as Record<string, unknown>;
  const fromQuery = typeof query.token === "string" ? query.token : null;
  if (fromQuery) return fromQuery;
  const fromHeader = req.headers["x-debug-token"];
  if (typeof fromHeader === "string") return fromHeader;
  return null;
}

export interface BatchControlRoutesOptions {
  /** Override the token (used by tests). If omitted, reads process.env.DEBUG_TOKEN. */
  token?: string;
  /** Override the dataDir (used by tests). If omitted, reads the global config.dataDir. */
  dataDir?: string;
}

export const batchControlRoutes: FastifyPluginCallback<BatchControlRoutesOptions> = (app, opts, done) => {
  if (!opts.dataDir) markMapScoped(app);

  function authorized(req: FastifyRequest): boolean {
    const expected = opts.token ?? resolveToken();
    if (!expected) return false; // closed by default
    return extractToken(req) === expected;
  }

  /** 403 helper（未授权统一返回，不泄露 token 状态）。 */
  function forbid(reply: FastifyReply): void {
    void reply.code(403).send({ error: "debug token required" });
  }

  // POST /pause — 暂停派发。运行中批次：getBatchControl 设 paused=true。
  // 找不到 control（批次未运行或已结束）：返回 404 提示。
  app.post("/api/debug/batch-control/:userId/:batchId/pause", async (req, reply) => {
    if (!authorized(req)) return forbid(reply);
    const { userId, batchId } = req.params as { userId: string; batchId: string };
    if (!isValidUserId(userId) || !isValidBatchId(batchId)) {
      return reply.code(400).send({ error: "invalid userId or batchId" });
    }
    const ctrl = getBatchControl(batchId);
    if (!ctrl) {
      return reply.code(404).send({ error: "批次未在运行（无控制句柄），无法暂停。批次可能已结束。" });
    }
    ctrl.setPaused(true);
    return { ok: true, batchId, paused: true };
  });

  // POST /resume — 解除暂停 flag。
  // 注意：dispatchPendingTasks 已 break 返回，单纯 resume 不会自动重新进入派发循环。
  // 真自动继续需重构成 spin-wait 或重触发 runOrchestrator(resumeFrom)，推 S13+。
  // 当前语义：清除 paused flag，配合后续 step 或外部重触发。
  app.post("/api/debug/batch-control/:userId/:batchId/resume", async (req, reply) => {
    if (!authorized(req)) return forbid(reply);
    const { userId, batchId } = req.params as { userId: string; batchId: string };
    if (!isValidUserId(userId) || !isValidBatchId(batchId)) {
      return reply.code(400).send({ error: "invalid userId or batchId" });
    }
    const ctrl = getBatchControl(batchId);
    if (!ctrl) {
      return reply.code(404).send({ error: "批次未在运行（无控制句柄），无需 resume。" });
    }
    ctrl.setPaused(false);
    return { ok: true, batchId, paused: false, note: "paused flag 已清除。若 dispatchPendingTasks 已退出，需重新触发批次或用 step 继续派发。" };
  });

  // POST /step — 单步：暂停态下派一个 pending 后回暂停。
  app.post("/api/debug/batch-control/:userId/:batchId/step", async (req, reply) => {
    if (!authorized(req)) return forbid(reply);
    const { userId, batchId } = req.params as { userId: string; batchId: string };
    if (!isValidUserId(userId) || !isValidBatchId(batchId)) {
      return reply.code(400).send({ error: "invalid userId or batchId" });
    }
    const ctrl = getBatchControl(batchId);
    if (!ctrl) {
      return reply.code(404).send({ error: "批次未在运行（无控制句柄），无法单步。" });
    }
    ctrl.stepOnce();
    return { ok: true, batchId, stepped: true };
  });

  // POST /rerun/:taskId — 强制重跑：把 completed/failed 节点改回 pending（清 result/时间戳，attempt+1）。
  // 批次运行中：下次 dispatchPendingTasks 自然 pick。批次已结束：改盘后无运行中 Orchestrator 重派，
  // 返回提示「已改盘，批次需重新触发才重派」。
  app.post("/api/debug/batch-control/:userId/:batchId/rerun/:taskId", async (req, reply) => {
    if (!authorized(req)) return forbid(reply);
    const { userId, batchId, taskId } = req.params as { userId: string; batchId: string; taskId: string };
    if (!isValidUserId(userId) || !isValidBatchId(batchId) || !isValidTaskId(taskId)) {
      return reply.code(400).send({ error: "invalid userId, batchId or taskId" });
    }

    const dataDir = scopedOr(req, opts.dataDir ?? config.dataDir, requestDataDir);
    const taskService = new TaskBatchService(dataDir);

    let batchStillRunning: boolean;
    try {
      // 用 withBatchWrite 临界区改盘，防并发丢更新
      await taskService.withBatchWrite(userId, batchId, async () => {
        const batch = await taskService.readBatch(userId, batchId);
        const task = batch.tasks[taskId];
        if (!task) {
          throw new Error(`Task 不存在: ${taskId}`);
        }
        if (task.status !== "completed" && task.status !== "failed") {
          throw new Error(`Task ${taskId} 当前状态为 ${task.status}，仅 completed/failed 可重跑`);
        }
        batch.tasks[taskId] = {
          ...task,
          status: "pending",
          result: undefined,
          startedAt: undefined,
          completedAt: undefined,
          attempt: task.attempt + 1,
        };
        batch.status = "running";
        await taskService.writeBatch(userId, batch);
      });
      // 改盘成功后，看批次是否有运行中 Orchestrator（control 句柄在不在）
      batchStillRunning = getBatchControl(batchId) !== null;
    } catch (err) {
      req.log.error({ userId, batchId, taskId, err }, "batch-control: rerun failed");
      return reply.code(400).send({ error: err instanceof Error ? err.message : "rerun failed" });
    }

    if (!batchStillRunning) {
      logWarn("batch-control: rerun 改盘成功但批次未运行", { userId, batchId, taskId });
      return {
        ok: true,
        batchId,
        taskId,
        rerun: true,
        warning: "已改盘（task 回 pending），但批次当前无运行中 Orchestrator，需重新触发批次才会重派。",
      };
    }
    return { ok: true, batchId, taskId, rerun: true };
  });

  done();
};
