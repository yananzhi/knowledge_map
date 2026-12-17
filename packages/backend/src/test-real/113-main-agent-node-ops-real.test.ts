import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { runRealCaseAndSaveOnPass, type RealMode } from "./_helpers.js";
import { TaskBatchService } from "../services/task-batch-service.js";
import { MapService } from "../services/map-service.js";
import type { TaskNode } from "@knowledge-world/shared";

const POLL_INTERVAL_MS = 1_000;
const BATCH_TIMEOUT_MS = 8 * 60_000;
const REVIEW_SETTLE_TIMEOUT_MS = 30_000;

function verificationTool(task: TaskNode): string | undefined {
  const verification = task.spec.inputs.constraints?.verification;
  if (typeof verification !== "object" || verification === null || !("tool" in verification)) return undefined;
  return typeof verification.tool === "string" ? verification.tool : undefined;
}

async function waitForRequestedTasks(
  service: TaskBatchService,
  userId: string,
  batchId: string,
): Promise<Awaited<ReturnType<TaskBatchService["readBatch"]>>> {
  // 核心 DAG 完成后留出 Review 收敛窗口，让真机录制包含 finalize_batch；
  // Review 明确进入 needs_user 时保留现场并验证已经完成的用户请求链路。
  const deadline = Date.now() + BATCH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const batch = await service.readBatch(userId, batchId);
    const tasks = Object.values(batch.tasks);
    const pageSummary = tasks.find((task) => task.type === "page-gen" && task.spec.inputs.nodeId === "replacement-summary");
    const pageDetail = tasks.find((task) => task.type === "page-gen" && task.spec.inputs.nodeId === "replacement-detail");
    const mainTasks = tasks.filter((task) => task.type === "main-agent");
    const move = mainTasks.find((task) => verificationTool(task) === "move_node");
    const link = mainTasks.find((task) => verificationTool(task) === "create_link_node");
    const remove = mainTasks.find((task) => verificationTool(task) === "delete_node");
    const requested = [pageSummary, pageDetail, move, link, remove];
    if (requested.every((task) => task && (task.status === "completed" || task.status === "failed")) ||
        batch.status === "completed" || batch.status === "failed") {
      const settleDeadline = Date.now() + REVIEW_SETTLE_TIMEOUT_MS;
      let settledBatch = batch;
      while (Date.now() < settleDeadline) {
        if (settledBatch.status === "completed" || settledBatch.status === "failed" ||
            Object.values(settledBatch.tasks).some((task) =>
              task.type === "main-agent" && task.status === "suspended" && task.handoff?.state === "needs_user",
            )) {
          return settledBatch;
        }
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
        settledBatch = await service.readBatch(userId, batchId);
      }
      return settledBatch;
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  return service.readBatch(userId, batchId);
}

describe("113-main-agent-node-ops (real)", () => {
  it("真实 planner 先交付页面，再建引用、移动节点并删除旧页", async () => {
    const realMode = (process.env.TEST_REAL_MODE ?? "force-real") as RealMode;
    await runRealCaseAndSaveOnPass("113-main-agent-node-ops", {
      realMode,
      introGenerationMode: "simple",
      visualReviewMode: "off",
    }, async (result) => {
      assert.ok(
        result.steps.some((step) => step.toolCalls.some((call) => call.tool_name === "start_batch")),
        "用户请求必须真实启动后台批次",
      );

      const batches = new TaskBatchService(result.dataDir);
      const ids = await batches.listBatches(result.userId);
      assert.equal(ids.length, 1, "隔离用例应只创建一个批次");
      const batch = await waitForRequestedTasks(batches, result.userId, ids[0]);
      assert.notEqual(batch.status, "failed", `批次在 Review 阶段失败：${JSON.stringify(batch.tasks)}`);

      const tasks = Object.values(batch.tasks).filter((task) => task.id !== batch.rootTaskId);
      const pageTasks = tasks.filter((task) => task.type === "page-gen");
      const summaryTask = pageTasks.find((task) => task.spec.inputs.nodeId === "replacement-summary");
      const detailTask = pageTasks.find((task) => task.spec.inputs.nodeId === "replacement-detail");
      assert.ok(summaryTask && detailTask, "planner 必须写入两个指定页面任务");
      assert.equal(summaryTask.status, "completed");
      assert.equal(detailTask.status, "completed");

      const mainTasks = tasks.filter((task) => task.type === "main-agent");
      const moveTask = mainTasks.find((task) => verificationTool(task) === "move_node");
      const linkTask = mainTasks.find((task) => verificationTool(task) === "create_link_node");
      const deleteTask = mainTasks.find((task) => verificationTool(task) === "delete_node");
      assert.ok(moveTask && linkTask && deleteTask, "planner 必须把移动、建引用、删除交给主 Agent 工具执行");
      for (const task of [moveTask, linkTask, deleteTask]) {
        assert.equal(task.status, "completed", `${task.id} 未完成`);
        assert.equal(task.handoff?.state, "completed", `${task.id} 缺少有效交接回执`);
      }
      for (const pageTask of [summaryTask, detailTask]) {
        assert.ok(moveTask.spec.dependsOn?.includes(pageTask.id), `移动必须等待页面交付：${pageTask.id}`);
        assert.ok(linkTask.spec.dependsOn?.includes(pageTask.id), `建引用必须等待页面交付：${pageTask.id}`);
        assert.ok(pageTask.completedAt && moveTask.startedAt && pageTask.completedAt <= moveTask.startedAt);
        assert.ok(pageTask.completedAt && linkTask.startedAt && pageTask.completedAt <= linkTask.startedAt);
      }
      assert.ok(deleteTask.spec.dependsOn?.includes(moveTask.id));
      assert.ok(deleteTask.spec.dependsOn?.includes(linkTask.id));
      assert.ok(moveTask.completedAt && deleteTask.startedAt && moveTask.completedAt <= deleteTask.startedAt);
      assert.ok(linkTask.completedAt && deleteTask.startedAt && linkTask.completedAt <= deleteTask.startedAt);
      const map = new MapService(result.dataDir);
      const summary = await map.readNode(result.userId, "replacement-summary");
      const detail = await map.readNode(result.userId, "replacement-detail");
      const link = await map.readNode(result.userId, "pressure-detail-reference");
      assert.equal(detail.parent, summary.id, "move_node 的最终 parent 必须落盘");
      assert.ok(summary.children.includes(detail.id), "新父节点的 children 必须同步更新");
      assert.equal(link.link_target, detail.id, "引用节点必须指向详解页");
      assert.ok((await fs.readdir(path.join(result.dataDir, result.userId, "nodes", summary.id))).some((name) => name.endsWith(".html")));
      assert.ok((await fs.readdir(path.join(result.dataDir, result.userId, "nodes", detail.id))).some((name) => name.endsWith(".html")));
      await assert.rejects(() => map.readNode(result.userId, "intro10"), /ENOENT/);
    });
  });
});
