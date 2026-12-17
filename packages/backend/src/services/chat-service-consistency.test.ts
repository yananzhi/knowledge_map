/**
 * 多页面聊天消息一致性 — ChatService 持久化语义测试
 *
 * 守护维度（见 plan/tmp/2026-08-13-chat-multi-page-consistency.md）：
 *   B1 appendOrUpdateMessage 同 id 幂等替换（D2）
 *   B2 appendOrUpdateMessage 不同 id 追加（D2）
 *   B3 每次 session 写 bump chat revision（D4）
 *   B4 只读操作不 bump revision（D4）
 *   B5 revision per-user 隔离（D4）
 *   B6 原子写：tmp 文件不残留、目标文件完整（D3）
 *   B7 readSession 惰性 backfill 旧消息 id/status 并写回（D9/D1）
 *   B8 appendMessage 也走 schema 解析（旧调用无 id/status 自动补齐）
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import {
  ChatService,
  getChatRevision,
  resetChatRevisions,
} from "./chat-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-chat-service-consistency");

describe("ChatService — 多页面一致性持久化语义", () => {
  let service: ChatService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = new ChatService(TEST_DIR);
    resetChatRevisions();
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    resetChatRevisions();
  });

  it("B1: appendOrUpdateMessage 同 id 幂等替换（不重复、位置不变）", async () => {
    const session = await service.createSession("user1");
    const base = {
      id: "m_stream_1",
      role: "assistant" as const,
      content: "半截",
      ts: new Date().toISOString(),
      status: "streaming" as const,
    };
    const first = await service.appendOrUpdateMessage("user1", session.id, base);
    assert.equal(first!.messages.length, 1);
    assert.equal(first!.messages[0].id, "m_stream_1");

    const final = await service.appendOrUpdateMessage("user1", session.id, {
      ...base,
      content: "完整内容",
      status: "complete",
    });
    assert.equal(final!.messages.length, 1, "同 id 必须替换而非追加");
    assert.equal(final!.messages[0].content, "完整内容");
    assert.equal(final!.messages[0].status, "complete");

    const index = await service.readIndex("user1");
    assert.equal(index.sessions[0].message_count, 1);
  });

  it("B2: appendOrUpdateMessage 不同 id 追加", async () => {
    const session = await service.createSession("user1");
    const now = new Date().toISOString();
    await service.appendOrUpdateMessage("user1", session.id, {
      id: "m_1", role: "user", content: "你好", ts: now,
    });
    const second = await service.appendOrUpdateMessage("user1", session.id, {
      id: "m_2", role: "assistant", content: "你好呀", ts: now,
    });
    assert.equal(second!.messages.length, 2);
    assert.equal(second!.messages[0].id, "m_1");
    assert.equal(second!.messages[1].id, "m_2");
  });

  it("并发追加跨 ChatService 实例串行落盘且不丢消息", async () => {
    const session = await service.createSession("user1");
    const writers = Array.from({ length: 32 }, (_, index) =>
      new ChatService(TEST_DIR).appendMessage("user1", session.id, {
        id: `parallel-${index}`,
        role: index % 2 === 0 ? "user" : "assistant",
        content: `message-${index}`,
        ts: new Date().toISOString(),
      }),
    );

    await Promise.all(writers);

    const saved = await service.readSession("user1", session.id);
    assert.equal(saved?.messages.length, writers.length);
    assert.deepEqual(new Set(saved?.messages.map((message) => message.id)),
      new Set(Array.from({ length: writers.length }, (_, index) => `parallel-${index}`)));
    const files = await fse.readdir(path.join(TEST_DIR, "user1", "chat-sessions"));
    assert.ok(!files.some((file) => file.endsWith(".tmp")), "原子写临时文件必须清理");
  });

  it("B3: appendMessage / appendOrUpdateMessage 都 bump chat revision", async () => {
    const session = await service.createSession("user1");
    assert.equal(getChatRevision("user1"), 0, "createSession 暂不 bump（index 写不参与）");

    await service.appendMessage("user1", session.id, {
      role: "user", content: "hi", ts: new Date().toISOString(),
    });
    assert.equal(getChatRevision("user1"), 1, "appendMessage 应 bump 1 次");

    await service.appendOrUpdateMessage("user1", session.id, {
      id: "m_x", role: "assistant", content: "半截", ts: new Date().toISOString(), status: "streaming",
    });
    assert.equal(getChatRevision("user1"), 2, "appendOrUpdateMessage 应再 bump 1 次");
  });

  it("B4: 只读操作不 bump revision", async () => {
    const session = await service.createSession("user1");
    await service.appendMessage("user1", session.id, {
      role: "user", content: "hi", ts: new Date().toISOString(),
    });
    const before = getChatRevision("user1");
    assert.ok(before >= 1);

    await service.readSession("user1", session.id);
    await service.readIndex("user1");
    await service.listSessions("user1");
    await service.getActiveSession("user1");

    assert.equal(getChatRevision("user1"), before, "只读操作不得 bump");
  });

  it("B5: revision per-user 隔离", async () => {
    const s1 = await service.createSession("user1");
    const s2 = await service.createSession("user2");
    await service.appendMessage("user1", s1.id, {
      role: "user", content: "a", ts: new Date().toISOString(),
    });
    await service.appendMessage("user2", s2.id, {
      role: "user", content: "b", ts: new Date().toISOString(),
    });
    await service.appendMessage("user2", s2.id, {
      role: "user", content: "c", ts: new Date().toISOString(),
    });
    assert.equal(getChatRevision("user1"), 1);
    assert.equal(getChatRevision("user2"), 2);
  });

  it("B6: 原子写 — session 写入后无 .tmp 残留且文件可完整解析", async () => {
    const session = await service.createSession("user1");
    for (let i = 0; i < 5; i++) {
      await service.appendOrUpdateMessage("user1", session.id, {
        id: `m_${i}`, role: i % 2 === 0 ? "user" as const : "assistant" as const,
        content: `消息${i}`, ts: new Date().toISOString(),
        status: "complete",
      });
    }
    const dir = path.join(TEST_DIR, "user1", "chat-sessions");
    const files = await fse.readdir(dir);
    const tmpFiles = files.filter((f) => f.endsWith(".tmp"));
    assert.deepEqual(tmpFiles, [], "不得残留 .tmp 文件");

    const raw = await fse.readJson(path.join(dir, `${session.id}.json`));
    assert.equal(raw.messages.length, 5);
    assert.ok(raw.messages.every((m: { id?: string }) => typeof m.id === "string"), "每条消息都应带 id");
  });

  it("B7: readSession 惰性 backfill — 旧文件消息补 id/status 并写回 + bump revision", async () => {
    const session = await service.createSession("user1");
    // 直接写一个旧格式 session 文件（消息无 id/status）
    const legacy = {
      id: session.id,
      created_at: session.created_at,
      messages: [
        { role: "user", content: "旧问题", ts: "2026-01-01T00:00:00.000Z" },
        { role: "assistant", content: "旧回答", ts: "2026-01-01T00:00:01.000Z" },
      ],
    };
    const dir = path.join(TEST_DIR, "user1", "chat-sessions");
    await fse.writeJson(path.join(dir, `${session.id}.json`), legacy, { spaces: 2 });
    resetChatRevisions();

    const loaded = await service.readSession("user1", session.id);
    assert.ok(loaded, "旧格式文件必须能读");
    assert.ok(loaded!.messages.every((m) => typeof m.id === "string" && m.id.length > 0), "backfill 后每条消息都有 id");
    assert.ok(loaded!.messages.every((m) => m.status === "complete"), "旧消息 status 应为 complete");
    assert.ok(loaded!.messages.every((m) => m.id !== m.role), "id 不应等于 role（生成了真实 id）");

    // 已写回磁盘
    const onDisk = await fse.readJson(path.join(dir, `${session.id}.json`));
    assert.ok(onDisk.messages.every((m: { id?: string }) => typeof m.id === "string"), "backfill 应写回磁盘");

    // revision 已 bump（backfill 是一次写）
    assert.equal(getChatRevision("user1"), 1, "backfill 写回应 bump revision");

    // 幂等：再次读取不再 bump
    const before = getChatRevision("user1");
    await service.readSession("user1", session.id);
    assert.equal(getChatRevision("user1"), before, "已 backfill 的文件再次读取不重复 bump");
  });

  it("B8: appendMessage 无 id/status 调用自动补齐（兼容既有调用方）", async () => {
    const session = await service.createSession("user1");
    const updated = await service.appendMessage("user1", session.id, {
      role: "user", content: "你好", ts: new Date().toISOString(),
    });
    const msg = updated!.messages[0];
    assert.ok(typeof msg.id === "string" && msg.id.length > 0, "appendMessage 应自动补 id");
    assert.equal(msg.status, "complete", "默认 status 应为 complete");
  });
});
