/**
 * v3-rerun.test.ts — V3a 失败重试确定性验证（0 token，全 mock）。
 *
 * 剧本（设计报告 §4.2）：
 * 1. planner 写 2 spec（task-x 先，task-ok 后），concurrency=1 串行；
 *    subAgent 门控让第 1 次 doStream 调用抛错 → task-x failed，task-ok completed，
 *    批次 completed 且 failed==1（失败不阻塞整体）。
 * 2. 经真实 batch-control 路由调 rerun/task-x → pending + attempt+1 + result 清空 + batch 回 running。
 * 3. 经 runOrchestrator({resumeFrom}) 重派（成功 mock）→ task-x completed → batch 回 completed。
 * 4. O8 重放：failed→pending→running→completed 合法，无直跳 failed→completed。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import Fastify from "fastify";
import { createMockModel } from "../mock-llm.js";
import { TestContext } from "../test-context.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { MapService } from "../../services/map-service.js";
import { startBatchJob, queryBatchJob } from "./background-batch.js";
import { runOrchestrator } from "./orchestrator.js";
import { batchControlRoutes } from "../../routes/batch-control-routes.js";
import { getBatchControl } from "./batch-control.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import type { LLMConfig } from "../../services/llm/llm.js";

const TEST_DIR = path.join(process.cwd(), `data-test-v3-rerun-${process.pid}`);
const TOKEN = "test-v3-rerun-token-xyz";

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
        taskId: "task-x", type: "explore", description: "会失败一次的任务",
        acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-a" },
      } }] },
      { toolCalls: [{ toolName: "write_subtask_spec", args: {
        taskId: "task-ok", type: "explore", description: "正常任务",
        acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-b" },
      } }] },
      { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
      { text: "规划完成" },
    ],
    subsequentResponse: { toolCalls: [{ toolName: "finalize_batch", args: { summary: "ok" } }] },
  });
}

async function pollToTerminal(userId: string, batchId: string) {
  let summary = await queryBatchJob(userId, TEST_DIR, batchId);
  for (let i = 0; i < 150 && summary.status !== "completed" && summary.status !== "failed"; i++) {
    await new Promise((r) => setTimeout(r, 100));
    summary = await queryBatchJob(userId, TEST_DIR, batchId);
  }
  return summary;
}

describe("V3a 失败重试（rerun）", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("注入失败→completed带1failed→路由rerun→resume重派→completed", async () => {
    const ctx = new TestContext(TEST_DIR);
    await ctx.initUser("u1", [{ id: "math", label: "数学" }]);
    // explore 子 agent 直读节点 HTML（读不到直接 failed，不调 LLM）：必须先建 seed 节点
    const mapService = new MapService(TEST_DIR);
    for (const nodeId of ["node-a", "node-b"]) {
      await mapService.addNode("u1", "math", { id: nodeId, label: nodeId });
      await mapService.addHtmlFile("u1", nodeId, `${nodeId}.html`,
        `<!DOCTYPE html><html><head><title>T</title></head><body><div id="a"></div></body></html>`);
    }

    // 第 1 次子 agent doStream 抛错（瞬时故障），之后全成功；concurrency=1 保证 task-x 先跑先失败
    let subCalls = 0;
    const flakySubAgent = createMockModel({
      text: "探索报告",
      onBeforeStream: async () => {
        subCalls++;
        if (subCalls === 1) throw new Error("v3 瞬时故障注入");
      },
    });

    const { batchId } = await startBatchJob({
      userId: "u1",
      dataDir: TEST_DIR,
      userRequest: "v3 失败重试",
      parentSessionId: "sess-v3",
      llmConfig: mockLlmConfig(),
      concurrency: 1,
      plannerModelOverride: plannerMock(),
      subAgentModelOverride: flakySubAgent,
    });

    const terminal = await pollToTerminal("u1", batchId);
    assert.equal(terminal.status, "completed", "失败不阻塞整体，批次应 completed");
    assert.equal(terminal.failed, 1, "恰 1 个注入失败");
    assert.equal(terminal.completed, 2, "root + task-ok 完成");

    const taskService = new TaskBatchService(TEST_DIR);
    const before = await taskService.readBatch("u1", batchId);
    assert.equal(before.tasks["task-x"].status, "failed");
    assert.equal(before.tasks["task-ok"].status, "completed");

    // 等后台 run 走到 finally 注销 control 再 rerun：否则 run 尾巴（review 循环）会把
    // 刚回 pending 的任务自己重派完成，抢在本用例的 resumeFrom 之前把批次终态化
    // （smoke 并发下必现；单跑时序侥幸）。
    for (let i = 0; i < 300 && getBatchControl(batchId) !== null; i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(getBatchControl(batchId), null, "后台 run 应已注销 control");

    // 经真实路由 rerun（R1 路径：batch 翻回 running）
    const app = Fastify();
    void app.register(batchControlRoutes, { token: TOKEN, dataDir: TEST_DIR });
    await app.ready();
    try {
      const res = await app.inject({
        method: "POST",
        url: `/api/debug/batch-control/u1/${batchId}/rerun/task-x?token=${TOKEN}`,
      });
      assert.equal(res.statusCode, 200);
      const body = res.json() as { rerun?: boolean };
      assert.equal(body.rerun, true);
    } finally {
      await app.close();
    }

    const afterRerun = await taskService.readBatch("u1", batchId);
    assert.equal(afterRerun.status, "running", "R1：rerun 把 batch 翻回 running");
    assert.equal(afterRerun.tasks["task-x"].status, "pending");
    assert.equal(afterRerun.tasks["task-x"].attempt, 1, "attempt+1 留痕");
    assert.equal(afterRerun.tasks["task-x"].result, undefined, "result 清空");

    // resumeFrom 重派（成功 mock）→ task-x 完成 → batch 回 completed
    // 注意：resume 跳过 planning，但 Phase 3 review turn 仍需 model，必须给 finalize mock，
    // 否则回退 createModel 用 mock 配置打真 HTTP（重试风暴）。
    const result = await runOrchestrator({
      userId: "u1",
      dataDir: TEST_DIR,
      userRequest: "v3 重跑",
      parentSessionId: "sess-v3",
      llmConfig: mockLlmConfig(),
      plannerModelOverride: createMockModel({
        toolCalls: [{ toolName: "finalize_batch", args: { summary: "重跑收尾" } }],
      }),
      subAgentModelOverride: createMockModel({ text: "重跑报告" }),
      resumeFrom: { batchId },
    });
    assert.equal(result.status, "completed");

    const final = await taskService.readBatch("u1", batchId);
    assert.equal(final.status, "completed");
    assert.equal(final.tasks["task-x"].status, "completed");
    assert.equal(final.tasks["task-x"].attempt, 1);
    // O8：终序列 failed→pending→running→completed，无直跳 failed→completed
    assert.ok(final.tasks["task-x"].completedAt, "重跑后应有 completedAt");
  });
});
