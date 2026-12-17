import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { TestContext, createTestDir, cleanupTestDir } from "./test-context.js";
import { toPersistedToolResult, TOOL_RESULT_DETAIL_CAP } from "./agent-flow.js";

async function lastAssistantMessage(ctx: TestContext) {
  const index = await ctx.chatService.readIndex("user1");
  const session = await ctx.chatService.readSession("user1", index.active_session_id!);
  assert.ok(session, "session should exist");
  const assistant = [...session.messages].reverse().find((m) => m.role === "assistant");
  assert.ok(assistant, "should have an assistant message");
  return assistant;
}

describe("Tool results persistence (Scheme: keep tool cards)", () => {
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

  it("create_node with html: terminal write persists tool_results with display+link", async () => {
    await ctx.runAgentFlow("user1", "创建分数页面", {
      multiRound: [
        {
          toolCalls: [{
            toolName: "create_node",
            args: {
              node_id: "math-fraction",
              node_label: "分数",
              parent_id: "math",
              html: "<h1>分数</h1>",
              html_filename: "math-fraction.html",
            },
          }],
        },
        { text: "页面已创建好" },
      ],
    }, "math");

    const assistant = await lastAssistantMessage(ctx);
    assert.ok(Array.isArray(assistant.tool_results), "tool_results should be an array");
    assert.equal(assistant.tool_results.length, 1);
    const card = assistant.tool_results[0];
    assert.equal(card.tool_name, "create_node");
    assert.equal(card.status, "success");
    assert.ok(card.display.length > 0, "display should be non-empty");
    assert.ok(
      card.link === "/api/pages/user1/math-fraction/math-fraction.html",
      `link should point at the created page, got: ${card.link}`,
    );
    assert.ok(card.call_id.length > 0, "call_id should be recorded");
  });

  it("text-only turn persists empty tool_results", async () => {
    await ctx.runAgentFlow("user1", "你好", { text: "你好呀！" });

    const assistant = await lastAssistantMessage(ctx);
    assert.deepEqual(assistant.tool_results, []);
  });

  it("silent tools (search_nodes) are not persisted", async () => {
    await ctx.runAgentFlow("user1", "找分数", {
      multiRound: [
        {
          toolCalls: [{
            toolName: "search_nodes",
            args: { query: "分数" },
          }],
        },
        { text: "找到了" },
      ],
    });

    const assistant = await lastAssistantMessage(ctx);
    assert.deepEqual(assistant.tool_results, [], "silent tool cards must not persist");
  });

  it("persisted session re-read keeps tool_results (reload parity)", async () => {    await ctx.runAgentFlow("user1", "创建分数页面", {
      multiRound: [
        {
          toolCalls: [{
            toolName: "create_node",
            args: { node_id: "math-fraction", node_label: "分数", parent_id: "math" },
          }],
        },
        { text: "好了" },
      ],
    }, "math");

    // Simulate a fresh page load: read the raw file from disk again.
    const index = await ctx.chatService.readIndex("user1");
    const reloaded = await ctx.chatService.readSession("user1", index.active_session_id!);
    const assistant = [...reloaded!.messages].reverse().find((m) => m.role === "assistant");
    assert.equal(assistant!.tool_results!.length, 1);
    assert.equal(assistant!.tool_results![0].tool_name, "create_node");
  });
});

describe("toPersistedToolResult (collector parity unit)", () => {
  it("maps success/error/rejected statuses, keeps display/link/duration", () => {
    const r = toPersistedToolResult("c1", {
      tool_name: "edit_html",
      result: "success",
      display: "HTML 已修改",
      link: "/api/pages/u/n/n.html",
      duration_ms: 42,
    });
    assert.deepEqual(r, {
      call_id: "c1",
      tool_name: "edit_html",
      display: "HTML 已修改",
      status: "success",
      link: "/api/pages/u/n/n.html",
      duration_ms: 42,
    });
  });

  it("truncates overlong detail at TOOL_RESULT_DETAIL_CAP", () => {
    const r = toPersistedToolResult("c2", {
      tool_name: "get_node",
      result: "success",
      display: "已读取",
      detail: "x".repeat(TOOL_RESULT_DETAIL_CAP + 500),
    });
    assert.equal(r.detail!.length, TOOL_RESULT_DETAIL_CAP);
    assert.ok(r.detail!.endsWith("…"));
  });

  it("keeps short detail verbatim, drops empty optionals", () => {
    const r = toPersistedToolResult("c3", {
      tool_name: "search_nodes",
      result: "error",
      display: "失败",
      detail: "boom",
      link: "",
    });
    assert.equal(r.detail, "boom");
    assert.equal(r.link, undefined);
    assert.equal(r.status, "error");
  });

  it("B方案：start_batch 成功持久化 batch_id（消息↔后台任务关联）", () => {
    const r = toPersistedToolResult("c-batch", {
      tool_name: "start_batch",
      result: "success",
      display: "后台批量任务已启动",
      data: { batch_id: "batch-abc123", trace_id: "t_xyz" },
    });
    assert.equal(r.batch_id, "batch-abc123");
  });

  it("B方案：非 start_batch 工具不带 batch_id（data 再大也不污染会话）", () => {
    const r = toPersistedToolResult("c-other", {
      tool_name: "create_node",
      result: "success",
      display: "已创建",
      data: { batch_id: "batch-evil", html: "<h1>x</h1>" },
    });
    assert.equal(r.batch_id, undefined);
  });

  it("B方案：start_batch 失败/无 batch_id 时不写 batch_id", () => {
    const failed = toPersistedToolResult("c-f", {
      tool_name: "start_batch",
      result: "error",
      display: "启动失败",
      data: { batch_id: "batch-abc123" },
    });
    assert.equal(failed.batch_id, undefined);
    const noId = toPersistedToolResult("c-n", {
      tool_name: "start_batch",
      result: "success",
      display: "已启动",
    });
    assert.equal(noId.batch_id, undefined);
  });
});

describe("Review suspicions (TDD confirmation)", () => {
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

  it("S1 boundary: truncated detail total length never exceeds TOOL_RESULT_DETAIL_CAP", () => {
    const r = toPersistedToolResult("s1", {
      tool_name: "get_node",
      result: "success",
      display: "已读取",
      detail: "x".repeat(TOOL_RESULT_DETAIL_CAP + 500),
    });
    assert.ok(
      r.detail!.length <= TOOL_RESULT_DETAIL_CAP,
      `cap is a TOTAL cap, got length ${r.detail!.length} > ${TOOL_RESULT_DETAIL_CAP}`,
    );
    assert.ok(r.detail!.endsWith("…"));
  });

  it("S2 exception: NaN/Infinity/negative duration_ms is dropped, record still parses", async () => {
    const { ChatToolResultSchema } = await import("@knowledge-world/shared");
    for (const bad of [NaN, Infinity, -Infinity, -5]) {
      const r = toPersistedToolResult("s2", {
        tool_name: "get_node",
        result: "success",
        display: "已读取",
        duration_ms: bad,
      });
      assert.equal(r.duration_ms, undefined, `duration_ms=${String(bad)} must be dropped`);
      assert.ok(ChatToolResultSchema.safeParse(r).success, "record must stay parseable");
    }
    // NaN must never reach the session file: JSON turns NaN into null, which
    // fails ChatSessionSchema.parse on re-read (session becomes unreadable).
    const ok = toPersistedToolResult("s2b", {
      tool_name: "get_node",
      result: "success",
      display: "已读取",
      duration_ms: 42,
    });
    assert.equal(ok.duration_ms, 42, "finite non-negative durations are kept");
  });

  it("S3 type-safety: unknown result string never maps to success", () => {
    const r = toPersistedToolResult("s3", {
      tool_name: "edit_html",
      result: "weird-toolchain-value" as never,
      display: "x",
    });
    assert.equal(r.status, "error", "unknown result must surface as error, not false-success");
  });

  it("S5 state: tool-only turn (no assistant text) still persists tool_results", async () => {
    await ctx.runAgentFlow("user1", "创建分数页面", {
      multiRound: [
        {
          toolCalls: [{
            toolName: "create_node",
            args: { node_id: "math-fraction", node_label: "分数", parent_id: "math" },
          }],
        },
        // No text round: the model emitted only tool calls.
      ],
    }, "math");

    const assistant = await lastAssistantMessage(ctx);
    assert.equal(assistant.tool_results.length, 1, "cards must survive a text-less turn");
    assert.equal(assistant.tool_results[0].tool_name, "create_node");
  });

  it("S7 concurrency: streaming snapshot then terminal write share one id (no duplicates)", async () => {
    const session = await ctx.chatService.createSession("user1");
    const id = "m_s7_replace";
    const ts = new Date().toISOString();
    await ctx.chatService.appendOrUpdateMessage("user1", session.id, {
      id, role: "assistant", content: "partial", status: "streaming", ts,
    });
    await ctx.chatService.appendOrUpdateMessage("user1", session.id, {
      id,
      role: "assistant",
      content: "partial",
      status: "streaming",
      tool_results: [{ call_id: "c1", tool_name: "get_node", display: "读取", status: "success" }],
      ts,
    });
    await ctx.chatService.appendOrUpdateMessage("user1", session.id, {
      id,
      role: "assistant",
      content: "done",
      status: "complete",
      tool_results: [
        { call_id: "c1", tool_name: "get_node", display: "读取", status: "success" },
        { call_id: "c2", tool_name: "create_node", display: "已创建", status: "success" },
      ],
      ts,
    });

    const loaded = await ctx.chatService.readSession("user1", session.id);
    const mine = loaded!.messages.filter((m) => m.id === id);
    assert.equal(mine.length, 1, "snapshot + terminal must replace in place, not duplicate");
    assert.equal(mine[0].tool_results.length, 2, "terminal write carries the final card set");
  });
});
