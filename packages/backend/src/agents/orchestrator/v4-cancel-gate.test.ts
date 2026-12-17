/**
 * v4-cancel-gate.test.ts — V4a 取消确定性验证（0 token，全 mock）。
 *
 * 剧本（设计报告 §5.2）：
 * 1. 2 explore task，subAgent doStream 入口门控阻塞 → startBatchJob 后两者 running（被门控卡住）。
 * 2. cancelBatchJob → batch failed，两 task failed 且 report 为取消文案。
 * 3. 放行门控 → 在途写回落地 → 断言仍 failed（I5：终态只出不进；迟到写回不得复活）。
 * 4. 二次 cancel → alreadyTerminal:true 且 updatedAt 不变（零写入）。
 * 5. scanForResume → failed 批次不在恢复列表且文件无变化（不复活）。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createMockModel } from "../mock-llm.js";
import { TestContext } from "../test-context.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { MapService } from "../../services/map-service.js";
import { startBatchJob, queryBatchJob, cancelBatchJob } from "./background-batch.js";
import { createBatchControl, getBatchControl, deleteBatchControl } from "./batch-control.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import type { LLMConfig } from "../../services/llm/llm.js";

const TEST_DIR = path.join(process.cwd(), `data-test-v4-cancel-${process.pid}`);

function mockLlmConfig(): LLMConfig {
  return {
    protocol: "openai",
    provider: "mock",
    model: "mock-model",
    api_key: "test-key",
    base_url: "http://localhost",
  };
}

function plannerMock() {
  return createMockModel({
    multiRound: [
      { toolCalls: [{ toolName: "write_subtask_spec", args: {
        taskId: "task-a", type: "explore", description: "任务甲",
        acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-a" },
      } }] },
      { toolCalls: [{ toolName: "write_subtask_spec", args: {
        taskId: "task-b", type: "explore", description: "任务乙",
        acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-b" },
      } }] },
      { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
      { text: "规划完成" },
    ],
    subsequentResponse: { toolCalls: [{ toolName: "finalize_batch", args: { summary: "ok" } }] },
  });
}

describe("V4a 取消（cancel）", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("门控阻塞→cancel落failed→放行后仍failed→幂等→resume跳过", async () => {
    const ctx = new TestContext(TEST_DIR);
    await ctx.initUser("u1", [{ id: "math", label: "数学" }]);
    // explore 子 agent 直读节点 HTML：必须先建 seed 节点，否则失败发生在调 LLM 之前、门控不触发
    const mapService = new MapService(TEST_DIR);
    for (const nodeId of ["node-a", "node-b"]) {
      await mapService.addNode("u1", "math", { id: nodeId, label: nodeId });
      await mapService.addHtmlFile("u1", nodeId, `${nodeId}.html`,
        `<!DOCTYPE html><html><head><title>T</title></head><body><div id="a"></div></body></html>`);
    }

    let releaseGate!: () => void;
    const gate = new Promise<void>((r) => { releaseGate = r; });
    const gatedSubAgent = createMockModel({
      text: "探索报告",
      onBeforeStream: () => gate,
    });

    const { batchId } = await startBatchJob({
      userId: "u1",
      dataDir: TEST_DIR,
      userRequest: "v4 取消",
      parentSessionId: "sess-v4",
      llmConfig: mockLlmConfig(),
      plannerModelOverride: plannerMock(),
      subAgentModelOverride: gatedSubAgent,
    });

    // 等两 task 都被 pick（running，被门控卡住；query 计数含 root，故用读文件精确判定）
    const taskService = new TaskBatchService(TEST_DIR);
    let picked = false;
    for (let i = 0; i < 150 && !picked; i++) {
      const b = await taskService.readBatch("u1", batchId);
      picked = b.status === "running"
        && b.tasks["task-a"].status === "running"
        && b.tasks["task-b"].status === "running";
      if (!picked) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(picked, "两 task 应被 pick 为 running（门控卡住）");

    const cancelled = await cancelBatchJob("u1", TEST_DIR, batchId);
    assert.equal(cancelled.status, "failed");
    assert.equal(cancelled.alreadyTerminal, false);
    // B2 S4c 先例：cancelledTasks 含 root 占位 → root + task-a + task-b == 3
    assert.equal(cancelled.cancelledTasks, 3);

    const afterCancel = await taskService.readBatch("u1", batchId);
    assert.equal(afterCancel.status, "failed");
    for (const id of ["task-a", "task-b"]) {
      assert.equal(afterCancel.tasks[id].status, "failed");
      assert.equal(afterCancel.tasks[id].result?.report, "用户取消（cancel_batch），未执行");
    }

    // 放行门控：在途子 agent 写回落地，终态不得被翻回（I5 发现点）
    releaseGate();
    await new Promise((r) => setTimeout(r, 1000));
    const afterRelease = await taskService.readBatch("u1", batchId);
    assert.equal(afterRelease.status, "failed", "迟到写回不得把 batch 翻回非终态");
    for (const id of ["task-a", "task-b"]) {
      assert.equal(afterRelease.tasks[id].status, "failed", `迟到写回不得复活 ${id}`);
    }
    const updatedAtBefore = afterRelease.updatedAt;

    // 二次 cancel 幂等成功 + 零写入
    const again = await cancelBatchJob("u1", TEST_DIR, batchId);
    assert.equal(again.alreadyTerminal, true);
    assert.equal(again.cancelledTasks, 0);
    const afterAgain = await taskService.readBatch("u1", batchId);
    assert.equal(afterAgain.updatedAt, updatedAtBefore, "幂等 cancel 应零写入");

    // scanForResume 跳过 failed（不复活）
    const scan = await taskService.scanForResume("u1");
    assert.ok(!scan.some((s) => s.batchId === batchId), "failed 批次不得进入恢复列表");
    const afterScan = await taskService.readBatch("u1", batchId);
    assert.equal(afterScan.status, "failed");
  });

  it("control 中止语义：abort 幂等，get 与 create 共享同一 signal", async () => {
    const ctrl = createBatchControl("batch-abort-unit");
    try {
      assert.equal(ctrl.signal.aborted, false);
      const got = getBatchControl("batch-abort-unit");
      assert.ok(got);
      assert.equal(got.signal, ctrl.signal, "同一批次共享同一 signal");
      ctrl.abort();
      assert.equal(ctrl.signal.aborted, true);
      assert.equal(got.signal.aborted, true);
      ctrl.abort(); // 幂等，不抛
      assert.equal(ctrl.signal.aborted, true);
    } finally {
      deleteBatchControl("batch-abort-unit");
    }
  });

  it("cancel 触发 abort：在途 control 的 signal 被打断（标记先行，文案仍是取消）", async () => {
    const ctx = new TestContext(TEST_DIR);
    await ctx.initUser("u1", [{ id: "math", label: "数学" }]);
    const mapService = new MapService(TEST_DIR);
    for (const nodeId of ["node-a", "node-b"]) {
      await mapService.addNode("u1", "math", { id: nodeId, label: nodeId });
      await mapService.addHtmlFile("u1", nodeId, `${nodeId}.html`,
        `<!DOCTYPE html><html><head><title>T</title></head><body><div id="a"></div></body></html>`);
    }
    // 门控永不放行：子 agent 卡死在入口，cancel 后只能靠 abort 停（mock 层不消费 signal，
    // 此处只断言接线：control.signal 被打断；真流的中断由 AI SDK 保证）
    const gate = new Promise<void>(() => {});
    const gatedSubAgent = createMockModel({
      text: "探索报告",
      onBeforeStream: () => gate,
    });
    const { batchId } = await startBatchJob({
      userId: "u1",
      dataDir: TEST_DIR,
      userRequest: "v4 abort 接线",
      parentSessionId: "sess-v4-abort",
      llmConfig: mockLlmConfig(),
      plannerModelOverride: plannerMock(),
      subAgentModelOverride: gatedSubAgent,
    });
    const taskService = new TaskBatchService(TEST_DIR);
    let picked = false;
    for (let i = 0; i < 150 && !picked; i++) {
      const b = await taskService.readBatch("u1", batchId);
      picked = b.status === "running"
        && b.tasks["task-a"].status === "running"
        && b.tasks["task-b"].status === "running";
      if (!picked) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(picked, "两 task 应被 pick");
    const live = getBatchControl(batchId);
    assert.ok(live, "运行中批次应有 control");
    assert.equal(live.signal.aborted, false);

    const cancelled = await cancelBatchJob("u1", TEST_DIR, batchId);
    assert.equal(cancelled.status, "failed");
    // 接线断言：cancel 后同一 control 的 signal 已打断
    assert.equal(live.signal.aborted, true, "cancel 应 abort 在途 control");
    // 标记先行：文案是取消而非派发异常
    const after = await taskService.readBatch("u1", batchId);
    for (const id of ["task-a", "task-b"]) {
      assert.equal(after.tasks[id].result?.report, "用户取消（cancel_batch），未执行");
    }
  });
});
