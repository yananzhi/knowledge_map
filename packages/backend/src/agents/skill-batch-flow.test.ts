/**
 * skill-batch-flow.test.ts — B3b agent-flow 双 run 手术单测（TDD 先行，全 mock）。
 *
 * 覆盖设计文档 plan/tmp/2026-09-08-b3b-agent-flow-tworun.md 的 D1/D2/D3/D4/D5/D6。
 * D7 真机见 src/test-real/42-skill-batch-flow-real.test.ts。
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
import { readTraceLog } from "./trace.js";
import fse from "fs-extra";
import type { SSEEvent } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), `data-test-b3b-${process.pid}-${Date.now()}`);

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
  // TestContext.initUser 写地图 + 磁盘 LLM 配置（flow 从 config.json 读 api_key，不认 input）。
  const ctx = new TestContext(TEST_DIR);
  await ctx.initUser(userId, [{ id: "math", label: "数学" }]);
  // 建活跃会话，否则 assistant 消息无处持久化（SSE 照常，但 history 为空）。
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

async function setupNode(userId: string, nodeId: string): Promise<void> {
  // 经 MapService 建节点（入树），直接写文件会让 get_node 类工具报不存在（42 号真机已踩坑）。
  const mapService = new MapService(TEST_DIR);
  await mapService.addNode(userId, "math", { id: nodeId, label: nodeId });
  await mapService.addHtmlFile(userId, nodeId, `${nodeId}.html`,
    `<!DOCTYPE html><html><head><title>T</title></head><body><div id="a"></div></body></html>`);
}

function batchWiring() {
  return {
    plannerModelOverride: plannerMock(),
    subAgentModelOverride: createMockModel({ text: "report" }),
    // M8 测试隔离：turn 级用例断言会话消息条数，后台通知（终态回推/里程碑）会交叉污染；
    // 此处关闭（生产恒开）。M8 自身通道由 batch-terminal/batch-wake 用例覆盖。
    skipTerminalFollowup: true,
    skipMilestones: true,
  };
}

describe("B3b no activation (D1)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("开 skillBatch 但 LLM 不激活：单 assistant 消息 + 单 done", async () => {
    await setupUser("u1");
    const model = createMockModel({ text: "你好呀" });
    const input = {
      userId: "u1", userMessage: "你好", dataDir: TEST_DIR,
      llmConfig: llmConfig(), modelOverride: model as never,
      skillBatch: true,
    } satisfies AgentFlowInput;
    const events = await collectSSEEvents(executeAgentFlow(input));
    assert.equal(events.filter((e) => e.type === "done").length, 1);
    const chatService = new ChatService(TEST_DIR);
    const history = await chatService.readHistory("u1");
    assert.equal(history.filter((m) => m.role === "assistant").length, 1);
    assert.equal(history.filter((m) => m.role === "user").length, 1);
  });
});

describe("B3b activation delegation (D2/D3/D4)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("激活 batch：双 assistant 消息 + user 单条 + 单 done + 后台 completed", async () => {
    await setupUser("u1");
    await setupNode("u1", "node-a");
    // run1: activate_skill → 文本；run2（同一 modelOverride 续消费）: start_batch → 文本
    const model = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "activate_skill", args: { skill: "batch", reason: "批量建页" } }] },
        { text: "正在为你启动批量任务" },
        { toolCalls: [{ toolName: "start_batch", args: { user_request: "批量探索" } }] },
        { text: "批量任务已在后台完成" },
      ],
    });
    const input = {
      userId: "u1", userMessage: "批量探索节点", dataDir: TEST_DIR,
      llmConfig: llmConfig(), modelOverride: model as never,
      skillBatch: batchWiring(),
    } satisfies AgentFlowInput;
    const events = await collectSSEEvents(executeAgentFlow(input));
    assert.equal(events.filter((e) => e.type === "done").length, 1, "全局只能有 1 个 done");
    const toolStarts = events.filter((e) => e.type === "tool_call_start")
      .map((e) => (e as { tool_name?: unknown }).tool_name);
    assert.ok(toolStarts.includes("activate_skill"), "SSE 应含 activate_skill");
    assert.ok(toolStarts.includes("start_batch"), "SSE 应含 run2 的 start_batch");

    const chatService = new ChatService(TEST_DIR);
    const history = await chatService.readHistory("u1");
    assert.equal(history.filter((m) => m.role === "user").length, 1, "user 消息不得重复");
    assert.equal(history.filter((m) => m.role === "assistant").length, 2, "run1+run2 各一条 assistant");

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

describe("V1R3 run1 写保护（激活后对冲直建被拒）", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("run1 激活后 create_node 被拒（无落盘），run2 照常 start 并 completed", async () => {
    await setupUser("u1");
    await setupNode("u1", "node-a");
    // run1: activate → 对冲 create_node（应被拒）→ 收尾文本；
    // run2: 对冲 create_node（R3e 变体，同样应被拒）→ start_batch → 收尾文本
    const model = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "activate_skill", args: { skill: "batch", reason: "批量建页" } }] },
        { toolCalls: [{ toolName: "create_node", args: { node_id: "node-hedge" } }] },
        { text: "正在为你启动批量任务" },
        { toolCalls: [{ toolName: "create_node", args: { node_id: "node-hedge2" } }] },
        { toolCalls: [{ toolName: "start_batch", args: { user_request: "批量探索" } }] },
        { text: "批量任务已在后台完成" },
      ],
    });
    const input = {
      userId: "u1", userMessage: "批量探索节点", dataDir: TEST_DIR,
      llmConfig: llmConfig(), modelOverride: model as never,
      skillBatch: batchWiring(),
    } satisfies AgentFlowInput;
    const events = await collectSSEEvents(executeAgentFlow(input));
    assert.equal(events.filter((e) => e.type === "done").length, 1, "全局只能有 1 个 done");

    // 两处对冲皆无落盘
    for (const hedge of ["node-hedge", "node-hedge2"]) {
      assert.equal(
        await fse.pathExists(path.join(TEST_DIR, "u1", "nodes", hedge, "node.json")),
        false,
        `被拒的对冲建页不得落盘: ${hedge}`,
      );
    }

    // run2 照常：batch 存在且 completed
    const batches = await new TaskBatchService(TEST_DIR).listBatches("u1");
    assert.equal(batches.length, 1);
    let summary = await queryBatchJob("u1", TEST_DIR, batches[0]);
    for (let i = 0; i < 150 && summary.status !== "completed" && summary.status !== "failed"; i++) {
      await new Promise((r) => setTimeout(r, 100));
      summary = await queryBatchJob("u1", TEST_DIR, batches[0]);
    }
    assert.equal(summary.status, "completed");

    // trace 留证 skill_write_blocked
    const doneEvent = events.find((e) => e.type === "done") as { trace_id?: string } | undefined;
    assert.ok(doneEvent?.trace_id, "done 应带 trace_id");
    const trace = await readTraceLog(TEST_DIR, "u1", doneEvent.trace_id!);
    assert.ok(trace.some((e) => e.event === "skill_write_blocked"), "trace 应有 skill_write_blocked");
  });
});

describe("B3b termination (D5)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("预 abort：已激活也不委托（单 done，无后台批次）", async () => {
    await setupUser("u1");
    const controller = new AbortController();
    controller.abort();
    const model = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "activate_skill", args: { skill: "batch", reason: "x" } }] },
        { text: "t" },
      ],
    });
    const input = {
      userId: "u1", userMessage: "批量探索", dataDir: TEST_DIR,
      llmConfig: llmConfig(), modelOverride: model as never,
      skillBatch: batchWiring(), abortSignal: controller.signal,
      timeoutSeconds: 60,
    } satisfies AgentFlowInput;
    const events = await collectSSEEvents(executeAgentFlow(input));
    assert.equal(events.filter((e) => e.type === "done").length, 1);
    assert.equal((await new TaskBatchService(TEST_DIR).listBatches("u1")).length, 0);
  });
});

describe("B3b precedence (D6, Phase6)：旧 batchMode 早返已删，恒走 Skill 主循环", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("skillBatch 单独：主循环下发 activate_skill（无旧分支可抢占）", async () => {
    const mapOnly = new TestContext(TEST_DIR);
    await mapOnly.mapService.initUser("u6", [{ id: "math", label: "数学" }]);
    const model = createMockModel({ text: "普通的 skill 路回复" });
    const input = {
      userId: "u6", userMessage: "批量探索", dataDir: TEST_DIR,
      llmConfig: llmConfig(), modelOverride: model as never,
      skillBatch: batchWiring(),
    } satisfies AgentFlowInput;
    const events = await collectSSEEvents(executeAgentFlow(input));
    assert.ok(events.some((e) => e.type === "done"), "主循环应有 done 事件");
  });
});
