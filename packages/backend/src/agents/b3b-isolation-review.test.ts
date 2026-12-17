/**
 * b3b-isolation-review.test.ts — B3b 隔离评审怀疑点 TDD 确认。
 * 规则：只新增本文件，不改现有测试断言。每条用例断言“正确行为”，
 * 当前代码下 FAIL = 真实 bug（随后修源码），PASS = 怀疑不成立（保留为回归）。
 * 覆盖：(1)边界 (2)错误路径 (3)类型安全 (4)状态转移 (5)并发时序 (6)不一致。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { executeAgentFlow, type AgentFlowInput } from "./agent-flow.js";
import { createMockModel } from "./mock-llm.js";
import { ChatService } from "../services/chat-service.js";
import { TestContext } from "./test-context.js";
import { TaskBatchService } from "../services/task-batch-service.js";
import { removeDirWithRetry } from "../_test-utils.js";
import type { SSEEvent } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), `data-test-b3b-review-${process.pid}-${Date.now()}`);

function llmConfig(): Record<string, unknown> {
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

async function collect(generator: AsyncGenerator<SSEEvent>): Promise<SSEEvent[]> {
  const out: SSEEvent[] = [];
  for await (const e of generator) out.push(e);
  return out;
}

function toolStarts(events: SSEEvent[]): string[] {
  return events
    .filter((e) => e.type === "tool_call_start")
    .map((e) => (e as { tool_name?: unknown }).tool_name as string);
}

function dummyWiring(): Record<string, unknown> {
  return {
    plannerModelOverride: createMockModel({ text: "plan" }),
    subAgentModelOverride: createMockModel({ text: "report" }),
  };
}

const activateBatch = { toolCalls: [{ toolName: "activate_skill", args: { skill: "batch", reason: "批量建页" } }] };

describe("B3b isolation review", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("(1)边界 S1: 非法 skillBatchActive='evil' 不得跳过用户持久化", async () => {
    await setupUser("r1");
    const events = await collect(executeAgentFlow({
      userId: "r1", userMessage: "hi", dataDir: TEST_DIR,
      llmConfig: llmConfig(), modelOverride: createMockModel({ text: "hi" }) as never,
      skillBatchActive: "evil" as unknown as "batch",
    } satisfies AgentFlowInput));
    assert.equal(events.filter((e) => e.type === "done").length, 1);
    const history = await new ChatService(TEST_DIR).readHistory("r1");
    assert.equal(history.filter((m) => m.role === "user").length, 1);
  });

  it("(3)类型安全 S3: 外部直传 skillBatchActive='batch'(无 skillBatch)不得跳过用户持久化", async () => {
    await setupUser("r3");
    const events = await collect(executeAgentFlow({
      userId: "r3", userMessage: "hi", dataDir: TEST_DIR,
      llmConfig: llmConfig(), modelOverride: createMockModel({ text: "hi" }) as never,
      skillBatchActive: "batch",
    } satisfies AgentFlowInput));
    assert.equal(events.filter((e) => e.type === "done").length, 1);
    const history = await new ChatService(TEST_DIR).readHistory("r3");
    assert.equal(history.filter((m) => m.role === "user").length, 1);
  });

  it("(2)错误路径 S2: run2 start_batch 参数校验失败优雅降级（单 done、无批次、不抛）", async () => {
    await setupUser("r2");
    const model = createMockModel({
      multiRound: [activateBatch, { text: "r1" }, { toolCalls: [{ toolName: "start_batch", args: {} }] }, { text: "r2" }],
    });
    const events = await collect(executeAgentFlow({
      userId: "r2", userMessage: "批量", dataDir: TEST_DIR,
      llmConfig: llmConfig(), modelOverride: model as never,
      skillBatch: dummyWiring() as never,
    } satisfies AgentFlowInput));
    assert.equal(events.filter((e) => e.type === "done").length, 1);
    assert.equal((await new TaskBatchService(TEST_DIR).listBatches("r2")).length, 0);
  });

  it("(4a)状态 S4a: run2 再调 activate_skill 不递归不挂起（单 done）", async () => {
    await setupUser("r4a");
    const model = createMockModel({
      multiRound: [activateBatch, { text: "r1" }, activateBatch, { text: "r2" }],
    });
    const events = await collect(executeAgentFlow({
      userId: "r4a", userMessage: "批量", dataDir: TEST_DIR,
      llmConfig: llmConfig(), modelOverride: model as never, skillBatch: true,
    } satisfies AgentFlowInput));
    assert.equal(events.filter((e) => e.type === "done").length, 1);
    assert.equal((await new TaskBatchService(TEST_DIR).listBatches("r4a")).length, 0);
  });

  it("(4b)状态 S4b: 首步后 abort 跳过委托（单 done、无批次）", async () => {
    await setupUser("r4b");
    const controller = new AbortController();
    const model = createMockModel({ multiRound: [activateBatch, { text: "r1" }] });
    const events = await collect(executeAgentFlow({
      userId: "r4b", userMessage: "批量", dataDir: TEST_DIR,
      llmConfig: llmConfig(), modelOverride: model as never, skillBatch: true,
      abortSignal: controller.signal, timeoutSeconds: 60,
      onStepResult: () => { controller.abort(); },
    } satisfies AgentFlowInput));
    assert.equal(events.filter((e) => e.type === "done").length, 1);
    assert.equal((await new TaskBatchService(TEST_DIR).listBatches("r4b")).length, 0);
  });

  it("(4c+6a)状态/一致 S4c: 委托后 run1 跳过 title/guidance/done（单 done 单 guidance、run1 无 start_batch）", async () => {
    await setupUser("r4c");
    const model = createMockModel({ multiRound: [activateBatch, { text: "r1" }, { text: "r2" }] });
    const events = await collect(executeAgentFlow({
      userId: "r4c", userMessage: "批量", dataDir: TEST_DIR,
      llmConfig: llmConfig(), modelOverride: model as never, skillBatch: true,
    } satisfies AgentFlowInput));
    assert.equal(events.filter((e) => e.type === "done").length, 1);
    assert.equal(events.filter((e) => e.type === "chat_guidance").length, 1);
    const starts = toolStarts(events);
    assert.ok(starts.includes("activate_skill"));
    assert.ok(!starts.includes("start_batch"));
    const history = await new ChatService(TEST_DIR).readHistory("r4c");
    assert.equal(history.filter((m) => m.role === "user").length, 1);
    assert.equal(history.filter((m) => m.role === "assistant").length, 2);
  });

  it("(4d)状态 S4d: 非 batch skill 激活不误触发委托（单 assistant、无批次）", async () => {
    await setupUser("r4d");
    const model = createMockModel({
      multiRound: [{ toolCalls: [{ toolName: "activate_skill", args: { skill: "other", reason: "试试" } }] }, { text: "r1" }],
    });
    const events = await collect(executeAgentFlow({
      userId: "r4d", userMessage: "hi", dataDir: TEST_DIR,
      llmConfig: llmConfig(), modelOverride: model as never, skillBatch: true,
    } satisfies AgentFlowInput));
    assert.equal(events.filter((e) => e.type === "done").length, 1);
    const history = await new ChatService(TEST_DIR).readHistory("r4d");
    assert.equal(history.filter((m) => m.role === "assistant").length, 1);
    assert.equal((await new TaskBatchService(TEST_DIR).listBatches("r4d")).length, 0);
  });

  it("(4e)状态 S4e: skillBatch=true 布尔值无激活时单 turn（布尔退化生产路径不崩）", async () => {
    await setupUser("r4e");
    const events = await collect(executeAgentFlow({
      userId: "r4e", userMessage: "hi", dataDir: TEST_DIR,
      llmConfig: llmConfig(), modelOverride: createMockModel({ text: "hello" }) as never,
      skillBatch: true,
    } satisfies AgentFlowInput));
    assert.equal(events.filter((e) => e.type === "done").length, 1);
    const history = await new ChatService(TEST_DIR).readHistory("r4e");
    assert.equal(history.filter((m) => m.role === "user").length, 1);
    assert.equal(history.filter((m) => m.role === "assistant").length, 1);
  });

  it("(5a)竞态 S5a: 重复激活同一 skill 幂等（仍单次委托、单 done）", async () => {
    await setupUser("r5a");
    const model = createMockModel({ multiRound: [activateBatch, activateBatch, { text: "r1" }, { text: "r2" }] });
    const events = await collect(executeAgentFlow({
      userId: "r5a", userMessage: "批量", dataDir: TEST_DIR,
      llmConfig: llmConfig(), modelOverride: model as never, skillBatch: true,
    } satisfies AgentFlowInput));
    assert.equal(events.filter((e) => e.type === "done").length, 1);
    const history = await new ChatService(TEST_DIR).readHistory("r5a");
    assert.equal(history.filter((m) => m.role === "assistant").length, 2);
  });

  it("(5b)竞态 S5b: 同 session 连续两 turn 激活态隔离（第二 turn 不委托）", async () => {
    await setupUser("r5b");
    const m1 = createMockModel({ multiRound: [activateBatch, { text: "r1" }, { text: "r2" }] });
    const e1 = await collect(executeAgentFlow({
      userId: "r5b", userMessage: "批量", dataDir: TEST_DIR,
      llmConfig: llmConfig(), modelOverride: m1 as never, skillBatch: true,
    } satisfies AgentFlowInput));
    assert.equal(e1.filter((e) => e.type === "done").length, 1);
    const m2 = createMockModel({ text: "second" });
    const e2 = await collect(executeAgentFlow({
      userId: "r5b", userMessage: "闲聊", dataDir: TEST_DIR,
      llmConfig: llmConfig(), modelOverride: m2 as never, skillBatch: true,
    } satisfies AgentFlowInput));
    assert.equal(e2.filter((e) => e.type === "done").length, 1);
    const history = await new ChatService(TEST_DIR).readHistory("r5b");
    assert.equal(history.filter((m) => m.role === "user").length, 2);
    assert.equal(history.filter((m) => m.role === "assistant").length, 3);
  });

  it("(4f)状态 S4f: 委托冻结会话（run 中切 active 会话，run2 仍落原会话）", async () => {
    await setupUser("r11");
    const svc = new ChatService(TEST_DIR);
    const sessA = await svc.createSession("r11");
    const sessB = await svc.createSession("r11");
    await svc.setActiveSession("r11", sessA.id);
    const origAppend = ChatService.prototype.appendOrUpdateMessage;
    let switched = false;
    ChatService.prototype.appendOrUpdateMessage = async function (
      this: ChatService,
      userId: string,
      sessionId: string,
      message: Parameters<typeof origAppend>[2],
    ) {
      const result = await origAppend.call(this, userId, sessionId, message);
      if (!switched && userId === "r11" && message.role === "assistant") {
        switched = true;
        await this.setActiveSession(userId, sessB.id);
      }
      return result;
    };
    try {
      const model = createMockModel({ multiRound: [activateBatch, { text: "r1" }, { text: "r2" }] });
      const events = await collect(executeAgentFlow({
        userId: "r11", userMessage: "批量", dataDir: TEST_DIR,
        llmConfig: llmConfig(), modelOverride: model as never, skillBatch: true,
      } satisfies AgentFlowInput));
      assert.equal(events.filter((e) => e.type === "done").length, 1);
    } finally {
      ChatService.prototype.appendOrUpdateMessage = origAppend;
    }
    const afterA = await svc.readSession("r11", sessA.id);
    const afterB = await svc.readSession("r11", sessB.id);
    assert.equal((afterA?.messages ?? []).filter((m) => m.role === "user").length, 1);
    assert.equal((afterA?.messages ?? []).filter((m) => m.role === "assistant").length, 2);
    assert.equal((afterB?.messages ?? []).filter((m) => m.role === "assistant").length, 0);
  });

  it("(6b)一致 S6b: reviewAnimationMode='off' 与委托正交（委托仍成功）", async () => {
    await setupUser("r6b");
    const model = createMockModel({ multiRound: [activateBatch, { text: "r1" }, { text: "r2" }] });
    const events = await collect(executeAgentFlow({
      userId: "r6b", userMessage: "批量", dataDir: TEST_DIR,
      llmConfig: llmConfig(), modelOverride: model as never, skillBatch: true,
      reviewAnimationMode: "off",
    } satisfies AgentFlowInput));
    assert.equal(events.filter((e) => e.type === "done").length, 1);
    const history = await new ChatService(TEST_DIR).readHistory("r6b");
    assert.equal(history.filter((m) => m.role === "assistant").length, 2);
  });
});
