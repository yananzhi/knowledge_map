import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { CURRENT_TASK_BATCH_VERSION, type TaskBatch, type TaskNode } from "@knowledge-world/shared";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import { claimMainAgentTask, confirmMainAgentTask, finishMainAgentTask, finishRecoveredMainAgentDelete, requeueMainAgentTask, resolveManualHandoff, suspendMainAgentTask } from "./main-agent-handoff.js";
import { cancelBatchJob } from "./background-batch.js";
import { manualResolutionQuestion } from "./handoff-confirmation.js";

const dir = path.join(process.cwd(), `data-test-handoff-${process.pid}-${Date.now()}`);
const user = "handoff-user";
const batchId = "batch-handoff";
const now = "2026-11-05T00:00:00.000Z";

function node(id: string, type: "page-gen" | "main-agent", status: TaskNode["status"]): TaskNode {
  return {
    id, type, parentId: "root", status, childIds: [], attempt: 0, createdAt: now,
    spec: { type, description: id, acceptanceCriteria: [], inputs: {}, ...(type === "main-agent" ? { dependsOn: ["page"] } : {}) },
    ...(type === "main-agent" ? { handoff: { operationId: `${batchId}/${id}`, state: "pending" as const } } : {}),
  };
}

async function seed(pageStatus: TaskNode["status"] = "completed"): Promise<TaskBatchService> {
  const service = new TaskBatchService(dir);
  const root = { ...node("root", "page-gen", "running"), parentId: null, childIds: ["page", "main"] };
  const page = node("page", "page-gen", pageStatus);
  if (pageStatus === "completed") page.result = { status: "completed", report: "done", artifacts: { updatedNodeIds: ["new-page"], files: [] }, metrics: { steps: 1, durationMs: 1 } };
  const batch: TaskBatch = {
    _version: CURRENT_TASK_BATCH_VERSION, batchId, userRequest: "拆页", parentSessionId: "session",
    status: "running", concurrency: 2, rootTaskId: "root", tasks: { root, page, main: node("main", "main-agent", "pending") },
    createdAt: now, updatedAt: now, traceId: "trace",
  };
  await service.writeBatch(user, batch);
  return service;
}

describe("主 Agent 交接持久状态", () => {
  beforeEach(async () => { await removeDirWithRetry(dir); });
  afterEach(async () => { await removeDirWithRetry(dir); });

  it("依赖失败时禁止认领；页面成功且有交付后只能认领一次", async () => {
    const service = await seed("failed");
    assert.equal(await claimMainAgentTask(service, user, batchId, "main"), null);
    await service.withBatchWrite(user, batchId, async () => {
      const batch = await service.readBatch(user, batchId);
      batch.tasks.page.status = "completed";
      batch.tasks.page.result = { status: "completed", report: "done", artifacts: { updatedNodeIds: ["new-page"], files: [] }, metrics: { steps: 1, durationMs: 1 } };
      await service.writeBatch(user, batch);
    });
    const claims = await Promise.all([claimMainAgentTask(service, user, batchId, "main"), claimMainAgentTask(service, user, batchId, "main")]);
    assert.equal(claims.filter(Boolean).length, 1);
    assert.equal((await service.readBatch(user, batchId)).tasks.main.handoff?.state, "running");
  });

  it("旧 attempt 不能覆盖结果，正确回执才完成任务", async () => {
    const service = await seed();
    const claim = await claimMainAgentTask(service, user, batchId, "main");
    assert.ok(claim);
    assert.equal(await finishMainAgentTask(service, user, batchId, "main", "old", "完成"), false);
    assert.equal(await finishMainAgentTask(service, user, batchId, "main", claim.attemptId, "完成"), true);
    const task = (await service.readBatch(user, batchId)).tasks.main;
    assert.equal(task.status, "completed");
    assert.equal(task.result?.report, "完成");
    assert.equal(await finishMainAgentTask(service, user, batchId, "main", claim.attemptId, "重复"), false);
  });

  it("仅当前 uncertain attempt 可提交已恢复删除的日志证据", async () => {
    const service = await seed();
    const claim = await claimMainAgentTask(service, user, batchId, "main");
    assert.ok(claim);
    await suspendMainAgentTask(service, user, batchId, "main", claim.attemptId, "uncertain", "进程中断");
    assert.equal(await finishRecoveredMainAgentDelete(service, user, batchId, "main", "old-attempt", "已恢复删除"), false);
    assert.equal(await finishRecoveredMainAgentDelete(service, user, batchId, "main", claim.attemptId, "已恢复删除"), true);
    const saved = (await service.readBatch(user, batchId)).tasks.main;
    assert.equal(saved.handoff?.state, "completed");
    assert.equal(saved.result?.report, "已恢复删除");
  });

  it("页面标记完成但未交付节点时不允许执行后续交接", async () => {
    const service = await seed();
    await service.withBatchWrite(user, batchId, async () => {
      const batch = await service.readBatch(user, batchId);
      if (batch.tasks.page.result) batch.tasks.page.result.artifacts.updatedNodeIds = [];
      await service.writeBatch(user, batch);
    });
    assert.equal(await claimMainAgentTask(service, user, batchId, "main"), null);
  });

  it("取消批次后不接受迟到回执", async () => {
    const service = await seed();
    const claim = await claimMainAgentTask(service, user, batchId, "main");
    assert.ok(claim);
    await service.withBatchWrite(user, batchId, async () => {
      const batch = await service.readBatch(user, batchId);
      batch.status = "failed";
      await service.writeBatch(user, batch);
    });
    assert.equal(await finishMainAgentTask(service, user, batchId, "main", claim.attemptId, "迟到"), false);
  });

  it("取消在途交接时记录副作用结果不明，并阻止迟到回执", async () => {
    const service = await seed();
    const claim = await claimMainAgentTask(service, user, batchId, "main");
    assert.ok(claim);
    await cancelBatchJob(user, dir, batchId);
    const batch = await service.readBatch(user, batchId);
    assert.equal(batch.status, "failed");
    assert.equal(batch.tasks.main.handoff?.state, "uncertain");
    assert.match(batch.tasks.main.result?.report ?? "", /不明/);
    assert.equal(batch.tasks.page.status, "completed");
    assert.equal(await finishMainAgentTask(service, user, batchId, "main", claim.attemptId, "迟到"), false);
    assert.equal(await claimMainAgentTask(service, user, batchId, "main"), null);
  });

  it("运行中断后保守标记结果不明，不会重复自动执行", async () => {
    const service = await seed();
    const claim = await claimMainAgentTask(service, user, batchId, "main");
    assert.ok(claim);
    await service.scanForResume(user);
    const task = (await service.readBatch(user, batchId)).tasks.main;
    assert.equal(task.handoff?.state, "uncertain");
    assert.equal(await claimMainAgentTask(service, user, batchId, "main"), null);
    assert.equal(await finishMainAgentTask(service, user, batchId, "main", claim.attemptId, "迟到"), false);
  });

  it("人工核对绑定原会话、尝试和完整任务内容，旧确认不能放行", async () => {
    const service = await seed();
    const claim = await claimMainAgentTask(service, user, batchId, "main");
    assert.ok(claim);
    await suspendMainAgentTask(service, user, batchId, "main", claim.attemptId, "uncertain", "结果不明");
    const question = manualResolutionQuestion(batchId, "main", claim.attemptId, "main", "结果不明");
    assert.equal(await resolveManualHandoff(service, user, batchId, "main", "other", claim.attemptId, question), false);
    assert.equal(await resolveManualHandoff(service, user, batchId, "main", "session", "old-attempt", question), false);
    assert.equal(await resolveManualHandoff(service, user, batchId, "main", "session", claim.attemptId, `${question}变更`), false);
    assert.equal(await resolveManualHandoff(service, user, batchId, "main", "session", claim.attemptId, question), true);
    assert.equal(await resolveManualHandoff(service, user, batchId, "main", "session", claim.attemptId, question), false);
    const saved = (await service.readBatch(user, batchId)).tasks.main;
    assert.equal(saved.handoff?.manualResolution?.attemptId, claim.attemptId);
    assert.match(saved.result?.report ?? "", /用户已人工核对/);
  });

  it("引用已确认后状态变化，人工处理可继续；未确认的删除不能绕过原确认", async () => {
    const service = await seed();
    const claim = await claimMainAgentTask(service, user, batchId, "main");
    assert.ok(claim);
    const confirmation = { kind: "delete_referrers" as const, nodeId: "old", nodeHash: "a".repeat(64), referrers: ["link-a"], approved: false };
    await suspendMainAgentTask(service, user, batchId, "main", claim.attemptId, "needs_user", "需要确认", undefined, confirmation);
    const firstQuestion = manualResolutionQuestion(batchId, "main", claim.attemptId, "main", "需要确认");
    assert.equal(await resolveManualHandoff(service, user, batchId, "main", "session", claim.attemptId, firstQuestion), false);
    await service.withBatchWrite(user, batchId, async () => {
      const batch = await service.readBatch(user, batchId);
      const handoff = batch.tasks.main.handoff;
      assert.ok(handoff?.confirmation);
      handoff.confirmation.approved = true;
      handoff.reason = "确认后节点发生变化";
      await service.writeBatch(user, batch);
    });
    const secondQuestion = manualResolutionQuestion(batchId, "main", claim.attemptId, "main", "确认后节点发生变化");
    assert.equal(await resolveManualHandoff(service, user, batchId, "main", "session", claim.attemptId, secondQuestion), true);
  });

  it("会话忙时等待截止后可重新领取，取消后不得复活", async () => {
    const service = await seed();
    const claim = await claimMainAgentTask(service, user, batchId, "main");
    assert.ok(claim);
    assert.equal(await suspendMainAgentTask(service, user, batchId, "main", claim.attemptId, "retry_wait", "会话忙", "2026-11-05T00:01:00.000Z"), true);
    assert.equal(await requeueMainAgentTask(service, user, batchId, "main", claim.attemptId, "2026-11-05T00:00:30.000Z"), false);
    assert.equal(await requeueMainAgentTask(service, user, batchId, "main", claim.attemptId, "2026-11-05T00:01:00.000Z"), true);
    const next = await claimMainAgentTask(service, user, batchId, "main");
    assert.ok(next);
    assert.notEqual(next.attemptId, claim.attemptId);
    assert.equal(await finishMainAgentTask(service, user, batchId, "main", claim.attemptId, "过期"), false);
    await suspendMainAgentTask(service, user, batchId, "main", next.attemptId, "retry_wait", "忙", "2026-11-05T00:01:00.000Z");
    await service.withBatchWrite(user, batchId, async () => {
      const batch = await service.readBatch(user, batchId);
      batch.status = "failed";
      await service.writeBatch(user, batch);
    });
    assert.equal(await requeueMainAgentTask(service, user, batchId, "main", next.attemptId, "2026-11-05T00:02:00.000Z"), false);
  });

  it("只有原会话确认精确引用清单才可恢复删除交接", async () => {
    const service = await seed();
    const claim = await claimMainAgentTask(service, user, batchId, "main");
    assert.ok(claim);
    const confirmation = { kind: "delete_referrers" as const, nodeId: "old", nodeHash: "a".repeat(64), referrers: ["link-a", "link-b"], approved: false };
    await suspendMainAgentTask(service, user, batchId, "main", claim.attemptId, "needs_user", "等待确认", undefined, confirmation);
    assert.equal(await confirmMainAgentTask(service, user, batchId, "main", "other", ["link-a", "link-b"]), false);
    assert.equal(await confirmMainAgentTask(service, user, batchId, "main", "session", ["link-a"]), false);
    assert.equal(await confirmMainAgentTask(service, user, batchId, "main", "session", ["link-b", "link-a"]), true);
    assert.equal(await confirmMainAgentTask(service, user, batchId, "main", "session", ["link-a", "link-b"]), false);
    const next = await claimMainAgentTask(service, user, batchId, "main");
    assert.equal(next?.task.handoff?.confirmation?.approved, true);
  });
});
