/**
 * c2-dual-skill-flow.test.ts — C2 双 Skill 主循环（TDD 先行，全 mock）。
 *
 * 覆盖 plan/tmp/C2-执行计划.md D2：
 * - 纯 learning turn：run1 激活 → run2 载 8 学习工具（list/get 可调）→ 收尾（2 assistant + 单 done）
 * - 组合链：run1 激活 learning → run2 再激活 batch → run3 start_batch（3 assistant + 单 done + 后台 completed）
 * - batch-only 旧路径由 skill-batch-flow.test.ts 覆盖，此处不重复
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { executeAgentFlow, type AgentFlowInput } from "./agent-flow.js";
import { createMockModel } from "./mock-llm.js";
import { ChatService } from "../services/chat-service.js";
import { MapService } from "../services/map-service.js";
import { TestContext } from "./test-context.js";
import { TaskBatchService } from "../services/task-batch-service.js";
import { queryBatchJob } from "./orchestrator/background-batch.js";
import { removeDirWithRetry } from "../_test-utils.js";
import type { SSEEvent } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), `data-test-c2-${process.pid}-${Date.now()}`);

function llmConfig() {
  return {
    protocol: "openai",
    provider: "mock",
    model: "mock-model",
    api_key: "test-key",
    base_url: "http://localhost",
  };
}

async function setupUser(userId: string): Promise<void> {
  const ctx = new TestContext(TEST_DIR);
  await ctx.initUser(userId, [{ id: "math", label: "数学" }]);
  const index = await ctx.chatService.readIndex(userId);
  if (!index.active_session_id) {
    await ctx.chatService.createSession(userId);
  }
}

async function collectSSEEvents(
  generator: AsyncGenerator<SSEEvent>,
): Promise<SSEEvent[]> {
  const events: SSEEvent[] = [];
  for await (const e of generator) events.push(e);
  return events;
}

function toolStarts(events: SSEEvent[]): string[] {
  return events.filter((e) => e.type === "tool_call_start")
    .map((e) => (e as { tool_name?: unknown }).tool_name as string);
}

async function setupNode(userId: string, nodeId: string): Promise<void> {
  const mapService = new MapService(TEST_DIR);
  await mapService.addNode(userId, "math", { id: nodeId, label: nodeId });
  await mapService.addHtmlFile(userId, nodeId, `${nodeId}.html`,
    `<!DOCTYPE html><html><head><title>T</title></head><body><div id="a"></div></body></html>`);
}

function plannerMock() {
  return createMockModel({
    multiRound: [
      // S12 起 Plan 先调 B2 分类器（本文件批次全带快照，首轮恒为分类轮；返回 [] 表无追补）
      { text: "[]" },
      { toolCalls: [{ toolName: "write_subtask_spec", args: {
        taskId: "task-1", type: "explore", description: "探索",
        acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-a" },
      } }] },
      { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
      { text: "done" },
    ],
    subsequentResponse: { toolCalls: [{ toolName: "finalize_batch", args: { summary: "ok" } }] },
  });
}

describe("C2 pure learning turn", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("run1 激活 learning → run2 调 create_learning_plan 落盘 → 收尾（2 assistant + 单 done + user 单条）", async () => {
    await setupUser("u1");
    // 注：list/get 系 readOnly+silent 工具不发 tool_call_start（SSE 设计如此），
    // 此处用非 silent 的 create_learning_plan 断言 run2 载入 8 学习工具 + 真引擎落盘。
    const model = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "activate_skill", args: { skill: "learning", reason: "系统学习" } }] },
        { text: "进入系统学习规划" },
        { toolCalls: [{ toolName: "create_learning_plan", args: { goal: "学习勾股定理" } }] },
        { text: "计划已建好" },
      ],
    });
    const events = await collectSSEEvents(executeAgentFlow({
      userId: "u1", userMessage: "系统学习勾股定理", dataDir: TEST_DIR,
      llmConfig: llmConfig(), modelOverride: model as never,
      skillBatch: true,
    } satisfies AgentFlowInput));
    const names = toolStarts(events);
    assert.ok(names.includes("activate_skill"), "应含 run1 的 activate_skill");
    assert.ok(names.includes("create_learning_plan"), "run2 应载入 8 学习工具并可调");
    assert.ok(!names.includes("start_batch"), "纯 learning turn 不得见 batch 工具");
    assert.equal(events.filter((e) => e.type === "done").length, 1, "全局只能有 1 个 done");
    const history = await new ChatService(TEST_DIR).readHistory("u1");
    assert.equal(history.filter((m) => m.role === "user").length, 1, "user 消息不得重复");
    assert.equal(history.filter((m) => m.role === "assistant").length, 2, "run1+run2 各一条 assistant");
    const { LearningPlanService } = await import("../services/learning-plan-service.js");
    const { MapService: MapService2 } = await import("../services/map-service.js");
    const plans = await new LearningPlanService(new MapService2(TEST_DIR)).listPlans("u1");
    assert.equal(plans.length, 1, "run2 真引擎落盘 1 个计划");
    assert.equal(plans[0].goal, "学习勾股定理");
  });
});

describe("C2 combo chain learning→batch", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("run1 learning → run2 再激活 batch → run3 start_batch（3 assistant + 单 done + 后台 completed）", async () => {
    await setupUser("u1");
    await setupNode("u1", "node-a");
    const model = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "activate_skill", args: { skill: "learning", reason: "系统学习" } }] },
        { text: "进入系统学习规划" },
        { toolCalls: [{ toolName: "activate_skill", args: { skill: "batch", reason: "页面都要建好" } }] },
        { text: "转入批量后台执行" },
        { toolCalls: [{ toolName: "start_batch", args: { user_request: "批量探索" } }] },
        { text: "批量任务已在后台启动" },
      ],
    });
    const events = await collectSSEEvents(executeAgentFlow({
      userId: "u1", userMessage: "系统学习勾股定理，页面都建好", dataDir: TEST_DIR,
      llmConfig: llmConfig(), modelOverride: model as never,
      skillBatch: {
        plannerModelOverride: plannerMock(),
        subAgentModelOverride: createMockModel({ text: "report" }),
        // M8 测试隔离：断言会话消息条数，关后台通知（生产恒开）。
        skipTerminalFollowup: true,
        skipMilestones: true,
      },
    } satisfies AgentFlowInput));
    const names = toolStarts(events);
    assert.ok(names.includes("activate_skill"), "应含激活");
    assert.ok(names.includes("start_batch"), "应含 run3 的 start_batch");
    assert.equal(events.filter((e) => e.type === "done").length, 1, "全局只能有 1 个 done");
    const history = await new ChatService(TEST_DIR).readHistory("u1");
    assert.equal(history.filter((m) => m.role === "user").length, 1, "user 消息不得重复");
    assert.equal(history.filter((m) => m.role === "assistant").length, 3, "run1+run2+run3 各一条 assistant");

    const batches = await new TaskBatchService(TEST_DIR).listBatches("u1");
    assert.equal(batches.length, 1);
    let summary = await queryBatchJob("u1", TEST_DIR, batches[0]);
    for (let i = 0; i < 150 && summary.status !== "completed" && summary.status !== "failed"; i++) {
      await new Promise((r) => setTimeout(r, 100));
      summary = await queryBatchJob("u1", TEST_DIR, batches[0]);
    }
    assert.equal(summary.status, "completed");
  });
});
