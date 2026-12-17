import { randomUUID } from "node:crypto";
import type { TaskNode } from "@knowledge-world/shared";
import type { TaskBatchService } from "../../services/task-batch-service.js";
import { manualResolutionQuestion } from "./handoff-confirmation.js";

export interface MainAgentClaim {
  readonly task: TaskNode;
  readonly attemptId: string;
}

/** 领取与依赖检查在同一批次锁内；不在锁内执行 Agent 或操作地图。 */
export async function claimMainAgentTask(
  service: TaskBatchService, userId: string, batchId: string, taskId: string,
): Promise<MainAgentClaim | null> {
  return service.withBatchWrite(userId, batchId, async () => {
    const batch = await service.readBatch(userId, batchId);
    if (batch.status !== "running" && batch.status !== "reviewing") return null;
    const task = batch.tasks[taskId];
    if (!task || task.type !== "main-agent" || task.status !== "pending" || task.handoff?.state !== "pending") return null;
    const ready = (task.spec.dependsOn ?? []).every((id) => {
      const dependency = batch.tasks[id];
      if (!dependency || dependency.status !== "completed" || dependency.result?.status !== "completed") return false;
      return dependency.type !== "page-gen" || dependency.result.artifacts.updatedNodeIds.length > 0;
    });
    if (!ready) return null;
    const attemptId = randomUUID();
    const claimed: TaskNode = {
      ...task, status: "running", startedAt: new Date().toISOString(), attempt: task.attempt + 1,
      handoff: { ...task.handoff, state: "running", attemptId },
    };
    batch.tasks[taskId] = claimed;
    await service.writeBatch(userId, batch);
    return { task: claimed, attemptId };
  });
}

/** 完成仅接受当前 attempt 的回执；调用者必须先验证回执与操作结果。 */
export async function finishMainAgentTask(
  service: TaskBatchService, userId: string, batchId: string, taskId: string, attemptId: string, report: string,
): Promise<boolean> {
  return service.withBatchWrite(userId, batchId, async () => {
    const batch = await service.readBatch(userId, batchId);
    const task = batch.tasks[taskId];
    if ((batch.status !== "running" && batch.status !== "reviewing") || !task || task.type !== "main-agent" ||
        task.status !== "running" || task.handoff?.state !== "running" || task.handoff.attemptId !== attemptId) return false;
    batch.tasks[taskId] = {
      ...task, status: "completed", completedAt: new Date().toISOString(),
      handoff: { ...task.handoff, state: "completed" },
      result: { status: "completed", report, artifacts: { updatedNodeIds: [], files: [] }, metrics: { steps: 0, durationMs: 0 } },
    };
    await service.writeBatch(userId, batch);
    return true;
  });
}

/** Complete a suspended uncertain delete only after its operation journal was recovered and verified. */
export async function finishRecoveredMainAgentDelete(
  service: TaskBatchService,
  userId: string,
  batchId: string,
  taskId: string,
  attemptId: string,
  report: string,
): Promise<boolean> {
  return service.withBatchWrite(userId, batchId, async () => {
    const batch = await service.readBatch(userId, batchId);
    const task = batch.tasks[taskId];
    if ((batch.status !== "running" && batch.status !== "reviewing") || !task || task.type !== "main-agent"
      || task.status !== "suspended" || task.handoff?.state !== "uncertain" || task.handoff.attemptId !== attemptId) return false;
    batch.tasks[taskId] = {
      ...task,
      status: "completed",
      completedAt: new Date().toISOString(),
      handoff: { ...task.handoff, state: "completed", reason: undefined },
      result: { status: "completed", report, artifacts: { updatedNodeIds: [], files: [] }, metrics: { steps: 0, durationMs: 0 } },
    };
    await service.writeBatch(userId, batch);
    return true;
  });
}

/** 未完成的交接保留明确原因，停止自动向下游放行。 */
export async function suspendMainAgentTask(
  service: TaskBatchService, userId: string, batchId: string, taskId: string, attemptId: string,
  state: "needs_user" | "uncertain" | "retry_wait", reason: string, nextAttemptAt?: string,
  confirmation?: NonNullable<TaskNode["handoff"]>["confirmation"],
): Promise<boolean> {
  return service.withBatchWrite(userId, batchId, async () => {
    const batch = await service.readBatch(userId, batchId);
    const task = batch.tasks[taskId];
    if ((batch.status !== "running" && batch.status !== "reviewing") || !task || task.type !== "main-agent" ||
        task.status !== "running" || task.handoff?.state !== "running" || task.handoff.attemptId !== attemptId) return false;
    batch.tasks[taskId] = { ...task, status: "suspended", handoff: { ...task.handoff, state, reason,
      ...(nextAttemptAt ? { nextAttemptAt } : {}), ...(confirmation ? { confirmation } : {}) } };
    await service.writeBatch(userId, batch);
    return true;
  });
}

/** 仅重排明确没有开始执行的暂时性失败；取消或新 attempt 均不可复活。 */
export async function requeueMainAgentTask(
  service: TaskBatchService, userId: string, batchId: string, taskId: string, attemptId: string,
  now = new Date().toISOString(),
): Promise<boolean> {
  return service.withBatchWrite(userId, batchId, async () => {
    const batch = await service.readBatch(userId, batchId);
    const task = batch.tasks[taskId];
    if ((batch.status !== "running" && batch.status !== "reviewing") || !task || task.type !== "main-agent" ||
        task.status !== "suspended" || task.handoff?.state !== "retry_wait" || task.handoff.attemptId !== attemptId ||
        !task.handoff.nextAttemptAt || !Number.isFinite(Date.parse(task.handoff.nextAttemptAt)) ||
        !Number.isFinite(Date.parse(now)) || Date.parse(task.handoff.nextAttemptAt) > Date.parse(now)) return false;
    batch.tasks[taskId] = { ...task, status: "pending", handoff: { ...task.handoff, state: "pending", nextAttemptAt: undefined } };
    await service.writeBatch(userId, batch);
    return true;
  });
}

/** 调用者须先核验本会话内用户对相同清单的确认；这里只提交一次状态转换。 */
export async function confirmMainAgentTask(
  service: TaskBatchService, userId: string, batchId: string, taskId: string,
  sessionId: string, referrers: readonly string[],
): Promise<boolean> {
  return service.withBatchWrite(userId, batchId, async () => {
    const batch = await service.readBatch(userId, batchId);
    const task = batch.tasks[taskId];
    const confirmation = task?.handoff?.confirmation;
    if ((batch.status !== "running" && batch.status !== "reviewing") || batch.parentSessionId !== sessionId ||
        !task || task.type !== "main-agent" || task.status !== "suspended" || task.handoff?.state !== "needs_user" ||
        !confirmation || confirmation.approved || confirmation.referrers.length === 0 ||
        referrers.length !== confirmation.referrers.length || new Set(referrers).size !== referrers.length ||
        [...referrers].sort().some((id, index) => id !== [...confirmation.referrers].sort()[index])) return false;
    batch.tasks[taskId] = {
      ...task, status: "pending",
      handoff: { ...task.handoff, state: "pending", confirmation: { ...confirmation, approved: true }, reason: undefined },
    };
    await service.writeBatch(userId, batch);
    return true;
  });
}

/** 用户在原会话人工核对并确认后，保留确认来源并允许依赖继续。 */
export async function resolveManualHandoff(
  service: TaskBatchService, userId: string, batchId: string, taskId: string, sessionId: string, attemptId: string, expectedQuestion: string,
): Promise<boolean> {
  return service.withBatchWrite(userId, batchId, async () => {
    const batch = await service.readBatch(userId, batchId);
    const task = batch.tasks[taskId];
    if ((batch.status !== "running" && batch.status !== "reviewing") || batch.parentSessionId !== sessionId ||
        !task || task.type !== "main-agent" || task.status !== "suspended" || !task.handoff ||
        (task.handoff.state !== "uncertain" && task.handoff.state !== "needs_user") || (task.handoff.confirmation && !task.handoff.confirmation.approved) ||
        task.handoff.attemptId !== attemptId ||
        manualResolutionQuestion(batchId, taskId, attemptId, task.spec.description, task.handoff.reason ?? "需要核对") !== expectedQuestion) return false;
    const confirmedAt = new Date().toISOString();
    batch.tasks[taskId] = { ...task, status: "completed", completedAt: confirmedAt,
      handoff: { ...task.handoff, state: "completed", reason: "用户已人工核对并确认继续", manualResolution: { sessionId, attemptId, confirmedAt } },
      result: { status: "completed", report: "用户已人工核对并确认完成，允许后续任务继续。", artifacts: { updatedNodeIds: [], files: [] }, metrics: { steps: 0, durationMs: 0 } } };
    await service.writeBatch(userId, batch);
    return true;
  });
}

