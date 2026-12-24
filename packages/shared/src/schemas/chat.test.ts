import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ChatMessageSchema,
  ChatRequestSchema,
  IntentSchema,
  SessionMetaSchema,
  ChatSessionIndexSchema,
  ChatSessionSchema,
  TitleSourceSchema,
  ChatToolResultSchema,
} from "./chat.js";

describe("ChatMessageSchema", () => {
  it("should parse a valid user message", () => {
    const msg = ChatMessageSchema.parse({
      role: "user",
      content: "我想学分数",
      ts: "2026-05-15T10:00:00Z",
    });
    assert.equal(msg.role, "user");
  });

  it("should reject invalid role", () => {
    assert.throws(() =>
      ChatMessageSchema.parse({
        role: "system",
        content: "test",
        ts: "2026-05-15T10:00:00Z",
      })
    );
  });

  it("BUG: legacy message without id/status parses with defaults (backfill compatibility)", () => {
    const msg = ChatMessageSchema.parse({
      role: "user",
      content: "旧消息",
      ts: "2026-05-15T10:00:00Z",
    });
    assert.ok(typeof msg.id === "string" && msg.id.length > 0, "id should be defaulted");
    assert.equal(msg.status, "complete");
  });

  it("accepts explicit id and status values", () => {
    const msg = ChatMessageSchema.parse({
      id: "m_1",
      role: "assistant",
      content: "半截",
      ts: "2026-05-15T10:00:00Z",
      status: "interrupted",
    });
    assert.equal(msg.id, "m_1");
    assert.equal(msg.status, "interrupted");
  });

  it("rejects invalid status values", () => {
    assert.throws(() =>
      ChatMessageSchema.parse({
        id: "m_1",
        role: "assistant",
        content: "x",
        ts: "2026-05-15T10:00:00Z",
        status: "done",
      })
    );
  });

  it("legacy message without tool_results defaults to []", () => {
    const msg = ChatMessageSchema.parse({
      role: "assistant",
      content: "旧回复",
      ts: "2026-05-15T10:00:00Z",
    });
    assert.deepEqual(msg.tool_results, []);
  });

  it("round-trips persisted tool_results", () => {
    const msg = ChatMessageSchema.parse({
      id: "m_1",
      role: "assistant",
      content: "页面已创建",
      ts: "2026-05-15T10:00:00Z",
      status: "complete",
      tool_results: [
        {
          call_id: "c1",
          tool_name: "create_node",
          display: "已创建节点",
          link: "/api/pages/user1/math-fraction/math-fraction.html",
          status: "success",
          duration_ms: 120,
        },
      ],
    });
    assert.equal(msg.tool_results.length, 1);
    assert.equal(msg.tool_results[0].tool_name, "create_node");
    assert.equal(msg.tool_results[0].link, "/api/pages/user1/math-fraction/math-fraction.html");
  });

  it("rejects transient loading status in persisted tool_results", () => {
    assert.throws(() =>
      ChatMessageSchema.parse({
        id: "m_1",
        role: "assistant",
        content: "x",
        ts: "2026-05-15T10:00:00Z",
        tool_results: [
          { call_id: "c1", tool_name: "get_node", display: "读取中", status: "loading" },
        ],
      })
    );
  });

  it("rejects tool_result missing call_id", () => {
    assert.throws(() =>
      ChatMessageSchema.parse({
        id: "m_1",
        role: "assistant",
        content: "x",
        ts: "2026-05-15T10:00:00Z",
        tool_results: [{ tool_name: "get_node", display: "x", status: "success" }],
      })
    );
  });

  it("legacy message without images defaults to []", () => {
    const msg = ChatMessageSchema.parse({
      role: "user",
      content: "纯文本老消息",
      ts: "2026-05-15T10:00:00Z",
    });
    assert.deepEqual(msg.images, []);
  });

  it("round-trips message images metadata (no base64 on disk)", () => {
    const msg = ChatMessageSchema.parse({
      role: "user",
      content: "看看这张图",
      ts: "2026-05-15T10:00:00Z",
      images: [
        { id: "att_0123456789abcdef", mediaType: "image/png", bytes: 1234, width: 400, height: 200, name: "e2e.png" },
      ],
    });
    assert.equal(msg.images.length, 1);
    assert.equal(msg.images[0].id, "att_0123456789abcdef");
    assert.equal((msg.images[0] as Record<string, unknown>).data, undefined);
  });

  it("rejects non-raster image media type (e.g. svg)", () => {
    assert.throws(() =>
      ChatMessageSchema.parse({
        role: "user",
        content: "x",
        ts: "2026-05-15T10:00:00Z",
        images: [{ id: "att_x", mediaType: "image/svg+xml", bytes: 10 }],
      })
    );
  });

  it("accepts multiple selection_contexts on a user message", () => {
    const context = {
      text: "选中的一段文字",
      truncated: false,
      source: { type: "page" as const, nodeId: "node-a", pageTitle: "页面" },
      location: { headingPath: ["章节"] },
    };
    const msg = ChatMessageSchema.parse({
      role: "user",
      content: "对比这两段",
      ts: "2026-05-15T10:00:00Z",
      selection_contexts: [context, { ...context, text: "另一段选中的文字" }],
    });
    assert.equal(msg.selection_contexts?.length, 2);
    assert.equal(msg.selection_contexts?.[1]?.text, "另一段选中的文字");
  });

  it("preserves per-card instruction in selection_contexts and keeps legacy contexts valid", () => {
    const context = {
      text: "选中的一段文字",
      truncated: false,
      source: { type: "page" as const, nodeId: "node-a", pageTitle: "页面" },
      location: { headingPath: ["章节"] },
    };
    const msg = ChatMessageSchema.parse({
      role: "user",
      content: "分别处理这两段",
      ts: "2026-05-15T10:00:00Z",
      selection_contexts: [
        { ...context, instruction: "重点解释第一段" },
        { ...context, text: "另一段选中的文字" },
      ],
    });
    assert.equal(msg.selection_contexts?.[0]?.instruction, "重点解释第一段");
    assert.equal(msg.selection_contexts?.[1]?.instruction, undefined);

    const legacy = ChatMessageSchema.parse({
      role: "user",
      content: "旧消息",
      ts: "2026-05-15T10:00:00Z",
      selection_context: context,
    });
    assert.equal(legacy.selection_context?.text, "选中的一段文字");
    assert.equal(legacy.selection_context?.instruction, undefined);
  });

  it("rejects a selection_contexts entry with empty text", () => {
    assert.throws(() =>
      ChatMessageSchema.parse({
        role: "user",
        content: "x",
        ts: "2026-05-15T10:00:00Z",
        selection_contexts: [{
          text: "",
          truncated: false,
          source: { type: "page" },
          location: {},
        }],
      })
    );
  });
});

describe("ChatToolResultSchema", () => {
  it("parses a minimal success record", () => {
    const r = ChatToolResultSchema.parse({
      call_id: "c1",
      tool_name: "search_nodes",
      display: "已搜索",
      status: "success",
    });
    assert.equal(r.call_id, "c1");
    assert.equal(r.detail, undefined);
    assert.equal(r.link, undefined);
  });

  it("parses rejected/error records with reasons", () => {
    const r = ChatToolResultSchema.parse({
      call_id: "c2",
      tool_name: "edit_html",
      display: "操作被拒绝",
      status: "rejected",
      rejection_reason: "needs_review",
    });
    assert.equal(r.status, "rejected");
  });

  it("round-trips optional batch_id (B方案：消息↔后台任务关联)", () => {
    const r = ChatToolResultSchema.parse({
      call_id: "c3",
      tool_name: "start_batch",
      display: "后台批量任务已启动",
      status: "success",
      batch_id: "batch-abc123",
    });
    assert.equal(r.batch_id, "batch-abc123");
  });

  it("batch_id absent by default (非 batch 工具不受影响)", () => {
    const r = ChatToolResultSchema.parse({
      call_id: "c4",
      tool_name: "create_node",
      display: "已创建节点",
      status: "success",
    });
    assert.equal(r.batch_id, undefined);
  });
});

describe("ChatRequestSchema", () => {
  it("should parse a valid request", () => {
    const req = ChatRequestSchema.parse({ message: "我想学分数" });
    assert.equal(req.message, "我想学分数");
  });

  it("should reject empty message", () => {
    assert.throws(() => ChatRequestSchema.parse({ message: "" }));
  });

  it("accepts up to 8 uploaded images", () => {
    const images = Array.from({ length: 8 }, (_, i) => ({
      mediaType: "image/png" as const,
      data: `aGk=${i}`,
      name: `p${i}.png`,
    }));
    const req = ChatRequestSchema.parse({ message: "看图", images });
    assert.equal(req.images?.length, 8);
  });

  it("rejects a 9th uploaded image", () => {
    const images = Array.from({ length: 9 }, () => ({
      mediaType: "image/png" as const,
      data: "aGk=",
    }));
    assert.throws(() => ChatRequestSchema.parse({ message: "看图", images }));
  });
});

describe("IntentSchema", () => {
  it("should parse an update_map intent", () => {
    const intent = IntentSchema.parse({
      type: "update_map",
      node_id: "math-fraction",
      node_label: "分数",
      parent_id: "math",
      detail: "用户想学分数",
    });
    assert.equal(intent.type, "update_map");
    assert.equal(intent.node_id, "math-fraction");
    assert.equal(intent.node_label, "分数");
    assert.equal(intent.parent_id, "math");
  });

  it("should parse a chat intent with minimal fields", () => {
    const intent = IntentSchema.parse({ type: "chat" });
    assert.equal(intent.type, "chat");
  });

  it("should reject invalid intent type", () => {
    assert.throws(() => IntentSchema.parse({ type: "invalid" }));
  });
});

describe("TitleSourceSchema", () => {
  it("should parse 'user' and 'llm'", () => {
    assert.equal(TitleSourceSchema.parse("user"), "user");
    assert.equal(TitleSourceSchema.parse("llm"), "llm");
  });

  it("should reject invalid source", () => {
    assert.throws(() => TitleSourceSchema.parse("auto"));
  });
});

describe("SessionMetaSchema", () => {
  it("should parse a valid session meta", () => {
    const meta = SessionMetaSchema.parse({
      id: "s_20260515_100000",
      node_id: "math-fraction",
      title: "分数学习",
      created_at: "2026-05-15T10:00:00.000Z",
      updated_at: "2026-05-15T10:30:00.000Z",
      message_count: 10,
      archived: false,
    });
    assert.equal(meta.id, "s_20260515_100000");
    assert.equal(meta.node_id, "math-fraction");
    assert.equal(meta.message_count, 10);
  });

  it("should default message_count to 0 and archived to false", () => {
    const meta = SessionMetaSchema.parse({
      id: "s_20260515_100000",
      created_at: "2026-05-15T10:00:00.000Z",
      updated_at: "2026-05-15T10:00:00.000Z",
    });
    assert.equal(meta.message_count, 0);
    assert.equal(meta.archived, false);
  });

  it("should reject missing required fields", () => {
    assert.throws(() =>
      SessionMetaSchema.parse({
        id: "s_20260515_100000",
      })
    );
  });

  it("should reject negative message_count", () => {
    assert.throws(() =>
      SessionMetaSchema.parse({
        id: "s_20260515_100000",
        created_at: "2026-05-15T10:00:00.000Z",
        updated_at: "2026-05-15T10:00:00.000Z",
        message_count: -1,
      })
    );
  });

  it("should parse title_source 'user'", () => {
    const meta = SessionMetaSchema.parse({
      id: "s_20260515_100000",
      created_at: "2026-05-15T10:00:00.000Z",
      updated_at: "2026-05-15T10:00:00.000Z",
      title: "自定义标题",
      title_source: "user",
    });
    assert.equal(meta.title_source, "user");
  });

  it("should parse title_source 'llm'", () => {
    const meta = SessionMetaSchema.parse({
      id: "s_20260515_100000",
      created_at: "2026-05-15T10:00:00.000Z",
      updated_at: "2026-05-15T10:00:00.000Z",
      title: "自动标题",
      title_source: "llm",
    });
    assert.equal(meta.title_source, "llm");
  });

  it("should default title_source to undefined", () => {
    const meta = SessionMetaSchema.parse({
      id: "s_20260515_100000",
      created_at: "2026-05-15T10:00:00.000Z",
      updated_at: "2026-05-15T10:00:00.000Z",
    });
    assert.equal(meta.title_source, undefined);
  });

  it("should reject invalid title_source", () => {
    assert.throws(() =>
      SessionMetaSchema.parse({
        id: "s_20260515_100000",
        created_at: "2026-05-15T10:00:00.000Z",
        updated_at: "2026-05-15T10:00:00.000Z",
        title_source: "auto",
      })
    );
  });
});

describe("ChatSessionIndexSchema", () => {
  it("should parse a valid session index", () => {
    const index = ChatSessionIndexSchema.parse({
      _version: 1,
      sessions: [
        {
          id: "s_20260515_100000",
          created_at: "2026-05-15T10:00:00.000Z",
          updated_at: "2026-05-15T10:00:00.000Z",
        },
      ],
      active_session_id: "s_20260515_100000",
    });
    assert.equal(index._version, 1);
    assert.equal(index.sessions.length, 1);
    assert.equal(index.active_session_id, "s_20260515_100000");
  });

  it("should default _version to 2 and sessions to empty", () => {
    const index = ChatSessionIndexSchema.parse({});
    assert.equal(index._version, 2);
    assert.deepEqual(index.sessions, []);
    assert.equal(index.active_session_id, undefined);
  });

  it("should parse _version 1 for backward compatibility", () => {
    const index = ChatSessionIndexSchema.parse({
      _version: 1,
      sessions: [],
    });
    assert.equal(index._version, 1);
  });
});

describe("ChatSessionSchema", () => {
  it("should parse a valid session with messages", () => {
    const session = ChatSessionSchema.parse({
      id: "s_20260515_100000",
      node_id: "math",
      title: "数学学习",
      created_at: "2026-05-15T10:00:00.000Z",
      messages: [
        { role: "user", content: "我想学分数", ts: "2026-05-15T10:01:00.000Z" },
        { role: "assistant", content: "好的，让我们开始！", ts: "2026-05-15T10:01:05.000Z" },
      ],
    });
    assert.equal(session.id, "s_20260515_100000");
    assert.equal(session.messages.length, 2);
    assert.equal(session.messages[0].role, "user");
  });

  it("should default messages to empty array", () => {
    const session = ChatSessionSchema.parse({
      id: "s_20260515_100000",
      created_at: "2026-05-15T10:00:00.000Z",
    });
    assert.deepEqual(session.messages, []);
    assert.equal(session.node_id, undefined);
    assert.equal(session.title, undefined);
    assert.equal(session.title_source, undefined);
  });

  it("should parse title_source on session", () => {
    const session = ChatSessionSchema.parse({
      id: "s_20260515_100000",
      created_at: "2026-05-15T10:00:00.000Z",
      title: "自定义标题",
      title_source: "user",
    });
    assert.equal(session.title_source, "user");
  });

  it("should reject invalid message role", () => {
    assert.throws(() =>
      ChatSessionSchema.parse({
        id: "s_20260515_100000",
        created_at: "2026-05-15T10:00:00.000Z",
        messages: [{ role: "system", content: "test", ts: "2026-05-15T10:00:00.000Z" }],
      })
    );
  });

  it("P0-2: 会话 LLM 覆盖字段可选，老会话缺席不受影响", () => {
    const legacy = ChatSessionSchema.parse({
      id: "s_legacy",
      created_at: "2026-05-15T10:00:00.000Z",
    });
    assert.equal(legacy.llm_name, undefined);
    assert.equal(legacy.thinking_effort, undefined);
    assert.equal(legacy.last_llm_route, undefined);
    const over = ChatSessionSchema.parse({
      id: "s_over",
      created_at: "2026-05-15T10:00:00.000Z",
      llm_name: "gpt-sol",
      thinking_effort: "max",
      last_llm_route: "openai://gpt-6-luna",
    });
    assert.equal(over.llm_name, "gpt-sol");
    assert.equal(over.thinking_effort, "max");
    assert.equal(over.last_llm_route, "openai://gpt-6-luna");
    // 非法档位/空名拒绝
    assert.throws(() =>
      ChatSessionSchema.parse({
        id: "s_bad",
        created_at: "2026-05-15T10:00:00.000Z",
        thinking_effort: "ultra",
      })
    );
    assert.throws(() =>
      ChatSessionSchema.parse({
        id: "s_bad2",
        created_at: "2026-05-15T10:00:00.000Z",
        llm_name: "",
      })
    );
  });

  it("P0-2: kind=model-switch notice 消息解析", () => {
    const msg = ChatMessageSchema.parse({
      role: "user",
      content: "[model changed: a → b]",
      ts: "2026-05-15T10:00:00.000Z",
      kind: "model-switch",
    });
    assert.equal(msg.kind, "model-switch");
    const normal = ChatMessageSchema.parse({
      role: "user",
      content: "hi",
      ts: "2026-05-15T10:00:00.000Z",
    });
    assert.equal(normal.kind, undefined);
  });
});
