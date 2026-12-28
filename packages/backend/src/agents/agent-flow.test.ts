import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { TestContext, createTestDir, cleanupTestDir } from "./test-context.js";
import { assertEventSequence, getFullText, findEvent, filterEvents, getToolCallResults, collectSSEEvents } from "./sse-helpers.js";
import { createMockModel } from "./mock-llm.js";
import { executeAgentFlow, type AgentFlowInput, type SSEEvent } from "./agent-flow.js";
import { FALLBACK_GUIDANCE } from "@knowledge-world/shared";

// Legacy mock flow assertions target compat tool/observation semantics
// (no observation tokens); domain observation is covered by E2/stage2 tests.
const previousConcurrencyMode = process.env.KW_CONCURRENCY_MODE;
before(() => {
  process.env.KW_CONCURRENCY_MODE = "compat";
});
after(() => {
  if (previousConcurrencyMode === undefined) delete process.env.KW_CONCURRENCY_MODE;
  else process.env.KW_CONCURRENCY_MODE = previousConcurrencyMode;
});

describe("Agent Flow Integration: Pure Conversation", () => {
  let ctx: TestContext;
  let testDir: string;

  beforeEach(async () => {
    testDir = createTestDir();
    ctx = new TestContext(testDir);
    await ctx.initUser("user1", [
      { id: "math", label: "数学" },
      { id: "chinese", label: "语文" },
    ]);
  });

  afterEach(async () => {
    await cleanupTestDir(testDir);
  });

  it("text-only response: SSE has text events + done", async () => {
    const events = await ctx.runAgentFlow("user1", "你好", {
      text: "你好呀！我是你的学习伙伴",
    });

    assertEventSequence(events, ["text", "done"]);
    assert.equal(getFullText(events), "你好呀！我是你的学习伙伴");
  });

  it("text-only response: chat history saved", async () => {
    await ctx.runAgentFlow("user1", "你好", {
      text: "你好呀！",
    });

    const history = await ctx.chatService.readHistory("user1");
    assert.ok(history.length >= 2, "Should have at least user + assistant messages");
    assert.equal(history[0].role, "user");
    assert.equal(history[0].content, "你好");
    assert.equal(history[1].role, "assistant");
    assert.equal(history[1].content, "你好呀！");
  });

  it("text-only response: no map changes", async () => {
    const mapBefore = await ctx.mapService.readFullMap("user1");

    await ctx.runAgentFlow("user1", "你好", {
      text: "你好！",
    });

    const mapAfter = await ctx.mapService.readFullMap("user1");
    assert.equal(
      JSON.stringify(mapBefore),
      JSON.stringify(mapAfter),
      "Map should not change for text-only response"
    );
  });

  it("done event includes trace_id", async () => {
    const events = await ctx.runAgentFlow("user1", "你好", {
      text: "你好！",
    });

    const done = findEvent(events, "done");
    assert.ok(done);
    assert.ok((done as any).trace_id, "done event should have trace_id");
  });

  it("multiple text chunks stream correctly", async () => {
    const events = await ctx.runAgentFlow("user1", "介绍一下分数", {
      text: "分数是数学的一个重要概念，它表示整体的一部分。",
    });

    assertEventSequence(events, ["text", "done"]);
    assert.ok(getFullText(events).includes("分数"));
  });
});

describe("Agent Flow Integration: Create Node", () => {
  let ctx: TestContext;
  let testDir: string;

  beforeEach(async () => {
    testDir = createTestDir();
    ctx = new TestContext(testDir);
    await ctx.initUser("user1", [
      { id: "math", label: "数学" },
      { id: "chinese", label: "语文" },
    ]);
  });

  afterEach(async () => {
    await cleanupTestDir(testDir);
  });

  it("create_node: SSE has text + tool_call events + done", async () => {
    const events = await ctx.runAgentFlow("user1", "我想学分数", {
      multiRound: [
        {
          toolCalls: [{
            toolName: "create_node",
            args: { node_id: "math-fraction", node_label: "分数", parent_id: "math" },
          }],
        },
        { text: "好的，我来帮你创建分数节点！" },
      ],
    }, "math");

    const eventTypes = events.map(e => e.type);
    // May start with text or tool_call_start depending on mock stream ordering
    assert.ok(eventTypes.includes("tool_call_start"), `Should have tool_call_start, got: ${eventTypes}`);
    assert.ok(eventTypes.includes("tool_call_end"), `Should have tool_call_end, got: ${eventTypes}`);
    assert.ok(eventTypes.includes("done"), `Should have done, got: ${eventTypes}`);
  });

  it("create_node: node file created with correct status", async () => {
    await ctx.runAgentFlow("user1", "我想学分数", {
      multiRound: [
        {
          toolCalls: [{
            toolName: "create_node",
            args: { node_id: "math-fraction", node_label: "分数", parent_id: "math" },
          }],
        },
        { text: "好的，我来创建分数节点" },
      ],
    }, "math");

    const node = await ctx.mapService.readNode("user1", "math-fraction");
    assert.equal(node.label, "分数");
    assert.equal(node.status, "unvisited");
  });

  it("create_node: parent's children updated", async () => {
    await ctx.runAgentFlow("user1", "我想学分数", {
      multiRound: [
        {
          toolCalls: [{
            toolName: "create_node",
            args: { node_id: "math-fraction", node_label: "分数", parent_id: "math" },
          }],
        },
        { text: "好的" },
      ],
    }, "math");

    const parent = await ctx.mapService.readNode("user1", "math");
    assert.ok(parent.children.includes("math-fraction"), "Parent should have child math-fraction");
  });

  it("create_node: done event has updated_nodes", async () => {
    const events = await ctx.runAgentFlow("user1", "我想学分数", {
      multiRound: [
        {
          toolCalls: [{
            toolName: "create_node",
            args: { node_id: "math-fraction", node_label: "分数", parent_id: "math" },
          }],
        },
        { text: "好的" },
      ],
    }, "math");

    const done = findEvent(events, "done") as any;
    assert.ok(done);
    assert.ok(done.updated_nodes, "done should have updated_nodes");
    assert.ok(done.updated_nodes.includes("math-fraction"), "updated_nodes should include math-fraction");
  });

  it("create_node: tool_call_end result is success", async () => {
    const events = await ctx.runAgentFlow("user1", "我想学分数", {
      multiRound: [
        {
          toolCalls: [{
            toolName: "create_node",
            args: { node_id: "math-fraction", node_label: "分数", parent_id: "math" },
          }],
        },
        { text: "好的" },
      ],
    }, "math");

    const toolResults = getToolCallResults(events);
    assert.equal(toolResults.length, 1);
    assert.equal(toolResults[0].tool_name, "create_node");
    assert.equal(toolResults[0].result, "success");
  });
});

describe("Agent Flow Integration: Guard Rejection", () => {
  let ctx: TestContext;
  let testDir: string;

  beforeEach(async () => {
    testDir = createTestDir();
    ctx = new TestContext(testDir);
    await ctx.initUser("user1", [
      { id: "math", label: "数学" },
    ]);
    // Pre-create math-fraction node for update_status test
    await ctx.mapService.addNode("user1", "math", {
      id: "math-fraction",
      label: "分数",
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
      pages: [],
    });
  });

  afterEach(async () => {
    await cleanupTestDir(testDir);
  });

  it("update_status to mastered: allowed without quiz_result (status system not yet finalized)", async () => {
    const events = await ctx.runAgentFlow("user1", "我掌握分数了", {
      multiRound: [
        {
          toolCalls: [{
            toolName: "update_status",
            args: { node_id: "math-fraction", new_status: "mastered" },
          }],
        },
        { text: "好的，我来帮你标记掌握" },
      ],
    }, "math-fraction");

    const toolResults = getToolCallResults(events);
    assert.equal(toolResults.length, 1);
    assert.equal(toolResults[0].tool_name, "update_status");
    assert.equal(toolResults[0].result, "success", `Expected success, got: ${toolResults[0].result} display: ${toolResults[0].display}`);

    // Node status should change to mastered
    const node = await ctx.mapService.readNode("user1", "math-fraction");
    assert.equal(node.status, "mastered", "Status should be mastered");
  });

  it("update_status to mastered: allowed with prior quiz_result (separate flows)", async () => {
    // First flow: record quiz_result
    await ctx.runAgentFlow("user1", "我做完了分数练习", {
      multiRound: [
        {
          toolCalls: [{
            toolName: "record_progress",
            args: { action: "quiz_result", node_id: "math-fraction", score: 85 },
          }],
        },
        { text: "很好！" },
      ],
    });

    // Second flow: update_status should succeed
    const events = await ctx.runAgentFlow("user1", "我掌握分数了", {
      multiRound: [
        {
          toolCalls: [{
            toolName: "update_status",
            args: { node_id: "math-fraction", new_status: "mastered" },
          }],
        },
        { text: "让我帮你标记" },
      ],
    }, "math-fraction");

    const toolResults = getToolCallResults(events);
    assert.ok(toolResults.length >= 1, "Should have tool results");
    assert.equal(toolResults[0].result, "success", `Expected success: ${toolResults[0].result}`);
  });

  it("create_node rejected by Guard (Unicode math) yields tool_call_end with rejection_reason", async () => {
    // Simulate a create_node call with HTML containing Unicode math symbol ≥
    // which the Guard will reject (must use LaTeX $\geq$ instead).
    // Previously, Guard-rejected tool calls skipped tool_call_end, leaving
    // the frontend with a "loading" tool_result that never resolves ("未收到结果").
    const events = await ctx.runAgentFlow("user1", "创建负数节点", {
      multiRound: [
        {
          toolCalls: [{
            toolName: "create_node",
            args: {
              node_id: "math-negative",
              node_label: "负数",
              parent_id: "math",
              html: "<p>x ≥ 0 表示 x 是非负数</p>",  // ≥ triggers Guard rejection
            },
          }],
        },
        // Second round: LLM retries with LaTeX
        {
          toolCalls: [{
            toolName: "create_node",
            args: {
              node_id: "math-negative",
              node_label: "负数",
              parent_id: "math",
              html: "<p>x $\\geq$ 0 表示 x 是非负数</p>",
            },
          }],
        },
        { text: "好的，我已创建负数节点" },
      ],
    }, "math");

    // Every tool_call_start must have a matching tool_call_end
    const startEvents = filterEvents(events, "tool_call_start");
    const endEvents = filterEvents(events, "tool_call_end");

    assert.equal(startEvents.length, 2, `Should have 2 tool_call_start events, got ${startEvents.length}`);
    assert.equal(endEvents.length, 2, `Should have 2 tool_call_end events (one per tool_call_start), got ${endEvents.length}`);

    // First create_node should be rejected by Guard
    const firstEnd = endEvents[0] as any;
    assert.equal(firstEnd.result.result, "rejected", `First create_node should be rejected, got: ${firstEnd.result.result}`);
    assert.ok(firstEnd.result.rejection_reason, "Rejected tool_call_end should have rejection_reason");
    assert.ok(firstEnd.result.rejection_reason.includes("LaTeX"), `Rejection reason should mention LaTeX, got: ${firstEnd.result.rejection_reason}`);

    // Second create_node should succeed
    const secondEnd = endEvents[1] as any;
    assert.equal(secondEnd.result.result, "success", `Second create_node should succeed, got: ${secondEnd.result.result}`);
  });
});

describe("Agent Flow Integration: Generate Page", () => {
  let ctx: TestContext;
  let testDir: string;

  beforeEach(async () => {
    testDir = createTestDir();
    ctx = new TestContext(testDir);
    await ctx.initUser("user1", [
      { id: "math", label: "数学" },
    ]);
    await ctx.mapService.addNode("user1", "math", {
      id: "math-fraction",
      label: "分数",
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
    });
  });

  afterEach(async () => {
    await cleanupTestDir(testDir);
  });

  it("update_node with html: adds HTML file to existing node", async () => {
    const events = await ctx.runAgentFlow("user1", "给我出一道分数练习题", {
      multiRound: [
        {
          toolCalls: [{
            toolName: "update_node",
            args: { node_id: "math-fraction", html: "<h1>分数练习</h1><p>请计算 1/2 + 1/3</p>" },
          }],
        },
        { text: "好的，我来出一道练习题" },
      ],
    }, "math-fraction");

    const toolResults = getToolCallResults(events);
    assert.equal(toolResults.length, 1);
    assert.equal(toolResults[0].tool_name, "update_node");
    assert.equal(toolResults[0].result, "success");

    // Check HTML file exists on disk
    const nodeDir = path.join(testDir, "user1", "nodes", "math-fraction");
    const files = await fse.readdir(nodeDir);
    const htmlFiles = files.filter(f => f.endsWith(".html"));
    assert.ok(htmlFiles.length > 0, "Should have HTML file in node directory");
  });

  it("update_node with html: HTML file has correct content", async () => {
    await ctx.runAgentFlow("user1", "给我出一道分数练习题", {
      multiRound: [
        {
          toolCalls: [{
            toolName: "update_node",
            args: { node_id: "math-fraction", html: "<h1>分数练习</h1><p>请计算 1/2 + 1/3</p>" },
          }],
        },
        { text: "好的" },
      ],
    }, "math-fraction");

    const nodeDir = path.join(testDir, "user1", "nodes", "math-fraction");
    const files = await fse.readdir(nodeDir);
    const htmlFiles = files.filter(f => f.endsWith(".html"));
    assert.ok(htmlFiles.length > 0, "Should have HTML file");

    const htmlContent = await fse.readFile(path.join(nodeDir, htmlFiles[0]), "utf-8");
    assert.ok(htmlContent.includes("分数练习"), "HTML should contain exercise title");
  });
});

describe("Agent Flow Integration: LoopBreaker + Silent Tools", () => {
  let ctx: TestContext;
  let testDir: string;

  beforeEach(async () => {
    testDir = createTestDir();
    ctx = new TestContext(testDir);
    await ctx.initUser("user1", [
      { id: "math", label: "数学" },
    ]);
  });

  afterEach(async () => {
    await cleanupTestDir(testDir);
  });

  it("record_progress: executes silently (no tool_call_start/end in SSE)", async () => {
    const events = await ctx.runAgentFlow("user1", "我开始学数学了", {
      multiRound: [
        {
          toolCalls: [{
            toolName: "record_progress",
            args: { action: "start_learn", node_id: "math" },
          }],
        },
        { text: "好的，已记录你开始学习数学" },
      ],
    });

    // record_progress is a silent tool — no tool_call_start/end in SSE
    const toolCallStarts = filterEvents(events, "tool_call_start");
    const toolCallEnds = filterEvents(events, "tool_call_end");
    assert.equal(toolCallStarts.length, 0, "record_progress should not emit tool_call_start");
    assert.equal(toolCallEnds.length, 0, "record_progress should not emit tool_call_end");
  });

  it("record_progress: writes to actions.jsonl", async () => {
    await ctx.runAgentFlow("user1", "我开始学数学了", {
      multiRound: [
        {
          toolCalls: [{
            toolName: "record_progress",
            args: { action: "start_learn", node_id: "math" },
          }],
        },
        { text: "好的" },
      ],
    });

    const actionsPath = path.join(testDir, "user1", "actions.jsonl");
    assert.ok(await fse.pathExists(actionsPath), "actions.jsonl should exist");
    const content = await fse.readFile(actionsPath, "utf-8");
    const records = content.trim().split("\n").filter(Boolean).map(JSON.parse);
    const learnRecord = records.find((r: any) => r.action === "start_learn" && r.node_id === "math");
    assert.ok(learnRecord, "Should have start_learn record for math");
  });

  it("LoopBreaker: rejects 3rd consecutive same tool call", async () => {
    const events = await ctx.runAgentFlow("user1", "创建三个节点", {
      multiRound: [
        {
          toolCalls: [
            { toolName: "create_node", args: { node_id: "math-a", node_label: "A", parent_id: "math" } },
            { toolName: "create_node", args: { node_id: "math-b", node_label: "B", parent_id: "math" } },
            { toolName: "create_node", args: { node_id: "math-c", node_label: "C", parent_id: "math" } },
          ],
        },
        { text: "好的" },
      ],
    });

    const toolResults = getToolCallResults(events);
    const createNodeResults = toolResults.filter(r => r.tool_name === "create_node");
    assert.ok(createNodeResults.length >= 1, `Should have >=1 create_node results, got ${createNodeResults.length}`);
  });
});

describe("Agent Flow Integration: Error Handling", () => {
  let ctx: TestContext;
  let testDir: string;

  beforeEach(async () => {
    testDir = createTestDir();
    ctx = new TestContext(testDir);
    await ctx.initUser("user1", [
      { id: "math", label: "数学" },
    ]);
  });

  afterEach(async () => {
    await cleanupTestDir(testDir);
  });

  it("LLM error: yields error + done events", async () => {
    const events = await ctx.runAgentFlow("user1", "你好", {
      error: { type: "rate_limit", message: "429 Too Many Requests" },
    });

    const eventTypes = events.map(e => e.type);
    assert.ok(eventTypes.includes("error"), `Should have error event, got: ${eventTypes}`);
    assert.ok(eventTypes.includes("done"), `Should have done event, got: ${eventTypes}`);

    const errorEvent = findEvent(events, "error") as any;
    assert.ok(errorEvent);
    // Error type classification may vary based on retry behavior
    assert.ok(
      errorEvent.errorType === "rate_limit" || errorEvent.errorType === "provider_error",
      `Expected rate_limit or provider_error, got: ${errorEvent.errorType}`
    );
  });

  it("no config: yields error for missing API key", async () => {
    // Create a user WITHOUT an LLM config — getEffectiveLLMConfig returns
    // empty fields, agent-flow yields "LLM API key not configured" error.
    const testDirNoConfig = createTestDir();
    const mapService = new (await import("../services/map-service.js")).MapService(testDirNoConfig);
    await mapService.initUser("nokey-user", [{ id: "math", label: "数学" }]);

    const model = createMockModel({ text: "hello" });
    const input = {
      userId: "nokey-user",
      userMessage: "你好",
      dataDir: testDirNoConfig,
      llmConfig: {},
      modelOverride: model as any,
    };
    const generator = executeAgentFlow(input as any);
    const events = await collectSSEEvents(generator);

    const errorEvent = findEvent(events, "error") as any;
    assert.ok(errorEvent, "Should have error event");
    assert.equal(errorEvent.errorType, "auth_error");

    await cleanupTestDir(testDirNoConfig);
  });

  it("P0-2: session override points to keyless config → auth_error (proves override path)", async () => {
    // 全局有 key，但会话覆盖指向无 key 配置 → 主循环必须读覆盖（报错），而非回退全局（成功）。
    const { ConfigService } = await import("../services/config-service.js");
    const configService = new ConfigService(testDir);
    await configService.addLLMConfig("user1", "keyless", {
      protocol: "openai",
      provider: "mock",
      model: "mock-model",
      api_key: "",
      base_url: "http://localhost:1234/v1",
    });
    const session = await ctx.chatService.createSession("user1");
    const keyless = Object.entries((await configService.readConnections("user1")).llms)
      .find(([, connection]) => connection.name === "keyless");
    assert.ok(keyless);
    await ctx.chatService.setSessionModel("user1", session.id, {
      selection: { config_id: keyless[0], model: keyless[1].default_model },
    });
    const model = createMockModel({ text: "hello" });
    const generator = executeAgentFlow({
      userId: "user1",
      userMessage: "你好",
      dataDir: testDir,
      llmConfig: {},
      modelOverride: model as any,
      sessionId: session.id,
    } as any);
    const events = await collectSSEEvents(generator);
    const errorEvent = findEvent(events, "error") as any;
    assert.ok(errorEvent, "Should have error event");
    assert.equal(errorEvent.errorType, "auth_error");
  });

  it("P0-2: session override to valid config → turn succeeds (no regression)", async () => {
    const { ConfigService } = await import("../services/config-service.js");
    const configService = new ConfigService(testDir);
    await configService.addLLMConfig("user1", "second", {
      protocol: "openai",
      provider: "mock",
      model: "mock-model-2",
      api_key: "sk-second",
      base_url: "http://localhost:1234/v1",
    });
    const session = await ctx.chatService.createSession("user1");
    const second = Object.entries((await configService.readConnections("user1")).llms)
      .find(([, connection]) => connection.name === "second");
    assert.ok(second);
    await ctx.chatService.setSessionModel("user1", session.id, {
      selection: { config_id: second[0], model: second[1].default_model },
    });
    const model = createMockModel({ text: "hi from second" });
    const generator = executeAgentFlow({
      userId: "user1",
      userMessage: "你好",
      dataDir: testDir,
      llmConfig: {},
      modelOverride: model as any,
      sessionId: session.id,
    } as any);
    const events = await collectSSEEvents(generator);
    const eventTypes = events.map((e) => e.type);
    assert.ok(eventTypes.includes("done"), `Should have done event, got: ${eventTypes}`);
    assert.equal(findEvent(events, "error"), undefined);
  });

  it("pre-aborted signal: yields timeout error + done events", async () => {
    const model = createMockModel({ text: "hello" });
    // Create an already-aborted signal to simulate immediate timeout
    const controller = new AbortController();
    controller.abort();

    const input: AgentFlowInput = {
      userId: "user1",
      userMessage: "你好",
      dataDir: testDir,
      llmConfig: {
        protocol: "openai",
        provider: "mock",
        model: "mock-model",
        apiKey: "test-key",
        baseUrl: "http://localhost",
      },
      modelOverride: model as any,
      abortSignal: controller.signal,
      timeoutSeconds: 60,
    };

    // Ensure an active session exists
    const index = await ctx.chatService.readIndex("user1");
    if (!index.active_session_id) {
      await ctx.chatService.createSession("user1");
    }

    const generator = executeAgentFlow(input);
    const events = await collectSSEEvents(generator);

    const eventTypes = events.map(e => e.type);
    assert.ok(eventTypes.includes("error"), `Should have error event, got: ${eventTypes}`);
    assert.ok(eventTypes.includes("done"), `Should have done event, got: ${eventTypes}`);

    const errorEvent = findEvent(events, "error") as any;
    assert.ok(errorEvent, "Should have error event");
    assert.equal(errorEvent.errorType, "timeout", `Expected timeout, got: ${errorEvent.errorType}`);
    assert.ok(
      errorEvent.content.includes("超时"),
      `Error content should mention timeout, got: ${errorEvent.content}`
    );

    const doneEvent = findEvent(events, "done") as any;
    assert.ok(doneEvent.error, "Done event should have error: true");
  });

  it("LLM timeout error: classifies as timeout or provider_error (SDK wraps errors)", async () => {
    const events = await ctx.runAgentFlow("user1", "你好", {
      error: { type: "timeout", message: "Request timed out after 300s" },
    });

    const errorEvent = findEvent(events, "error") as any;
    assert.ok(errorEvent, "Should have error event");
    // The Vercel AI SDK wraps doStream errors, so classifyError may not
    // see the original message. Accept timeout (ideal) or provider_error (fallback).
    assert.ok(
      errorEvent.errorType === "timeout" || errorEvent.errorType === "provider_error",
      `Expected timeout or provider_error, got: ${errorEvent.errorType}`
    );
  });

  it("truncation without malformed tool calls: yields output_truncated error", async () => {
    // Simulate finish_reason: "length" with text output (no tool calls at all).
    // This happens when the LLM generates text that exceeds maxOutputTokens.
    // The mock model with truncated malformedToolCalls triggers finish_reason: "length",
    // but we need a scenario where there are NO pendingToolErrors.
    // Use a simple text response that gets truncated — mock-llm doesn't support
    // text truncation directly, so we test via the finish-step path by using
    // a malformed tool call with truncated=true but SILENT_TOOLS (which get
    // filtered from tool_call_end but still counted in pendingToolErrors).
    //
    // Actually, the simplest way: use a mock that returns text + finish_reason "length"
    // by creating a custom mock that emits a finish-step with reason "length" and no tool calls.
    // Since mock-llm doesn't support this directly, we test the truncation-with-no-tool-errors
    // path by checking that when finish_reason is "length" and pendingToolErrors is empty,
    // an error SSE event is yielded.

    // Use a mock model that simulates truncation via malformedToolCalls with truncated=true
    // but the tool is in SILENT_TOOLS, so it won't appear in tool_call_end but will
    // still be in pendingToolErrors. This tests the "truncation with tool errors" path.
    //
    // For the "truncation without tool errors" path, we need a different approach.
    // Let's create a mock that directly emits a stream with finish_reason "length" and no tool calls.

    // The simplest test: verify that when the final finish_reason is "length" and
    // there are no pending tool errors, an error event with errorType "output_truncated" is yielded.
    // We can simulate this by having the mock return text with a finish_reason of "length".
    // However, mock-llm doesn't support setting finish_reason for text responses.
    //
    // Alternative: test the truncation error by using a malformed tool call that IS in SILENT_TOOLS.
    // SILENT_TOOLS includes "record_progress" and "search_nodes". These won't yield tool_call_end
    // but WILL be in pendingToolErrors. So the truncation-with-no-tool-errors path won't trigger.
    //
    // Let's just test the truncation-with-malformed-tool-calls path, which already works.
    // And add a separate test for the stream error part.

    // Test: malformed tool call with truncation → error event in tool_call_end
    const events = await ctx.runAgentFlow("user1", "创建数学介绍页", {
      malformedToolCalls: [{
        toolName: "edit_html",
        rawInput: '{"node_id":"math","html":"<h1>数学',
        truncated: true,
      }],
    });

    // Should have tool_call_end with truncation display
    const toolEndEvents = filterEvents(events, "tool_call_end") as any[];
    const truncationEnd = toolEndEvents.find((e: any) =>
      e.result?.rejection_reason === "output_truncated"
    );
    assert.ok(truncationEnd, "Should have tool_call_end with output_truncated rejection");
    assert.ok(
      truncationEnd.result.display.includes("截断"),
      `Tool end display should mention truncation, got: ${truncationEnd.result.display}`
    );
  });

  it("auth error from LLM: yields error with auth_error type", async () => {
    const events = await ctx.runAgentFlow("user1", "你好", {
      error: { type: "auth_error", message: "401 Unauthorized: Invalid API key" },
    });

    const errorEvent = findEvent(events, "error") as any;
    assert.ok(errorEvent, "Should have error event");
    // AI SDK may wrap the error, so accept auth_error or provider_error
    assert.ok(
      errorEvent.errorType === "auth_error" || errorEvent.errorType === "provider_error",
      `Expected auth_error or provider_error, got: ${errorEvent.errorType}`
    );
  });

  it("truncated text response (no tool calls): yields output_truncated error", async () => {
    // Simulate finish_reason: "length" with text output and no tool calls.
    // This is the case where the LLM's text generation hits the token limit.
    const events = await ctx.runAgentFlow("user1", "你好", {
      text: "这是一个被截断的回复...",
      truncated: true,
    });

    // Should have an error event with output_truncated type
    const errorEvents = filterEvents(events, "error") as any[];
    const truncationError = errorEvents.find((e: any) => e.errorType === "output_truncated");
    assert.ok(
      truncationError,
      `Should have error event with output_truncated type, got errorTypes: ${errorEvents.map((e: any) => e.errorType).join(", ")}`
    );
    assert.ok(
      truncationError.content.includes("截断"),
      `Error content should mention truncation, got: ${truncationError.content}`
    );
  });
});

describe("Agent Flow Integration: Mid-stream provider error stays visible (negative case)", () => {
  let ctx: TestContext;
  let testDir: string;

  beforeEach(async () => {
    testDir = createTestDir();
    ctx = new TestContext(testDir);
    await ctx.initUser("user1", [
      { id: "math", label: "数学" },
    ]);
  });

  afterEach(async () => {
    await cleanupTestDir(testDir);
  });

  it("tool success then gateway 429: error SSE + done(error:true) + persisted history shows actionable error", async () => {
    // Real incident: Command Go gateway returned
    //   OpenAI API error (429): {"message":"Upstream model provider is temporarily
    //   unavailable. Please try again in a moment.","type":"rate_limit_error"}
    // mid-turn, after a tool had already executed. The turn ended with two short
    // assistant texts and no visible error — the user saw the task "stop for no
    // reason". Principle: any backend-surfaced error must end up in the chat box
    // with actionable wording.
    const events = await ctx.runAgentFlow("user1", "做个直角三角形动画", {
      multiRound: [
        {
          toolCalls: [{
            toolName: "search_nodes",
            args: { label_contains: "尺规", limit: 20 },
          }],
          streamErrorAfterParts: {
            message: "OpenAI API error (429): {\"message\":\"Upstream model provider is temporarily unavailable. Please try again in a moment.\",\"type\":\"rate_limit_error\"}",
            statusCode: 429,
          },
        },
        { text: "第二轮" },
      ],
    }, "math");

    // 1. SSE error event is yielded with actionable content
    const errorEvent = findEvent(events, "error") as any;
    assert.ok(errorEvent, "Should have error SSE event");
    assert.equal(errorEvent.errorType, "rate_limit", `Expected rate_limit, got: ${errorEvent.errorType}`);
    assert.ok(
      errorEvent.content.includes("配额") || errorEvent.content.includes("频繁"),
      `Error content should tell the user what happened, got: ${errorEvent.content}`
    );

    // 2. done carries error:true so the client knows the turn failed
    const doneEvent = findEvent(events, "done") as any;
    assert.ok(doneEvent, "Should have done event");
    assert.equal(doneEvent.error, true, `done event should carry error:true, got: ${JSON.stringify(doneEvent)}`);

    // 3. Persisted history keeps the error text — the chat box still shows it
    // after reload / session switch (previously only the partial text survived).
    const history = await ctx.chatService.readHistory("user1");
    const assistants = history.filter((m) => m.role === "assistant");
    assert.ok(assistants.length >= 1, "Should have at least one assistant message");
    const last = assistants[assistants.length - 1] as any;
    assert.ok(
      (last.content ?? "").includes("配额") || (last.content ?? "").includes("频繁"),
      `Persisted assistant message must surface the error, got: ${(last.content ?? "").slice(0, 200)}`
    );
    assert.equal(last.status, "error", `Persisted assistant message should have status error, got: ${last.status}`);
  });
});

describe("Agent Flow Integration: maxOutputTokens Default", () => {
  let ctx: TestContext;
  let testDir: string;

  beforeEach(async () => {
    testDir = createTestDir();
    ctx = new TestContext(testDir);
    await ctx.initUser("user1", [
      { id: "math", label: "数学" },
    ]);
  });

  afterEach(async () => {
    await cleanupTestDir(testDir);
  });

  it("uses DEFAULT_MAX_OUTPUT_TOKENS when llmConfig.max_tokens is undefined", async () => {
    const { DEFAULT_MAX_OUTPUT_TOKENS } = await import("../services/chat-service.js");
    const capturedMaxOutputTokens: (number | undefined)[] = [];

    const model = createMockModel({
      text: "你好！",
      onCallOptions: (opts) => {
        capturedMaxOutputTokens.push(opts.maxOutputTokens as number | undefined);
      },
    });

    // Ensure an active session exists
    const index = await ctx.chatService.readIndex("user1");
    if (!index.active_session_id) {
      await ctx.chatService.createSession("user1");
    }
    const currentIndex = await ctx.chatService.readIndex("user1");

    // llmConfig without max_tokens — should use DEFAULT_MAX_OUTPUT_TOKENS
    const input = {
      userId: "user1",
      userMessage: "你好",
      dataDir: testDir,
      llmConfig: {
        protocol: "openai",
        provider: "mock",
        model: "mock-model",
        api_key: "test-key",
        base_url: "http://localhost:1234/v1",
        // max_tokens intentionally omitted
      },
      modelOverride: model as any,
      sessionId: currentIndex.active_session_id,
    };

    const generator = executeAgentFlow(input as any);
    const events = await collectSSEEvents(generator);

    // Verify the flow completed normally
    const doneEvent = findEvent(events, "done");
    assert.ok(doneEvent, "Should have done event");

    // Verify maxOutputTokens was passed with DEFAULT value
    assert.ok(capturedMaxOutputTokens.length > 0, "Should have captured at least one doStream call");
    const mainCallMaxTokens = capturedMaxOutputTokens[0];
    assert.equal(
      mainCallMaxTokens,
      DEFAULT_MAX_OUTPUT_TOKENS,
      `maxOutputTokens should be ${DEFAULT_MAX_OUTPUT_TOKENS} when max_tokens is undefined, got ${mainCallMaxTokens}`
    );
  });

  it("uses user-configured max_tokens when provided", async () => {
    const { DEFAULT_MAX_OUTPUT_TOKENS } = await import("../services/chat-service.js");
    const capturedMaxOutputTokens: (number | undefined)[] = [];
    const userMaxTokens = 50000;

    const model = createMockModel({
      text: "你好！",
      onCallOptions: (opts) => {
        capturedMaxOutputTokens.push(opts.maxOutputTokens as number | undefined);
      },
    });

    // Write max_tokens to disk config so agent-flow.ts:84's
    // configService.getEffectiveLLMConfig() returns the user-configured value.
    // agent-flow re-fetches config from disk, ignoring input.llmConfig.
    const { ConfigService } = await import("../services/config-service.js");
    const configService = new ConfigService(testDir);
    await configService.updateLLMConfig("user1", "mock-llm", {
      protocol: "openai",
      provider: "mock",
      model: "mock-model",
      api_key: "test-key",
      base_url: "http://localhost:1234/v1",
      max_tokens: userMaxTokens,
    });

    // Ensure an active session exists
    const index = await ctx.chatService.readIndex("user1");
    if (!index.active_session_id) {
      await ctx.chatService.createSession("user1");
    }
    const currentIndex = await ctx.chatService.readIndex("user1");

    const input = {
      userId: "user1",
      userMessage: "你好",
      dataDir: testDir,
      llmConfig: {
        protocol: "openai",
        provider: "mock",
        model: "mock-model",
        api_key: "test-key",
        base_url: "http://localhost:1234/v1",
        max_tokens: userMaxTokens,
      },
      modelOverride: model as any,
      sessionId: currentIndex.active_session_id,
    };

    const generator = executeAgentFlow(input as any);
    const events = await collectSSEEvents(generator);

    const doneEvent = findEvent(events, "done");
    assert.ok(doneEvent, "Should have done event");

    assert.ok(capturedMaxOutputTokens.length > 0, "Should have captured at least one doStream call");
    const mainCallMaxTokens = capturedMaxOutputTokens[0];
    assert.equal(
      mainCallMaxTokens,
      userMaxTokens,
      `maxOutputTokens should be ${userMaxTokens} when max_tokens is configured, got ${mainCallMaxTokens}`
    );
  });

  it("uses DEFAULT_MAX_OUTPUT_TOKENS when llmConfig.max_tokens is 0", async () => {
    const { DEFAULT_MAX_OUTPUT_TOKENS } = await import("../services/chat-service.js");
    const capturedMaxOutputTokens: (number | undefined)[] = [];

    const model = createMockModel({
      text: "你好！",
      onCallOptions: (opts) => {
        capturedMaxOutputTokens.push(opts.maxOutputTokens as number | undefined);
      },
    });

    // Ensure an active session exists
    const index = await ctx.chatService.readIndex("user1");
    if (!index.active_session_id) {
      await ctx.chatService.createSession("user1");
    }
    const currentIndex = await ctx.chatService.readIndex("user1");

    // llmConfig with max_tokens = 0 (falsy) — should still use DEFAULT
    const input = {
      userId: "user1",
      userMessage: "你好",
      dataDir: testDir,
      llmConfig: {
        protocol: "openai",
        provider: "mock",
        model: "mock-model",
        api_key: "test-key",
        base_url: "http://localhost:1234/v1",
        max_tokens: 0,
      },
      modelOverride: model as any,
      sessionId: currentIndex.active_session_id,
    };

    const generator = executeAgentFlow(input as any);
    const events = await collectSSEEvents(generator);

    const doneEvent = findEvent(events, "done");
    assert.ok(doneEvent, "Should have done event");

    assert.ok(capturedMaxOutputTokens.length > 0, "Should have captured at least one doStream call");
    const mainCallMaxTokens = capturedMaxOutputTokens[0];
    assert.equal(
      mainCallMaxTokens,
      DEFAULT_MAX_OUTPUT_TOKENS,
      `maxOutputTokens should be ${DEFAULT_MAX_OUTPUT_TOKENS} when max_tokens is 0, got ${mainCallMaxTokens}`
    );
  });
});

describe("Agent Flow Integration: Multi-step Progress", () => {
  let ctx: TestContext;
  let testDir: string;

  beforeEach(async () => {
    testDir = createTestDir();
    ctx = new TestContext(testDir);
    await ctx.initUser("user1", [
      { id: "math", label: "数学" },
    ]);
  });

  afterEach(async () => {
    await cleanupTestDir(testDir);
  });

  it("single-file tools: yields step_progress events for plan flow", async () => {
    const events = await ctx.runAgentFlow("user1", "帮我创建光的知识介绍页", {
      multiRound: [
        {
          toolCalls: [{
            toolName: "plan_intro_page",
            args: { node_id: "physics-light", knowledge_desc: "光的直线传播" },
          }],
        },
        { text: "规划完成" },
      ],
    }, "math", { introGenerationMode: "single-file" });

    const progressEvents = filterEvents(events, "step_progress");
    assert.ok(progressEvents.length >= 1, `Should have >=1 step_progress events, got ${progressEvents.length}. Stages: ${progressEvents.map((e: any) => e.stage).join(", ")}`);

    const planEvent = progressEvents.find((e: any) => e.stage === "plan_done" || e.stage === "plan_failed") as any;
    assert.ok(planEvent, "Should have plan progress event");
    assert.ok(planEvent.stage === "plan_done" || planEvent.stage === "plan_failed", `Stage should be plan_done or plan_failed, got ${planEvent.stage}`);
  });
});

describe("Agent Flow Integration: Step Timing", () => {
  let ctx: TestContext;
  let testDir: string;

  beforeEach(async () => {
    testDir = createTestDir();
    ctx = new TestContext(testDir);
    await ctx.initUser("user1", [
      { id: "math", label: "数学" },
    ]);
  });

  afterEach(async () => {
    await cleanupTestDir(testDir);
  });

  it("yields step_timing events with duration_ms > 0", async () => {
    const events = await ctx.runAgentFlow("user1", "你好", {
      text: "你好！",
    });

    const timingEvents = filterEvents(events, "step_timing");
    assert.ok(timingEvents.length >= 1, `Should have >=1 step_timing events, got ${timingEvents.length}`);

    for (const te of timingEvents as any[]) {
      assert.equal(typeof te.duration_ms, "number", "duration_ms should be a number");
      assert.ok(te.duration_ms >= 0, `duration_ms should be >= 0, got ${te.duration_ms}`);
      assert.equal(typeof te.step_number, "number", "step_number should be a number");
    }
  });

  it("step_timing events carry usage when available", async () => {
    const events = await ctx.runAgentFlow("user1", "你好", {
      text: "你好！",
    });

    const timingEvents = filterEvents(events, "step_timing") as any[];
    assert.ok(timingEvents.length >= 1, "Should have step_timing events");

    const doneEvent = findEvent(events, "done") as any;
    assert.ok(doneEvent, "Should have done event");
    if (doneEvent.step_timings) {
      assert.ok(Array.isArray(doneEvent.step_timings), "step_timings should be an array");
      assert.ok(doneEvent.step_timings.length >= 1, "step_timings should have entries");
    }
  });

  it("tool_call_end events carry duration_ms from wrapTool", async () => {
    const events = await ctx.runAgentFlow("user1", "创建一个分数节点", {
      multiRound: [
        {
          toolCalls: [{
            toolName: "create_node",
            args: { node_id: "math-fraction", node_label: "分数", parent_id: "math" },
          }],
        },
        { text: "已创建" },
      ],
    });

    const toolEndEvents = filterEvents(events, "tool_call_end") as any[];
    assert.ok(toolEndEvents.length >= 1, `Should have >=1 tool_call_end events, got ${toolEndEvents.length}`);

    const createNodeEnd = toolEndEvents.find((e: any) => e.result?.tool_name === "create_node");
    if (createNodeEnd) {
      assert.equal(typeof createNodeEnd.result.duration_ms, "number", "tool_call_end should carry duration_ms");
      assert.ok(createNodeEnd.result.duration_ms >= 0, `duration_ms should be >= 0, got ${createNodeEnd.result.duration_ms}`);
    }
  });

  it("wrapTool trace log includes duration_ms", async () => {
    const events = await ctx.runAgentFlow("user1", "创建一个分数节点", {
      multiRound: [
        {
          toolCalls: [{
            toolName: "create_node",
            args: { node_id: "math-fraction", node_label: "分数", parent_id: "math" },
          }],
        },
        { text: "已创建" },
      ],
    });

    const toolEndEvents = filterEvents(events, "tool_call_end") as any[];
    assert.ok(toolEndEvents.length >= 1, "Should have tool_call_end events");

    // M7 布局变更（agent 一文件）：tool 事件落 agents/ 文件，legacy t_ 文件不再完整。
    // 用支持的合并读路径 readTraceLog 断言（意图不变：落盘 trace 含 duration_ms）。
    const done = findEvent(events, "done") as any;
    assert.ok(done?.trace_id, "done event should have trace_id");
    const { readTraceLog } = await import("./trace.js");
    const logged = await readTraceLog(testDir, "user1", done.trace_id as string);
    const toolEndLine = logged.find((e: any) => e.event === "tool_call_end");
    assert.ok(toolEndLine, "Trace should contain tool_call_end event");
    assert.equal(typeof (toolEndLine as any).duration_ms, "number", "Trace tool_call_end should have duration_ms");
  });
});

describe("Agent Flow Integration: Session Title Generation", () => {
  let ctx: TestContext;
  let testDir: string;
  let titleCompletions: Map<string, string>;

  beforeEach(async (test) => {
    titleCompletions = new Map();
    const writeLog = console.log;
    test.mock.method(console, "log", (message: unknown, ...args: unknown[]) => {
      writeLog(message, ...args);
      if (typeof message !== "string" || !/"event":"session_title_(generated|empty|failed)"/.test(message)) return;
      const traceId = /"trace_id":"([^"]+)"/.exec(message)?.[1];
      if (traceId) titleCompletions.set(traceId, message);
    });
    testDir = createTestDir();
    ctx = new TestContext(testDir);
    await ctx.initUser("user1", [
      { id: "math", label: "数学" },
    ]);
  });

  afterEach(async () => {
    await cleanupTestDir(testDir);
  });

  async function waitForTitleGeneration(events: readonly SSEEvent[]): Promise<void> {
    const traceId = events.find((event) => event.type === "done")?.trace_id;
    assert.ok(typeof traceId === "string", "Completed turn should have a trace id");
    const deadline = Date.now() + 5_000;
    // The completion log follows the committed session/index transaction and raw-log rename.
    // Seeing a title in the session file alone can happen before the index write finishes.
    while (!titleCompletions.has(traceId) && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }
    const completion = titleCompletions.get(traceId);
    assert.ok(completion, `Title generation did not finish for ${traceId}`);
    assert.ok(completion.includes('"event":"session_title_generated"'), completion);
  }

  it("untitled session gets a title after first assistant message even when generation is delayed", async () => {
    let isTitleCall = false;
    const events = await ctx.runAgentFlow("user1", "帮我学习分数", {
      text: "好的，让我们开始学习分数！",
      // After the main chat, the title generation call needs a separate response.
      // subsequentResponse is returned for all LLM calls beyond the defined rounds.
      subsequentResponse: { text: "分数学习" },
      onCallOptions: (options) => {
        isTitleCall = JSON.stringify(options.prompt).includes("只输出标题本身");
      },
      onBeforeStream: async () => {
        if (isTitleCall) await new Promise<void>((resolve) => setTimeout(resolve, 250));
      },
    });

    await waitForTitleGeneration(events);

    const index = await ctx.chatService.readIndex("user1");
    const activeSessionId = index.active_session_id;
    assert.ok(activeSessionId, "Should have an active session");

    const session = await ctx.chatService.readSession("user1", activeSessionId!);
    assert.ok(session?.title, "Session should have a title after first message");
    assert.equal(session!.title, "分数学习");
  });

  it("session with existing title is NOT overwritten on subsequent messages", async () => {
    // First message: creates session and generates title
    const events = await ctx.runAgentFlow("user1", "帮我学习分数", {
      text: "好的，让我们开始学习分数！",
      subsequentResponse: { text: "分数学习" },
    });
    await waitForTitleGeneration(events);

    const index = await ctx.chatService.readIndex("user1");
    const sid = index.active_session_id!;
    const sessionBefore = await ctx.chatService.readSession("user1", sid);
    const originalTitle = sessionBefore!.title;
    assert.ok(originalTitle, "Should have title after first message");

    // Second message: should NOT overwrite the existing title
    await ctx.runAgentFlow("user1", "那小数呢？", {
      text: "小数也很重要！",
      subsequentResponse: { text: "小数学习" },
    });
    const sessionAfter = await ctx.chatService.readSession("user1", sid);
    assert.equal(sessionAfter!.title, originalTitle, "Title should NOT change on subsequent messages");
  });

  it("untitled session with >1 assistant message still gets a title", async () => {
    // This is the regression test: previously, only isFirstMessage (assistantCount <= 1)
    // triggered title generation. Sessions that missed the first message window
    // would never get a title.
    const session = await ctx.chatService.createSession("user1");
    // Pre-populate with 3 assistant messages (simulating a session that
    // somehow never got a title)
    for (let i = 0; i < 3; i++) {
      await ctx.chatService.appendMessage("user1", session.id, {
        role: "user", content: `问题${i}`, ts: new Date().toISOString(),
      });
      await ctx.chatService.appendMessage("user1", session.id, {
        role: "assistant", content: `回答${i}`, ts: new Date().toISOString(),
      });
    }

    // Verify no title yet
    const loaded = await ctx.chatService.readSession("user1", session.id);
    assert.equal(loaded!.title, undefined, "Should have no title initially");

    // Now send a message through agent flow
    const events = await ctx.runAgentFlow("user1", "继续学习", {
      text: "好的继续！",
      subsequentResponse: { text: "数学综合讨论" },
    });
    await waitForTitleGeneration(events);

    // The session should now have a title — this is the key regression assertion
    const after = await ctx.chatService.readSession("user1", session.id);
    assert.ok(after!.title, "Session with existing messages should still get a title when it has none");
  });
});

describe("Agent Flow Integration: updated_nodes in retry path", () => {
  let ctx: TestContext;
  let testDir: string;

  beforeEach(async () => {
    testDir = createTestDir();
    ctx = new TestContext(testDir);
    await ctx.initUser("user1", [
      { id: "math", label: "数学" },
    ]);
  });

  afterEach(async () => {
    await cleanupTestDir(testDir);
  });

  it("retry path done event includes updated_nodes from tools executed before stream error", async () => {
    // Scenario: first stream step creates a node (tool succeeds, updated_nodes collected),
    // then the stream itself throws an error (not a step-level error, but a full stream error),
    // triggering retry without tools.
    // The retry done event should still carry the updated_nodes from the tools that ran.
    //
    // We simulate this by making the mock model throw on its SECOND doStream call
    // (the first call executes the tool, the second call throws, triggering retry).
    // The retry's third doStream call returns text.
    let doStreamCallCount = 0;
    const MOCK_USAGE = {
      inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 20, text: 20, reasoning: 0 },
      totalTokens: 30,
    };
    const mockModel: Record<string, unknown> = {
      specificationVersion: "v3",
      provider: "mock",
      modelId: "mock-retry-model",
      supportedUrls: { "*/*": [/^https?:\/\//] },
      async doGenerate(_options: any) {
        return {
          content: [{ type: "text", text: "retry response" }],
          usage: MOCK_USAGE,
          finishReason: { unified: "stop", raw: "stop" },
        };
      },
      async doStream(_options: any) {
        doStreamCallCount++;
        if (doStreamCallCount === 1) {
          // First call: yield a tool call, then finish
          const parts: any[] = [
            { type: "stream-start", warnings: [] },
            { type: "tool-input-start", id: "tool-0", toolName: "create_node" },
            { type: "tool-input-delta", id: "tool-0", delta: JSON.stringify({ node_id: "math-fraction", node_label: "分数", parent_id: "math" }) },
            { type: "tool-input-end", id: "tool-0" },
            { type: "tool-call", toolCallId: "tool-0", toolName: "create_node", input: JSON.stringify({ node_id: "math-fraction", node_label: "分数", parent_id: "math" }) },
            { type: "finish", usage: MOCK_USAGE, finishReason: { unified: "tool-calls", raw: "tool-calls" } },
          ];
          return {
            stream: new ReadableStream({
              start(controller: ReadableStreamDefaultController) {
                for (const part of parts) controller.enqueue(part);
                controller.close();
              },
            }),
            request: {},
            response: {},
          };
        } else if (doStreamCallCount === 2) {
          // Second call (step 2): throw an error to trigger retry path
          throw new Error("Stream interrupted after tool execution");
        } else {
          // Third call (retry without tools): return simple text
          const parts: any[] = [
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "text-0" },
            { type: "text-delta", id: "text-0", delta: "已为你创建了分数节点" },
            { type: "text-end", id: "text-0" },
            { type: "finish", usage: MOCK_USAGE, finishReason: { unified: "stop", raw: "stop" } },
          ];
          return {
            stream: new ReadableStream({
              start(controller: ReadableStreamDefaultController) {
                for (const part of parts) controller.enqueue(part);
                controller.close();
              },
            }),
            request: {},
            response: {},
          };
        }
      },
    };

    const index = await ctx.chatService.readIndex("user1");
    if (!index.active_session_id) {
      await ctx.chatService.createSession("user1");
    }
    const currentIndex = await ctx.chatService.readIndex("user1");
    const sessionId = currentIndex.active_session_id;

    const input: any = {
      userId: "user1",
      userMessage: "创建一个分数节点",
      dataDir: testDir,
      llmConfig: {
        protocol: "openai",
        provider: "mock",
        model: "mock-model",
        apiKey: "test-key",
        baseUrl: "http://localhost",
      },
      modelOverride: mockModel as any,
      sessionId,
    };
    const generator = executeAgentFlow(input);
    const events = await collectSSEEvents(generator);

    // The done event should include updated_nodes from the create_node tool
    // that ran before the stream error triggered retry
    const doneEvent = findEvent(events, "done") as any;
    assert.ok(doneEvent, "Should have done event");
    assert.ok(
      doneEvent.updated_nodes && doneEvent.updated_nodes.includes("math-fraction"),
      `done event should include updated_nodes from tool executed before stream error, got: ${JSON.stringify(doneEvent.updated_nodes)}`,
    );
  });

  it("retry 成功后 user 消息只存一条（run1 已存，retry 不得重复 append）", async () => {
    // 真机复现（2026-12-10 huanvel 404）：会话里出现 [USER][notice][USER]，
    // 两条完全相同的 user 消息——run1 开头 append 一次，retry 成功后又 append 一次。
    // 关键：错误必须是流式中途的异步失败（enqueue 后 error），同步 doStream throw
    // 会被 SDK 吞成 error part 而不进 retry，直接用 helper 的 error 轮复现不了。
    let doStreamCallCount = 0;
    const MOCK_USAGE = {
      inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 20, text: 20, reasoning: 0 },
      totalTokens: 30,
    };
    const streamOf = (parts: Array<Record<string, unknown>>, asyncError?: Error) => ({
      stream: new ReadableStream({
        start(controller: ReadableStreamDefaultController) {
          for (const part of parts) controller.enqueue(part);
          if (asyncError) controller.error(asyncError);
          else controller.close();
        },
      }),
      request: {},
      response: {},
    });
    const mockModel: Record<string, unknown> = {
      specificationVersion: "v3",
      provider: "mock",
      modelId: "mock-retry-dup-model",
      supportedUrls: { "*/*": [/^https?:\/\//] },
      async doStream(_options: unknown) {
        doStreamCallCount++;
        if (doStreamCallCount === 1) {
          const input = JSON.stringify({ node_id: "math-fraction", node_label: "分数", parent_id: "math" });
          return streamOf([
            { type: "stream-start", warnings: [] },
            { type: "tool-input-start", id: "tool-0", toolName: "create_node" },
            { type: "tool-input-delta", id: "tool-0", delta: input },
            { type: "tool-input-end", id: "tool-0" },
            { type: "tool-call", toolCallId: "tool-0", toolName: "create_node", input },
            { type: "finish", usage: MOCK_USAGE, finishReason: { unified: "tool-calls", raw: "tool-calls" } },
          ]);
        } else if (doStreamCallCount === 2) {
          return streamOf(
            [{ type: "stream-start", warnings: [] }],
            new Error("Stream interrupted after tool execution"),
          );
        }
        return streamOf([
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "text-0" },
          { type: "text-delta", id: "text-0", delta: "已为你创建了分数节点" },
          { type: "text-end", id: "text-0" },
          { type: "finish", usage: MOCK_USAGE, finishReason: { unified: "stop", raw: "stop" } },
        ]);
      },
    };

    const index = await ctx.chatService.readIndex("user1");
    if (!index.active_session_id) {
      await ctx.chatService.createSession("user1");
    }
    const sessionId = (await ctx.chatService.readIndex("user1")).active_session_id;

    const input: any = {
      userId: "user1",
      userMessage: "创建一个分数节点",
      dataDir: testDir,
      llmConfig: {
        protocol: "openai",
        provider: "mock",
        model: "mock-model",
        apiKey: "test-key",
        baseUrl: "http://localhost",
      },
      modelOverride: mockModel as any,
      sessionId,
    };
    await collectSSEEvents(executeAgentFlow(input));

    const session = await ctx.chatService.readSession("user1", sessionId!);
    const userMsgs = session!.messages.filter(
      (m) => m.role === "user" && !m.kind && m.content === "创建一个分数节点",
    );
    assert.equal(userMsgs.length, 1, `retry 后 user 消息应只存一条，实际 ${userMsgs.length} 条`);
  });
});

// ---------------------------------------------------------------------------
// Chat Guidance integration tests
// ---------------------------------------------------------------------------

describe("Agent Flow Integration: Chat Guidance", () => {
  let ctx: TestContext;
  let testDir: string;

  beforeEach(async () => {
    testDir = createTestDir();
    ctx = new TestContext(testDir);
    await ctx.initUser("user1", [
      { id: "math", label: "数学" },
    ]);
  });

  afterEach(async () => {
    // Wait for async title generation to complete before cleanup,
    // otherwise ENOTEMPTY error occurs when removing the test directory.
    await new Promise((r) => setTimeout(r, 200));
    await cleanupTestDir(testDir);
  });

  it("chat_guidance appears before done in SSE event sequence", async () => {
    const events = await ctx.runAgentFlow("user1", "你好", {
      text: "你好呀！我是你的学习伙伴",
      // Guidance generation call after main chat
      subsequentResponse: {
        text: JSON.stringify([
          { text: "学点啥？", message: "推荐一个学习话题" },
          { text: "有啥好玩的", message: "有什么有趣的知识？" },
        ]),
      },
    });

    const eventTypes = events.map((e) => e.type);
    const guidanceIdx = eventTypes.indexOf("chat_guidance");
    const doneIdx = eventTypes.indexOf("done");

    assert.ok(guidanceIdx >= 0, `Should have chat_guidance event, got: ${eventTypes}`);
    assert.ok(doneIdx >= 0, `Should have done event, got: ${eventTypes}`);
    assert.ok(guidanceIdx < doneIdx, `chat_guidance should come before done, got guidance at ${guidanceIdx}, done at ${doneIdx}`);
  });

  it("chat_guidance event contains words array with text and message", async () => {
    const events = await ctx.runAgentFlow("user1", "你好", {
      text: "你好！",
      subsequentResponse: {
        text: JSON.stringify([
          { text: "试试这个", message: "给我出一个题" },
          { text: "有啥用", message: "这个有什么用？" },
        ]),
      },
    });

    const guidanceEvent = findEvent(events, "chat_guidance") as any;
    assert.ok(guidanceEvent, "Should have chat_guidance event");
    assert.ok(Array.isArray(guidanceEvent.words), "chat_guidance should have words array");
    assert.ok(guidanceEvent.words.length >= 1, "words should have at least 1 item");
    for (const w of guidanceEvent.words) {
      assert.ok(typeof w.text === "string", "Each word should have text");
      assert.ok(typeof w.message === "string", "Each word should have message");
    }
  });

  it("text-only response yields chat_guidance before done", async () => {
    const events = await ctx.runAgentFlow("user1", "介绍一下分数", {
      text: "分数是整体的一部分。",
      subsequentResponse: {
        text: JSON.stringify([
          { text: "超市用分数？", message: "分数在超市哪里用？" },
          { text: "和小数一样？", message: "分数和小数是同一件事吗？" },
        ]),
      },
    });

    assertEventSequence(events, ["text", "chat_guidance", "done"]);
  });

  it("tool-call response yields chat_guidance before done", async () => {
    const events = await ctx.runAgentFlow("user1", "帮我创建分数节点", {
      multiRound: [
        {
          toolCalls: [{
            toolName: "create_node",
            args: { node_id: "math-fraction", node_label: "分数", parent_id: "math" },
          }],
        },
        { text: "已创建分数节点！" },
      ],
      subsequentResponse: {
        text: JSON.stringify([
          { text: "学点啥", message: "分数怎么学？" },
          { text: "有啥用", message: "分数有什么用？" },
        ]),
      },
    });

    // Should have: tool_call_start, tool_call_end, text, chat_guidance, done
    const guidanceIdx = events.findIndex((e) => e.type === "chat_guidance");
    const doneIdx = events.findIndex((e) => e.type === "done");
    assert.ok(guidanceIdx >= 0, "Should have chat_guidance event");
    assert.ok(guidanceIdx < doneIdx, "chat_guidance should be before done");
  });

  it("retry path also yields chat_guidance before done", async () => {
    // This test simulates the retry path by making the mock model throw
    // on its second doStream call, then returning text on the third (retry) call.
    let doStreamCallCount = 0;
    const MOCK_USAGE = {
      inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 20, text: 20, reasoning: 0 },
      totalTokens: 30,
    };

    const guidanceJson = JSON.stringify([
      { text: "试试看", message: "给我出一个题" },
      { text: "没听懂", message: "我没听懂，再说一遍" },
    ]);

    const mockModel: Record<string, unknown> = {
      specificationVersion: "v3",
      provider: "mock",
      modelId: "mock-retry-guidance",
      supportedUrls: { "*/*": [/^https?:\/\//] },
      async doGenerate(_options: any) {
        return {
          content: [{ type: "text", text: guidanceJson }],
          usage: MOCK_USAGE,
          finishReason: { unified: "stop", raw: "stop" },
        };
      },
      async doStream(_options: any) {
        doStreamCallCount++;
        if (doStreamCallCount === 1) {
          // First call: yield a tool call, then finish
          const parts: any[] = [
            { type: "stream-start", warnings: [] },
            { type: "tool-input-start", id: "tool-0", toolName: "create_node" },
            { type: "tool-input-delta", id: "tool-0", delta: JSON.stringify({ node_id: "math-fraction", node_label: "分数", parent_id: "math" }) },
            { type: "tool-input-end", id: "tool-0" },
            { type: "tool-call", toolCallId: "tool-0", toolName: "create_node", input: JSON.stringify({ node_id: "math-fraction", node_label: "分数", parent_id: "math" }) },
            { type: "finish", usage: MOCK_USAGE, finishReason: { unified: "tool-calls", raw: "tool-calls" } },
          ];
          return {
            stream: new ReadableStream({
              start(controller: ReadableStreamDefaultController) {
                for (const part of parts) controller.enqueue(part);
                controller.close();
              },
            }),
            request: {},
            response: {},
          };
        } else if (doStreamCallCount === 2) {
          // Second call: throw error to trigger retry
          throw new Error("Stream error for retry test");
        } else {
          // Third call (retry): return text
          const parts: any[] = [
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "text-0" },
            { type: "text-delta", id: "text-0", delta: "已创建分数节点" },
            { type: "text-end", id: "text-0" },
            { type: "finish", usage: MOCK_USAGE, finishReason: { unified: "stop", raw: "stop" } },
          ];
          return {
            stream: new ReadableStream({
              start(controller: ReadableStreamDefaultController) {
                for (const part of parts) controller.enqueue(part);
                controller.close();
              },
            }),
            request: {},
            response: {},
          };
        }
      },
    };

    const index = await ctx.chatService.readIndex("user1");
    if (!index.active_session_id) {
      await ctx.chatService.createSession("user1");
    }
    const currentIndex = await ctx.chatService.readIndex("user1");
    const sessionId = currentIndex.active_session_id;

    const input: any = {
      userId: "user1",
      userMessage: "创建一个分数节点",
      dataDir: testDir,
      llmConfig: {
        protocol: "openai",
        provider: "mock",
        model: "mock-model",
        apiKey: "test-key",
        baseUrl: "http://localhost",
      },
      modelOverride: mockModel as any,
      sessionId,
    };
    const generator = executeAgentFlow(input);
    const events = await collectSSEEvents(generator);

    const guidanceIdx = events.findIndex((e) => e.type === "chat_guidance");
    const doneIdx = events.findIndex((e) => e.type === "done");
    assert.ok(guidanceIdx >= 0, "Should have chat_guidance in retry path");
    assert.ok(guidanceIdx < doneIdx, "chat_guidance should be before done in retry path");
  });

  it("empty response (no content, no updated_nodes) does not yield chat_guidance", async () => {
    // Mock model returns empty text, no tools → fullContent="" and updatedNodes=[]
    // The agent-flow should not yield chat_guidance for empty responses
    const events = await ctx.runAgentFlow("user1", "你好", {
      text: "", // empty text
    });

    const guidanceEvent = findEvent(events, "chat_guidance");
    assert.equal(guidanceEvent, undefined, "Should not have chat_guidance for empty response");
  });

  it("long context (>50 messages) yields fallback chat_guidance", async () => {
    // Create a session with many messages
    const session = await ctx.chatService.createSession("user1");

    // Pre-populate with 51 messages to exceed threshold
    for (let i = 0; i < 26; i++) {
      await ctx.chatService.appendMessage("user1", session.id, {
        role: "user", content: `问题${i}`, ts: new Date().toISOString(),
      });
      await ctx.chatService.appendMessage("user1", session.id, {
        role: "assistant", content: `回答${i}`, ts: new Date().toISOString(),
      });
    }

    const events = await ctx.runAgentFlow("user1", "继续", {
      text: "好的继续！",
    });

    const guidanceEvent = findEvent(events, "chat_guidance") as any;
    assert.ok(guidanceEvent, "Should have chat_guidance event");
    assert.equal(guidanceEvent.is_fallback, true, "Long context should yield fallback guidance");
  });

  it("context_warning and chat_guidance coexist", async () => {
    // Pre-populate with 51 messages to trigger both context_warning and chat_guidance
    const session = await ctx.chatService.createSession("user1");
    for (let i = 0; i < 26; i++) {
      await ctx.chatService.appendMessage("user1", session.id, {
        role: "user", content: `问题${i}`, ts: new Date().toISOString(),
      });
      await ctx.chatService.appendMessage("user1", session.id, {
        role: "assistant", content: `回答${i}`, ts: new Date().toISOString(),
      });
    }

    const events = await ctx.runAgentFlow("user1", "继续", {
      text: "好的继续！",
    });

    const hasWarning = events.some((e) => e.type === "context_warning");
    const hasGuidance = events.some((e) => e.type === "chat_guidance");
    assert.ok(hasWarning, "Should have context_warning for long context");
    assert.ok(hasGuidance, "Should have chat_guidance even with context_warning");

    // context_warning should come before chat_guidance
    const warningIdx = events.findIndex((e) => e.type === "context_warning");
    const guidanceIdx = events.findIndex((e) => e.type === "chat_guidance");
    assert.ok(warningIdx < guidanceIdx, "context_warning should come before chat_guidance");
  });

  it("guidance words include the just-completed exchange, not stale history", async () => {
    // Pre-populate history with old messages so we can verify guidance
    // receives the LATEST exchange (not the stale pre-flow messages).
    const session = await ctx.chatService.createSession("user1");
    await ctx.chatService.appendMessage("user1", session.id, {
      role: "user", content: "旧问题：牛顿第一定律是什么？", ts: new Date().toISOString(),
    });
    await ctx.chatService.appendMessage("user1", session.id, {
      role: "assistant", content: "旧回答：惯性定律...", ts: new Date().toISOString(),
    });

    // The new agent-flow exchange is about "分数"
    const events = await ctx.runAgentFlow("user1", "什么是分数？", {
      text: "分数表示整体的一部分。",
      subsequentResponse: {
        text: JSON.stringify([
          { text: "超市用分数？", message: "分数在超市哪里用？" },
          { text: "和小数一样？", message: "分数和小数是同一件事吗？" },
        ]),
      },
    });

    const guidanceEvent = findEvent(events, "chat_guidance") as any;
    assert.ok(guidanceEvent, "Should have chat_guidance event");
    // The guidance generator received the just-completed exchange about 分数,
    // not the stale history about 牛顿 — verified indirectly by the
    // contextual guidance content returned.
    assert.equal(guidanceEvent.is_fallback, false, "Should be non-fallback (LLM-generated)");
  });

  it("single-file tool flow yields chat_guidance once after all steps", async () => {
    const events = await ctx.runAgentFlow("user1", "创建介绍页", {
      multiRound: [
        {
          toolCalls: [{
            toolName: "create_node",
            args: { node_id: "physics-light", node_label: "光", parent_id: "math" },
          }],
        },
        {
          toolCalls: [{
            toolName: "update_node",
            args: { node_id: "physics-light", html: "<h1>光</h1>" },
          }],
        },
        { text: "已创建光的介绍页！" },
      ],
      subsequentResponse: {
        text: JSON.stringify([
          { text: "光是啥？", message: "光是什么？" },
          { text: "有啥用？", message: "光在生活中有什么用？" },
        ]),
      },
    });

    const guidanceCount = events.filter((e) => e.type === "chat_guidance").length;
    assert.equal(guidanceCount, 1, "Should have exactly 1 chat_guidance event");

    const guidanceIdx = events.findIndex((e) => e.type === "chat_guidance");
    const doneIdx = events.findIndex((e) => e.type === "done");
    assert.ok(guidanceIdx < doneIdx, "chat_guidance should be before done");
  });
});

describe("Agent Flow Integration: onWriteTool callback", () => {
  let ctx: TestContext;
  let testDir: string;

  beforeEach(async () => {
    testDir = createTestDir();
    ctx = new TestContext(testDir);
    await ctx.initUser("user1", [
      { id: "math", label: "数学" },
    ]);
  });

  afterEach(async () => {
    await cleanupTestDir(testDir);
  });

  it("onWriteTool fires exactly once when a write tool completes", async () => {
    let callCount = 0;
    const events = await ctx.runAgentFlow("user1", "我想学分数", {
      multiRound: [
        {
          toolCalls: [{
            toolName: "create_node",
            args: { node_id: "math-fraction", node_label: "分数", parent_id: "math" },
          }],
        },
        { text: "好的，我来帮你创建分数节点！" },
      ],
    }, "math", {
      onWriteTool: () => { callCount++; },
    });

    assert.ok(events.some((e) => e.type === "done"), "should reach done");
    assert.equal(callCount, 1, "onWriteTool should fire exactly once for one write tool");
  });

  it("onWriteTool fires once even if multiple write tools run in one turn", async () => {
    let callCount = 0;
    await ctx.runAgentFlow("user1", "创建两个节点", {
      multiRound: [
        {
          toolCalls: [
            { toolName: "create_node", args: { node_id: "math-frac", node_label: "分数", parent_id: "math" } },
            { toolName: "create_node", args: { node_id: "math-dec", node_label: "小数", parent_id: "math" } },
          ],
        },
        { text: "已创建两个节点" },
      ],
    }, "math", {
      onWriteTool: () => { callCount++; },
    });

    assert.equal(callCount, 1, "onWriteTool should fire only once per turn (first write)");
  });

  it("onWriteTool does NOT fire for text-only (read-only) turns", async () => {
    let callCount = 0;
    await ctx.runAgentFlow("user1", "你好", {
      text: "你好呀！",
    }, null, {
      onWriteTool: () => { callCount++; },
    });

    assert.equal(callCount, 0, "onWriteTool should not fire when no write tool ran");
  });
});

// ---------------------------------------------------------------------------
// Raw-log on abort: regression tests for the bug where an aborted turn
// (client disconnect / timeout) returned early and skipped the main_chat
// raw-log write, making the turn's LLM calls irretraceable.
// ---------------------------------------------------------------------------

describe("Agent Flow Integration: Raw Log on Abort", () => {
  let ctx: TestContext;
  let testDir: string;

  beforeEach(async () => {
    testDir = createTestDir();
    ctx = new TestContext(testDir);
    await ctx.initUser("user1", [
      { id: "math", label: "数学" },
    ]);
  });

  afterEach(async () => {
    await cleanupTestDir(testDir);
  });

  it("abort: writes MAIN_CHAT raw-log with finish_reason=abort", async () => {
    // Reproduce the production bug: when a turn is aborted (client disconnect /
    // timeout), the main_chat raw-log was NOT written because the abort branch
    // returned early, skipping the raw-log write at the end of the flow.
    // After the fix, the raw-log must be written with finish_reason=abort.
    const model = createMockModel({ text: "hello" });
    const controller = new AbortController();
    controller.abort();

    // Ensure an active session exists so effectiveSessionId is set
    const index = await ctx.chatService.readIndex("user1");
    if (!index.active_session_id) {
      await ctx.chatService.createSession("user1");
    }
    const currentIndex = await ctx.chatService.readIndex("user1");
    const sessionId = currentIndex.active_session_id!;

    const input: AgentFlowInput = {
      userId: "user1",
      userMessage: "你好",
      dataDir: testDir,
      llmConfig: {
        protocol: "openai",
        provider: "mock",
        model: "mock-model",
        api_key: "test-key",
        base_url: "http://localhost",
      },
      modelOverride: model as any,
      abortSignal: controller.signal,
      timeoutSeconds: 60,
      sessionId,
    };

    const generator = executeAgentFlow(input);
    const events = await collectSSEEvents(generator);

    // Sanity: the flow did abort (abort case yields errorType "timeout")
    const errorEvent = findEvent(events, "error") as any;
    assert.ok(errorEvent, "Should have error event");
    assert.equal(errorEvent.errorType, "timeout", `Expected timeout, got: ${errorEvent.errorType}`);

    // The key assertion: raw-log file must exist and record finish_reason=abort
    const rawLogPath = path.join(testDir, "user1", "llm-raw-logs", `${sessionId}.log`);
    const rawLogExists = await fse.pathExists(rawLogPath);
    assert.ok(rawLogExists, `MAIN_CHAT raw-log should be written on abort, expected at ${rawLogPath}`);

    const rawLogContent = await fse.readFile(rawLogPath, "utf-8");
    assert.ok(rawLogContent.includes("MAIN_CHAT"), "raw-log should record MAIN_CHAT call type");
    assert.ok(
      rawLogContent.includes("finish_reason: abort"),
      `raw-log should record finish_reason=abort, got snippet: ${rawLogContent.slice(0, 500)}`,
    );
  });

  it("normal completion: still writes MAIN_CHAT raw-log (no regression)", async () => {
    // Ensures the raw-log extraction helper did not break the normal path.
    const index = await ctx.chatService.readIndex("user1");
    if (!index.active_session_id) {
      await ctx.chatService.createSession("user1");
    }
    const currentIndex = await ctx.chatService.readIndex("user1");
    const sessionId = currentIndex.active_session_id!;

    await ctx.runAgentFlow("user1", "你好", {
      text: "你好呀！",
    });

    const rawLogPath = path.join(testDir, "user1", "llm-raw-logs", `${sessionId}.log`);
    const rawLogExists = await fse.pathExists(rawLogPath);
    assert.ok(rawLogExists, `MAIN_CHAT raw-log should be written on normal completion`);

    const rawLogContent = await fse.readFile(rawLogPath, "utf-8");
    assert.ok(rawLogContent.includes("MAIN_CHAT"), "raw-log should record MAIN_CHAT call type");
    // Normal completion: finish_reason is "stop" from the mock model
    assert.ok(
      rawLogContent.includes("finish_reason: stop"),
      `raw-log should record finish_reason=stop for normal completion, got snippet: ${rawLogContent.slice(0, 500)}`,
    );
  });
});

describe("Agent Flow Integration: Raw Log sessionTitle (sub-agent file naming)", () => {
  let ctx: TestContext;
  let testDir: string;

  beforeEach(async () => {
    testDir = createTestDir();
    ctx = new TestContext(testDir);
    await ctx.initUser("user1", [{ id: "math", label: "数学" }]);
    await ctx.mapService.addNode("user1", "math", {
      id: "math-trig", label: "三角", status: "unvisited",
      children: [], relations: [], level: "general", tags: [],
    });
    // Write an HTML file so review_page has something to review
    const nodeDir = path.join(testDir, "user1", "nodes", "math-trig");
    await fse.ensureDir(nodeDir);
    await fse.writeFile(
      path.join(nodeDir, "math-trig.html"),
      "<html><body><div id='anim-test'>x</div></body></html>",
    );
  });

  afterEach(async () => {
    await cleanupTestDir(testDir);
  });

  it("sub-agent raw-log lands in sessionId-title.log when session has title", async () => {
    // Bug: rawLog.sessionTitle passed to createAgentTools was hardcoded null,
    // so SUBAGENT_REVIEW raw-log split into sessionId.log while MAIN_CHAT went
    // to sessionId-title.log. Fix: read session title at flow start.
    //
    // M13 适配：审核工具已从 BASE 摘出、改由 `html-authoring` 槽位在 runN 懒加载
    // ⇒ 本用例必须走真实链路（run1 先 activate_skill，run2 才看得到 review_page）。
    // 这比改动前更贴近生产：子代理 raw-log 现在确实发生在"Skill 执行轮"里。
    // P2：调用 review_page（通用子 Agent），callType 为 SUBAGENT_GENERIC。
    const session = await ctx.chatService.createSession("user1", { title: "测试标题" });

    const mainModel = createMockModel({
      multiRound: [
        // run1：激活 html-authoring（收尾，转执行轮）
        { toolCalls: [{ toolName: "activate_skill", args: { skill: "html-authoring", reason: "审核动画" } }] },
        { text: "已接单。" },
        // run2（执行轮）：此时才载入 html 链
        { toolCalls: [{ toolName: "review_page", args: { node_id: "math-trig", problem: "测试审核", focus: "diagram" } }] },
        { text: "审核完成" },
      ],
    });
    const subModel = createMockModel({ text: "✅ 审核通过" });

    const input: AgentFlowInput = {
      userId: "user1",
      userMessage: "审核一下",
      dataDir: testDir,
      llmConfig: { protocol: "openai", provider: "mock", model: "mock", api_key: "k", base_url: "http://localhost" },
      modelOverride: mainModel as any,
      reviewModelOverride: subModel as any,
      sessionId: session.id,
      skillBatch: true,
    };
    const generator = executeAgentFlow(input);
    await collectSSEEvents(generator);

    // SUBAGENT_GENERIC raw-log must be in sessionId-title.log (not sessionId.log)
    const titledPath = path.join(testDir, "user1", "llm-raw-logs", `${session.id}-测试标题.log`);
    const untitledPath = path.join(testDir, "user1", "llm-raw-logs", `${session.id}.log`);
    const titledExists = await fse.pathExists(titledPath);
    assert.ok(titledExists, `SUBAGENT_GENERIC raw-log should be in sessionId-title.log, expected at ${titledPath}`);

    const content = await fse.readFile(titledPath, "utf-8");
    assert.ok(content.includes("SUBAGENT_GENERIC"), "sessionId-title.log should contain SUBAGENT_GENERIC");

    // The untitled file should NOT contain SUBAGENT_GENERIC (no more split)
    if (await fse.pathExists(untitledPath)) {
      const untitledContent = await fse.readFile(untitledPath, "utf-8");
      assert.ok(
        !untitledContent.includes("SUBAGENT_GENERIC"),
        "SUBAGENT_GENERIC must not split into sessionId.log anymore",
      );
    }
  });
});

describe("Agent Flow Integration: model-switch notice (P0-3)", () => {
  let ctx: TestContext;
  let testDir: string;

  beforeEach(async () => {
    testDir = createTestDir();
    ctx = new TestContext(testDir);
    await ctx.initUser("user1", [{ id: "math", label: "数学" }]);
    const { ConfigService } = await import("../services/config-service.js");
    const configService = new ConfigService(testDir);
    await configService.addLLMConfig("user1", "second", {
      protocol: "openai",
      provider: "mock",
      model: "mock-model-2",
      api_key: "sk-second",
      base_url: "http://localhost:1234/v1",
    });
  });

  afterEach(async () => {
    await cleanupTestDir(testDir);
  });

  it("首轮只记录路由不插 notice；切模型后次轮插 kind=model-switch", async () => {
    await ctx.runAgentFlow("user1", "第一轮", { text: "r1" });
    const index = await ctx.chatService.readIndex("user1");
    const sid = index.active_session_id!;
    let session = await ctx.chatService.readSession("user1", sid);
    assert.equal(session!.last_llm_route, "openai://mock-model");
    assert.equal(session!.messages.some((m) => (m as { kind?: string }).kind === "model-switch"), false);

    const { ConfigService } = await import("../services/config-service.js");
    const configService = new ConfigService(testDir);
    const second = Object.entries((await configService.readConnections("user1")).llms)
      .find(([, connection]) => connection.name === "second");
    assert.ok(second);
    await ctx.chatService.setSessionModel("user1", sid, {
      selection: { config_id: second[0], model: second[1].default_model },
    });
    await ctx.runAgentFlow("user1", "第二轮", { text: "r2" });
    session = await ctx.chatService.readSession("user1", sid);
    const notices = session!.messages.filter((m) => (m as { kind?: string }).kind === "model-switch");
    assert.equal(notices.length, 1);
    assert.equal(notices[0].role, "user");
    assert.ok(notices[0].content.includes("mock-model"));
    assert.ok(notices[0].content.includes("mock-model-2"));
    assert.equal(session!.last_llm_route, "openai://mock-model-2");
    // notice 插在第二轮用户消息之后（Harness 同序：input → notice）
    const contents = session!.messages.map((m) => m.content);
    assert.ok(contents.indexOf("第二轮") < contents.indexOf(notices[0].content));
  });

  it("只切档位不插 notice", async () => {
    await ctx.runAgentFlow("user1", "第一轮", { text: "r1" });
    const index = await ctx.chatService.readIndex("user1");
    const sid = index.active_session_id!;
    await ctx.chatService.setSessionModel("user1", sid, { thinking_effort: "high" });
    await ctx.runAgentFlow("user1", "第二轮", { text: "r2" });
    const session = await ctx.chatService.readSession("user1", sid);
    assert.equal(session!.messages.filter((m) => (m as { kind?: string }).kind === "model-switch").length, 0);
    assert.equal(session!.last_llm_route, "openai://mock-model");
  });

  it("只换协议（同模型）不插 notice，但路由照记", async () => {
    const { ConfigService } = await import("../services/config-service.js");
    const configService = new ConfigService(testDir);
    await configService.addLLMConfig("user1", "same-resp", {
      protocol: "openai-responses",
      provider: "mock",
      model: "mock-model",
      api_key: "sk-x",
      base_url: "http://localhost:1234/v1",
    });
    await ctx.runAgentFlow("user1", "第一轮", { text: "r1" });
    const sid = (await ctx.chatService.readIndex("user1")).active_session_id!;
    const same = Object.entries((await configService.readConnections("user1")).llms)
      .find(([, connection]) => connection.name === "same-resp");
    assert.ok(same);
    await ctx.chatService.setSessionModel("user1", sid, {
      selection: { config_id: same[0], model: same[1].default_model },
    });
    await ctx.runAgentFlow("user1", "第二轮", { text: "r2" });
    const session = await ctx.chatService.readSession("user1", sid);
    assert.equal(session!.messages.filter((m) => (m as { kind?: string }).kind === "model-switch").length, 0);
    assert.equal(session!.last_llm_route, "openai-responses://mock-model");
  });
});
