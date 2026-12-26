import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { ChatService } from "./chat-service.js";
import { createMockModel, type MockLLMResponse } from "../agents/mock-llm.js";
import { createCompactionCheckpoint, prepareCompaction, projectCompactedHistory } from "./chat-compaction.js";
import { sessionTurnRegistry } from "./concurrency/session-turn-registry.js";
import type { LLMConfig, LanguageModelV3 } from "./llm/llm.js";
import type { ChatSession } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), "data-test-chat-service");

async function streamAutomatic(service: ChatService, sessionId: string, model: LanguageModelV3, config: LLMConfig, enabled: boolean) {
  const lease = sessionTurnRegistry.tryClaim("user1", sessionId);
  assert.ok(lease);
  const current = await service.appendMessage("user1", sessionId, { role: "user", content: "continue", ts: new Date().toISOString() });
  const protectedMessageId = current?.messages.at(-1)?.id;
  assert.ok(protectedMessageId);
  try {
    return await service.chatStream(
      "user1", "continue", config, "system", undefined, model,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, sessionId,
      { enabled, lease, protectedMessageId },
    );
  } finally {
    lease.release();
  }
}

describe("ChatService", () => {
  let service: ChatService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = new ChatService(TEST_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  describe("multi-session", () => {
    it("automatically compacts an old text-only prefix before a pressured request when enabled", async () => {
      const session = await service.createSession("user1");
      for (let index = 0; index < 5; index++) {
        await service.appendMessage("user1", session.id, {
          role: "user", content: `early-${index} ${"history ".repeat(1_500)}`, ts: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
        });
        await service.appendMessage("user1", session.id, {
          role: "assistant", content: `answer-${index} ${"details ".repeat(1_500)}`, ts: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
        });
      }
      const model = createMockModel({ multiRound: [
        { text: "Saved goal, constraints, and unfinished work." },
        { text: "continued" },
      ] });
      const { result, messages } = await streamAutomatic(service, session.id, model, {
          protocol: "openai", provider: "mock", model: "mock-model", api_key: "test-key", base_url: "http://localhost",
          context_window_tokens: 150_000, max_tokens: 2_048,
        }, true);
      assert.equal(await result.text, "continued");
      assert.match(String(messages[0]?.content), /Saved goal, constraints/);
      assert.ok(!messages.some((message) => String(message.content).includes("early-0")));
      const saved = await service.readSession("user1", session.id);
      assert.ok(saved?.compaction);
    });

    it("does not automatically compact when disabled", async () => {
      const session = await service.createSession("user1");
      for (let index = 0; index < 5; index++) {
        await service.appendMessage("user1", session.id, {
          role: "user", content: `early-${index} ${"history ".repeat(1_500)}`, ts: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
        });
        await service.appendMessage("user1", session.id, {
          role: "assistant", content: `answer-${index} ${"details ".repeat(1_500)}`, ts: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
        });
      }
      const model = createMockModel({ text: "continued" });
      const { result, messages } = await streamAutomatic(service, session.id, model, {
          protocol: "openai", provider: "mock", model: "mock-model", api_key: "test-key", base_url: "http://localhost",
          context_window_tokens: 32_000, max_tokens: 2_048,
        }, false);
      assert.equal(await result.text, "continued");
      assert.ok(messages.some((message) => String(message.content).includes("early-0")));
      assert.equal((await service.readSession("user1", session.id))?.compaction, undefined);
    });

    it("skips automatic compaction when the context window is unknown or history contains images", async () => {
      const session = await service.createSession("user1");
      for (let index = 0; index < 5; index++) {
        await service.appendMessage("user1", session.id, {
          role: "user", content: `early-${index} ${"history ".repeat(1_500)}`, ts: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
          ...(index === 0 ? { images: [{ id: "att_missing", mediaType: "image/png" as const, bytes: 1 }] } : {}),
        });
        await service.appendMessage("user1", session.id, {
          role: "assistant", content: `answer-${index} ${"details ".repeat(1_500)}`, ts: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
        });
      }
      const model = createMockModel({ text: "continued" });
      const { result } = await streamAutomatic(service, session.id, model, {
          protocol: "openai", provider: "mock", model: "mock-model", api_key: "test-key", base_url: "http://localhost",
          max_tokens: 2_048,
        }, true);
      assert.equal(await result.text, "continued");
      assert.equal((await service.readSession("user1", session.id))?.compaction, undefined);
    });

    it("continues with the original history when automatic summary generation fails", async () => {
      const session = await service.createSession("user1");
      for (let index = 0; index < 5; index++) {
        await service.appendMessage("user1", session.id, {
          role: "user", content: `early-${index} ${"history ".repeat(1_500)}`, ts: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
        });
        await service.appendMessage("user1", session.id, {
          role: "assistant", content: `answer-${index} ${"details ".repeat(1_500)}`, ts: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
        });
      }
      const model = createMockModel({ multiRound: [
        { error: { type: "provider_error", message: "summary unavailable" } },
        { text: "continued" },
      ] });
      const { result, messages } = await streamAutomatic(service, session.id, model, {
          protocol: "openai", provider: "mock", model: "mock-model", api_key: "test-key", base_url: "http://localhost",
          context_window_tokens: 150_000, max_tokens: 2_048,
        }, true);
      assert.equal(await result.text, "continued");
      assert.ok(messages.some((message) => String(message.content).includes("early-0")));
      assert.equal((await service.readSession("user1", session.id))?.compaction, undefined);
    });

    it("stores a compaction checkpoint without changing chat messages and invalidates it after covered edits", async () => {
      const session = await service.createSession("user1");
      const messages = Array.from({ length: 5 }, (_, index) => [
        { role: "user" as const, content: `request ${index}: keep the learning goal, stable node identifiers and pending steps.`, ts: new Date(Date.UTC(2026, 0, index + 1)).toISOString() },
        { role: "assistant" as const, content: `response ${index}: we will preserve the agreed constraints for the next step.`, ts: new Date(Date.UTC(2026, 0, index + 1)).toISOString() },
      ]).flat();
      for (const message of messages) await service.appendMessage("user1", session.id, message);

      const before = await service.readSession("user1", session.id);
      assert.ok(before);
      const plan = prepareCompaction(before.messages);
      assert.ok(plan);
      const checkpoint = createCompactionCheckpoint(plan, "目标：继续推进；下一步按既定约束完成。", "mock-model");
      assert.equal(await service.storeCompactionCheckpoint("user1", session.id, checkpoint, undefined), true);

      const saved = await service.readSession("user1", session.id);
      assert.ok(saved);
      assert.deepEqual(saved.messages, before.messages);
      assert.equal(projectCompactedHistory(saved.messages, saved.compaction).checkpointUsed, true);

      const covered = saved.messages[0];
      assert.ok(covered);
      await service.appendOrUpdateMessage("user1", session.id, { ...covered, content: "edited covered request" });
      const edited = await service.readSession("user1", session.id);
      assert.ok(edited);
      assert.equal(projectCompactedHistory(edited.messages, edited.compaction).checkpointUsed, false);
    });

    it("keeps a retained historical image intact when injecting the compaction summary", async () => {
      const { saveImages } = await import("./attachment-service.js");
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      );
      const [meta] = await saveImages(TEST_DIR, "user1", [
        { mediaType: "image/png", data: new Uint8Array(png), name: "retained.png" },
      ]);
      const session = await service.createSession("user1");
      for (let index = 0; index < 4; index++) {
        await service.appendMessage("user1", session.id, {
          role: "user", content: `old request ${index}: please preserve the established learning constraints and unfinished work.`, ts: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
        });
        await service.appendMessage("user1", session.id, {
          role: "assistant", content: `old answer ${index}`, ts: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
        });
      }
      await service.appendMessage("user1", session.id, {
        role: "user", content: "remember this picture", ts: new Date().toISOString(), images: [meta],
      });
      const current = await service.readSession("user1", session.id);
      assert.ok(current);
      const plan = prepareCompaction(current.messages);
      assert.ok(plan);
      const checkpoint = createCompactionCheckpoint(plan, "Earlier goal and constraints remain active.", "mock-model");
      assert.equal(await service.storeCompactionCheckpoint("user1", session.id, checkpoint, undefined), true);

      const { result, messages } = await service.chatStream(
        "user1", "continue", { provider: "deepseek", model: "test", api_key: "test-key", base_url: "https://api.deepseek.com" },
        "assistant", undefined, createMockModel({ text: "continued" }), undefined, undefined, undefined, undefined, undefined,
        undefined, undefined, session.id,
      );
      assert.match(String(messages[0]?.content), /Earlier goal and constraints remain active/);
      const retainedImage = messages.find((message) => Array.isArray(message.content)
        && message.content.some((part) => part.type === "image"));
      assert.ok(retainedImage, "the retained historical image must remain in model context");
      await result.text;
    });

    it("replaces a stale compaction checkpoint after a covered message is edited", async () => {
      const session = await service.createSession("user1");
      const messages = Array.from({ length: 5 }, (_, index) => [
        { role: "user" as const, content: `request ${index}: keep the learning goal, stable node identifiers and pending steps.`, ts: new Date(Date.UTC(2026, 0, index + 1)).toISOString() },
        { role: "assistant" as const, content: `response ${index}: we will preserve the agreed constraints for the next step.`, ts: new Date(Date.UTC(2026, 0, index + 1)).toISOString() },
      ]).flat();
      for (const message of messages) await service.appendMessage("user1", session.id, message);

      const before = await service.readSession("user1", session.id);
      assert.ok(before);
      const firstPlan = prepareCompaction(before.messages);
      assert.ok(firstPlan);
      const firstCheckpoint = createCompactionCheckpoint(firstPlan, "摘要：第一版", "mock-model");
      assert.equal(await service.storeCompactionCheckpoint("user1", session.id, firstCheckpoint, undefined), true);

      // Editing a covered message invalidates the stored checkpoint. The model
      // falls back to raw history, and a later /compact must be able to replace it.
      const covered = before.messages[0];
      assert.ok(covered);
      await service.appendOrUpdateMessage("user1", session.id, { ...covered, content: "corrected early request" });
      const edited = await service.readSession("user1", session.id);
      assert.ok(edited);
      assert.equal(projectCompactedHistory(edited.messages, edited.compaction).checkpointUsed, false);

      const freshPlan = prepareCompaction(edited.messages, edited.compaction);
      assert.ok(freshPlan, "a fresh plan must ignore the stale checkpoint");
      const replacement = createCompactionCheckpoint(freshPlan, "摘要：编辑后的第二版", "mock-model");
      assert.equal(
        await service.storeCompactionCheckpoint("user1", session.id, replacement, edited.compaction),
        true,
        "the stale checkpoint must be replaceable by a fresh valid plan",
      );
      const after = await service.readSession("user1", session.id);
      assert.ok(after);
      assert.equal(after.compaction?.summary, "摘要：编辑后的第二版");
      assert.equal(projectCompactedHistory(after.messages, after.compaction).checkpointUsed, true);
    });

    it("lazy backfill cannot overwrite a concurrently appended message", async () => {
      const userId = "user1";
      const sessionId = "s_legacy";
      const sessionFile = path.join(TEST_DIR, userId, "chat-sessions", `${sessionId}.json`);
      await fse.ensureDir(path.dirname(sessionFile));
      await fse.writeJson(sessionFile, {
        id: sessionId,
        created_at: "2026-01-01T00:00:00.000Z",
        messages: [{ role: "user", content: "legacy", ts: "2026-01-01T00:00:00.000Z" }],
      });

      type InternalWrite = {
        writeSessionFileAtomic: (uid: string, session: ChatSession, archived?: boolean) => Promise<void>;
      };
      const internal = service as unknown as InternalWrite;
      const original = internal.writeSessionFileAtomic.bind(service);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let markPaused!: () => void;
      const paused = new Promise<void>((resolve) => { markPaused = resolve; });
      let calls = 0;
      internal.writeSessionFileAtomic = async (uid, session, archived = false) => {
        calls += 1;
        if (calls === 1) {
          markPaused();
          await gate;
        }
        await original(uid, session, archived);
      };

      const reader = service.readSession(userId, sessionId);
      await paused;
      const appender = service.appendOrUpdateMessage(userId, sessionId, {
        role: "user",
        content: "after backfill",
        ts: "2026-02-01T00:00:00.000Z",
      });

      // Before the fix the append completes while the first backfill is paused (the
      // backfill holds no session lock); after the fix the append waits for the lock.
      // Give the pre-fix append a chance to land, then release the stale backfill write.
      const deadline = Date.now() + 500;
      while (Date.now() < deadline) {
        try {
          const onDisk = await fse.readJson(sessionFile) as { messages?: Array<{ content?: string }> };
          if (onDisk.messages?.some((message) => message.content === "after backfill")) {
            break;
          }
        } catch {
          // The append's atomic write may be in flight; retry until the deadline.
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      release();
      await Promise.all([reader, appender]);

      const finalSession = await service.readSession(userId, sessionId);
      assert.ok(finalSession);
      assert.ok(
        finalSession.messages.some((message) => message.content === "after backfill"),
        "a concurrently appended message must survive the lazy backfill",
      );
    });

    it("createSession creates session file and updates index", async () => {
      const session = await service.createSession("user1", { nodeId: "math", title: "数学学习" });

      assert.ok(session.id.startsWith("s_"));
      assert.equal(session.node_id, "math");
      assert.equal(session.title, "数学学习");
      assert.deepEqual(session.messages, []);

      // Verify index
      const index = await service.readIndex("user1");
      assert.equal(index.sessions.length, 1);
      assert.equal(index.active_session_id, session.id);
      assert.equal(index.sessions[0].node_id, "math");
    });

    it("readSession returns session data", async () => {
      const session = await service.createSession("user1");
      const loaded = await service.readSession("user1", session.id);
      assert.equal(loaded!.id, session.id);
    });

    it("readSession returns null for non-existent session", async () => {
      const loaded = await service.readSession("user1", "s_99991231_235959");
      assert.equal(loaded, null);
    });

    it("appendMessage adds message and updates index", async () => {
      const session = await service.createSession("user1");

      const msg = { role: "user" as const, content: "你好", ts: new Date().toISOString() };
      const updated = await service.appendMessage("user1", session.id, msg);

      assert.equal(updated!.messages.length, 1);
      assert.equal(updated!.messages[0].content, "你好");

      const index = await service.readIndex("user1");
      assert.equal(index.sessions[0].message_count, 1);
    });

    it("appendMessage returns null for non-existent session", async () => {
      const result = await service.appendMessage("user1", "s_99991231_235959", {
        role: "user",
        content: "test",
        ts: new Date().toISOString(),
      });
      assert.equal(result, null);
    });

    it("getActiveSession returns the active session", async () => {
      await service.createSession("user1", { title: "first" });
      const second = await service.createSession("user1", { title: "second" });

      const active = await service.getActiveSession("user1");
      assert.equal(active!.id, second.id);
      assert.equal(active!.title, "second");
    });

    it("getActiveSession returns null when no sessions", async () => {
      const active = await service.getActiveSession("user1");
      assert.equal(active, null);
    });

    it("setActiveSession switches the active session", async () => {
      const first = await service.createSession("user1", { title: "first" });
      await service.createSession("user1", { title: "second" });

      const ok = await service.setActiveSession("user1", first.id);
      assert.equal(ok, true);

      const active = await service.getActiveSession("user1");
      assert.equal(active!.id, first.id);
    });

    it("setActiveSession rejects archived session", async () => {
      const session = await service.createSession("user1");
      // Archive it
      await service.archiveSession("user1", session.id);

      const ok = await service.setActiveSession("user1", session.id);
      assert.equal(ok, false);
    });

    it("listSessions returns all session metadata", async () => {
      await service.createSession("user1", { title: "first" });
      await service.createSession("user1", { title: "second" });

      const list = await service.listSessions("user1");
      assert.equal(list.length, 2);
    });

    it("listSessions returns sessions sorted by updated_at desc", async () => {
      const first = await service.createSession("user1", { title: "first" });
      // Small delay to ensure different timestamps
      await new Promise((r) => setTimeout(r, 10));
      const second = await service.createSession("user1", { title: "second" });

      // Append a message to first to update its updated_at
      await service.appendMessage("user1", first.id, {
        role: "user",
        content: "update first",
        ts: new Date().toISOString(),
      });

      const list = await service.listSessions("user1");
      assert.equal(list.length, 2);
      // first should be on top since it was updated more recently
      assert.equal(list[0].id, first.id);
      assert.equal(list[1].id, second.id);
    });
  });

  describe("deleteSession", () => {
    it("deleteSession removes session file and index entry", async () => {
      const session = await service.createSession("user1", { title: "to-delete" });

      const ok = await service.deleteSession("user1", session.id);
      assert.equal(ok, true);

      // File should not exist
      const filePath = path.join(TEST_DIR, "user1", "chat-sessions", `${session.id}.json`);
      const exists = await fse.pathExists(filePath);
      assert.equal(exists, false);

      // Index should not contain the session
      const index = await service.readIndex("user1");
      assert.equal(index.sessions.length, 0);
    });

    it("deleteSession returns false for non-existent session", async () => {
      const ok = await service.deleteSession("user1", "s_99991231_235959");
      assert.equal(ok, false);
    });

    it("deleteSession switches active when deleting active session", async () => {
      const first = await service.createSession("user1", { title: "first" });
      const second = await service.createSession("user1", { title: "second" });

      // Second is active (most recently created)
      await service.deleteSession("user1", second.id);

      const index = await service.readIndex("user1");
      assert.equal(index.active_session_id, first.id);
    });

    it("deleteSession clears active_session_id when no other sessions", async () => {
      const session = await service.createSession("user1", { title: "only" });
      await service.deleteSession("user1", session.id);

      const index = await service.readIndex("user1");
      assert.equal(index.active_session_id, undefined);
    });

    it("deleteSession removes archived session from _archive dir", async () => {
      const session = await service.createSession("user1", { title: "archived" });
      await service.archiveSession("user1", session.id);

      const ok = await service.deleteSession("user1", session.id);
      assert.equal(ok, true);

      // Archive file should not exist
      const archivePath = path.join(TEST_DIR, "user1", "chat-sessions", "_archive", `${session.id}.json`);
      const exists = await fse.pathExists(archivePath);
      assert.equal(exists, false);

      const index = await service.readIndex("user1");
      assert.equal(index.sessions.length, 0);
    });
  });

  describe("archiving", () => {
    it("archiveSession moves session to _archive and marks archived", async () => {
      const session = await service.createSession("user1", { title: "to-archive" });

      const ok = await service.archiveSession("user1", session.id);
      assert.equal(ok, true);

      // File should exist in _archive
      const archivePath = path.join(TEST_DIR, "user1", "chat-sessions", "_archive", `${session.id}.json`);
      const exists = await fse.pathExists(archivePath);
      assert.equal(exists, true);

      // Index should be updated
      const index = await service.readIndex("user1");
      assert.equal(index.sessions[0].archived, true);
      assert.equal(index.active_session_id, undefined);
    });

    it("archiveSession returns false for already archived session", async () => {
      const session = await service.createSession("user1");
      await service.archiveSession("user1", session.id);
      const ok = await service.archiveSession("user1", session.id);
      assert.equal(ok, false);
    });

    it("auto-archive triggers when message count reaches threshold", async () => {
      const session = await service.createSession("user1", { title: "auto" });

      // Add 100 messages
      for (let i = 0; i < 100; i++) {
        await service.appendMessage("user1", session.id, {
          role: "user",
          content: `msg ${i}`,
          ts: new Date().toISOString(),
        });
      }

      // Session should be archived now
      const index = await service.readIndex("user1");
      assert.equal(index.sessions[0].archived, true);
    });

    it("archived session can still be read", async () => {
      const session = await service.createSession("user1");
      await service.appendMessage("user1", session.id, {
        role: "user",
        content: "test",
        ts: new Date().toISOString(),
      });
      await service.archiveSession("user1", session.id);

      // Should still be readable from archive
      const loaded = await service.readSession("user1", session.id);
      assert.equal(loaded!.id, session.id);
      assert.equal(loaded!.messages.length, 1);
    });
  });

  describe("updateSessionTitle", () => {
    it("updates title in both index and session file", async () => {
      const session = await service.createSession("user1");
      assert.equal(session.title, undefined);

      const ok = await service.updateSessionTitle("user1", session.id, "数学讨论");
      assert.equal(ok, true);

      const loaded = await service.readSession("user1", session.id);
      assert.equal(loaded!.title, "数学讨论");

      const index = await service.readIndex("user1");
      assert.equal(index.sessions[0].title, "数学讨论");
    });

    it("sets title_source to 'llm' by default", async () => {
      const session = await service.createSession("user1");

      const ok = await service.updateSessionTitle("user1", session.id, "自动标题");
      assert.equal(ok, true);

      const loaded = await service.readSession("user1", session.id);
      assert.equal(loaded!.title_source, "llm");

      const index = await service.readIndex("user1");
      assert.equal(index.sessions[0].title_source, "llm");
    });

    it("sets title_source to 'user' when source is 'user'", async () => {
      const session = await service.createSession("user1");

      const ok = await service.updateSessionTitle("user1", session.id, "用户标题", "user");
      assert.equal(ok, true);

      const loaded = await service.readSession("user1", session.id);
      assert.equal(loaded!.title_source, "user");

      const index = await service.readIndex("user1");
      assert.equal(index.sessions[0].title_source, "user");
    });

    it("blocks LLM write when title_source is 'user' (write guard)", async () => {
      const session = await service.createSession("user1");
      await service.updateSessionTitle("user1", session.id, "用户标题", "user");

      // LLM tries to overwrite — should be blocked
      const ok = await service.updateSessionTitle("user1", session.id, "LLM标题", "llm");
      assert.equal(ok, false);

      // User title should survive
      const loaded = await service.readSession("user1", session.id);
      assert.equal(loaded!.title, "用户标题");
      assert.equal(loaded!.title_source, "user");
    });

    it("allows LLM write when title_source is undefined (pre-migration data)", async () => {
      const session = await service.createSession("user1");
      // Simulate pre-migration data: title set but no title_source
      assert.equal(session.title_source, undefined);

      const ok = await service.updateSessionTitle("user1", session.id, "LLM标题", "llm");
      assert.equal(ok, true);

      const loaded = await service.readSession("user1", session.id);
      assert.equal(loaded!.title, "LLM标题");
      assert.equal(loaded!.title_source, "llm");
    });

    it("allows LLM write when title_source is 'llm' (regeneration)", async () => {
      const session = await service.createSession("user1");
      await service.updateSessionTitle("user1", session.id, "旧LLM标题", "llm");

      // LLM regenerates — should be allowed
      const ok = await service.updateSessionTitle("user1", session.id, "新LLM标题", "llm");
      assert.equal(ok, true);

      const loaded = await service.readSession("user1", session.id);
      assert.equal(loaded!.title, "新LLM标题");
      assert.equal(loaded!.title_source, "llm");
    });

    it("allows user write to overwrite any existing title_source", async () => {
      const session = await service.createSession("user1");
      await service.updateSessionTitle("user1", session.id, "LLM标题", "llm");

      // User edits — should always succeed
      const ok = await service.updateSessionTitle("user1", session.id, "用户标题", "user");
      assert.equal(ok, true);

      const loaded = await service.readSession("user1", session.id);
      assert.equal(loaded!.title, "用户标题");
      assert.equal(loaded!.title_source, "user");
    });

    it("returns false for non-existent session", async () => {
      const ok = await service.updateSessionTitle("user1", "s_99991231_235959", "title");
      assert.equal(ok, false);
    });

    it("updates title for archived session", async () => {
      const session = await service.createSession("user1");
      await service.archiveSession("user1", session.id);

      const ok = await service.updateSessionTitle("user1", session.id, "归档会话");
      assert.equal(ok, true);

      const loaded = await service.readSession("user1", session.id);
      assert.equal(loaded!.title, "归档会话");
    });
  });

  describe("generateSessionTitle", () => {
    const mockLlmConfig = {
      protocol: "openai" as const,
      provider: "mock",
      model: "mock-model",
      api_key: "test-key",
      base_url: "http://localhost:1234/v1",
    };

    it("generates title and persists it via updateSessionTitle", async () => {
      const session = await service.createSession("user1");

      const mockModel = createMockModel({ text: "分数学习讨论" });
      const title = await service.generateSessionTitle(
        "user1", session.id,
        "帮我学习分数", "分数是数学的基础概念...",
        mockLlmConfig, mockModel as any,
      );

      assert.equal(title, "分数学习讨论");

      const loaded = await service.readSession("user1", session.id);
      assert.equal(loaded!.title, "分数学习讨论");

      const index = await service.readIndex("user1");
      assert.equal(index.sessions[0].title, "分数学习讨论");
    });

    it("returns null when LLM returns empty text", async () => {
      const session = await service.createSession("user1");

      const mockModel = createMockModel({ text: "" });
      const title = await service.generateSessionTitle(
        "user1", session.id,
        "你好", "你好呀",
        mockLlmConfig, mockModel as any,
      );

      assert.equal(title, null);
    });

    it("returns null when LLM call fails", async () => {
      const session = await service.createSession("user1");

      const mockModel = createMockModel({ error: { type: "provider_error", message: "API failed" } });
      const title = await service.generateSessionTitle(
        "user1", session.id,
        "你好", "你好呀",
        mockLlmConfig, mockModel as any,
      );

      assert.equal(title, null);
    });

    it("trims and caps title at 30 characters", async () => {
      const session = await service.createSession("user1");

      const longTitle = "这是一个非常非常非常非常非常长的标题超过了三十个字符的限制";
      const mockModel = createMockModel({ text: `  ${longTitle}  ` });
      const title = await service.generateSessionTitle(
        "user1", session.id,
        "你好", "你好呀",
        mockLlmConfig, mockModel as any,
      );

      assert.ok(title!.length <= 30);
      assert.equal(title, title!.trim());
    });

    it("generates title from full conversation for sessions with >4 messages", async () => {
      const session = await service.createSession("user1");
      // Add 6 messages to make it a "long conversation"
      for (let i = 0; i < 3; i++) {
        await service.appendMessage("user1", session.id, {
          role: "user", content: `用户消息${i}`, ts: new Date().toISOString(),
        });
        await service.appendMessage("user1", session.id, {
          role: "assistant", content: `助手回复${i}`, ts: new Date().toISOString(),
        });
      }

      const mockModel = createMockModel({ text: "光学学习总结" });
      const title = await service.generateSessionTitle(
        "user1", session.id,
        "最新消息", "最新回复",
        mockLlmConfig, mockModel as any,
      );

      assert.equal(title, "光学学习总结");
      const loaded = await service.readSession("user1", session.id);
      assert.equal(loaded!.title, "光学学习总结");
    });

    it("returns null when reasoning model uses all tokens on thinking (empty text output)", async () => {
      const session = await service.createSession("user1");

      // Simulate a reasoning model that spends all output tokens on reasoning
      // and produces empty text — exactly what DeepSeek-V4-Flash does with
      // maxOutputTokens=50.
      const mockModel = createMockModel({
        text: "",
        usage: { outputTokens: 50, reasoningTokens: 50 },
      });
      const title = await service.generateSessionTitle(
        "user1", session.id,
        "你好", "你好呀",
        mockLlmConfig, mockModel as any,
      );

      assert.equal(title, null);
      // Session should still have no title
      const loaded = await service.readSession("user1", session.id);
      assert.equal(loaded!.title, undefined);
    });

    it("skips generation when title_source is 'user' (pre-check)", async () => {
      const session = await service.createSession("user1");
      await service.updateSessionTitle("user1", session.id, "用户标题", "user");

      const mockModel = createMockModel({ text: "LLM标题" });
      const title = await service.generateSessionTitle(
        "user1", session.id,
        "你好", "你好呀",
        mockLlmConfig, mockModel as any,
      );

      // Should return the existing user title, not the LLM-generated one
      assert.equal(title, "用户标题");

      // Verify LLM title was NOT persisted
      const loaded = await service.readSession("user1", session.id);
      assert.equal(loaded!.title, "用户标题");
      assert.equal(loaded!.title_source, "user");
    });

    it("persists title_source as 'llm' on generated title", async () => {
      const session = await service.createSession("user1");

      const mockModel = createMockModel({ text: "LLM自动标题" });
      await service.generateSessionTitle(
        "user1", session.id,
        "你好", "你好呀",
        mockLlmConfig, mockModel as any,
      );

      const loaded = await service.readSession("user1", session.id);
      assert.equal(loaded!.title_source, "llm");

      const index = await service.readIndex("user1");
      assert.equal(index.sessions[0].title_source, "llm");
    });
  });

  describe("legacy compatibility", () => {
    it("readHistory falls back to chat-history.json", async () => {
      const oldData = [
        { role: "user", content: "old message", ts: "2026-01-01T00:00:00.000Z" },
      ];
      await fse.ensureDir(path.join(TEST_DIR, "user1"));
      await fse.writeJson(path.join(TEST_DIR, "user1", "chat-history.json"), oldData, { spaces: 2 });

      const history = await service.readHistory("user1");
      assert.equal(history.length, 1);
      assert.equal(history[0].content, "old message");
    });

    it("readHistory returns active session messages when session exists", async () => {
      const session = await service.createSession("user1");
      await service.appendMessage("user1", session.id, {
        role: "user",
        content: "session msg",
        ts: new Date().toISOString(),
      });

      const history = await service.readHistory("user1");
      assert.equal(history.length, 1);
      assert.equal(history[0].content, "session msg");
    });

    it("chatStream returns a result with textStream", async () => {
      const { result, updatedHistory } = await service.chatStream(
        "user3",
        "你好",
        {
          provider: "deepseek",
          model: "deepseek-v4-flash",
          api_key: "test-key",
          base_url: "https://api.deepseek.com",
        },
        "你是一个助手",
        undefined,
        createMockModel({ text: "你好！" }),
      );

      assert.ok(result);
      assert.ok(result.textStream);
      assert.equal(await result.text, "你好！");
      assert.equal(updatedHistory.length, 1);
      assert.equal(updatedHistory[0].role, "user");
      assert.equal(updatedHistory[0].content, "你好");
      assert.ok(updatedHistory[0].ts);
    });

    it("chatStream passes abortSignal and timeoutMs to streamText", async () => {
      const controller = new AbortController();
      // Pre-abort the signal to verify it's respected
      controller.abort();

      const { result } = await service.chatStream(
        "user3",
        "你好",
        {
          provider: "deepseek",
          model: "deepseek-v4-flash",
          api_key: "test-key",
          base_url: "https://api.deepseek.com",
        },
        "你是一个助手",
        undefined,  // tools
        createMockModel({ text: "已取消" }),  // modelOverride
        undefined,  // maxSteps
        undefined,  // prepareStep
        undefined,  // onStepFinish
        controller.signal,   // abortSignal
        60_000,              // timeoutMs = 60s
      );

      // The stream should end (either with abort error or short-circuited)
      // because the signal is already aborted.
      // Collect textStream to verify it terminates without hanging.
      const chunks: string[] = [];
      try {
        for await (const chunk of result.textStream) {
          chunks.push(chunk);
        }
      } catch {
        // AbortError is expected when signal is pre-aborted
      }
      // No assertion on chunks content — the key is that it doesn't hang
    });

    it("chatStream strips tool_results from messages sent to the model", async () => {
      const session = await service.createSession("user1");
      await service.appendMessage("user1", session.id, {
        role: "assistant",
        content: "页面已创建",
        ts: new Date().toISOString(),
        tool_results: [
          {
            call_id: "c1",
            tool_name: "create_node",
            display: "已创建",
            status: "success",
          },
        ],
      });

      const { result, messages } = await service.chatStream(
        "user1",
        "再讲讲",
        {
          provider: "deepseek",
          model: "deepseek-v4-flash",
          api_key: "test-key",
          base_url: "https://api.deepseek.com",
        },
        "你是一个助手",
        undefined,
        createMockModel({ text: "继续解释" }),
      );

      assert.ok(messages.length >= 2, "history + new user message");
      for (const m of messages) {
        assert.ok(!("tool_results" in m), `model message must not carry tool_results, got keys: ${Object.keys(m)}`);
      }
      await result.text;
    });

    it("chatStream sends turn images as content parts + persists metas", async () => {
      const { saveImages } = await import("./attachment-service.js");
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      );
      const [meta] = await saveImages(TEST_DIR, "user3", [
        { mediaType: "image/png", data: new Uint8Array(png), name: "dot.png" },
      ]);
      const { result, messages, updatedHistory } = await service.chatStream(
        "user3",
        "看看这张图",
        {
          provider: "deepseek",
          model: "deepseek-v4-flash",
          api_key: "test-key",
          base_url: "https://api.deepseek.com",
        },
        "你是一个助手",
        undefined,
        createMockModel({ text: "图片内容说明" }),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        [{ meta, data: new Uint8Array(png) }],
      );
      const last = messages[messages.length - 1];
      assert.ok(Array.isArray(last.content), "image turn must use parts content");
      assert.equal(last.content[0].type, "text");
      assert.equal((last.content[0] as { text: string }).text, "看看这张图");
      assert.equal(last.content[1].type, "image");
      assert.equal((last.content[1] as { mediaType: string }).mediaType, "image/png");
      const persisted = updatedHistory[updatedHistory.length - 1];
      assert.equal(persisted.images?.length, 1);
      assert.equal(persisted.images?.[0].id, meta.id);
      await result.text;
    });

    it("chatStream rejects images when vision === false", async () => {
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      );
      await assert.rejects(
        service.chatStream(
          "user3",
          "看图",
          {
            provider: "deepseek",
            model: "deepseek-v4-flash",
            api_key: "test-key",
            base_url: "https://api.deepseek.com",
            vision: false,
          } as never,
          "你是一个助手",
          undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
          [{ meta: { id: "att_0000000000000000", mediaType: "image/png", bytes: png.length }, data: new Uint8Array(png) }],
        ),
        /未开启图片支持/,
      );
    });

    it("chatStream replays history images from disk, degrades missing ones", async () => {
      const { saveImages } = await import("./attachment-service.js");
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      );
      const [meta] = await saveImages(TEST_DIR, "user1", [
        { mediaType: "image/png", data: new Uint8Array(png) },
      ]);
      const session = await service.createSession("user1");
      await service.appendMessage("user1", session.id, {
        role: "user",
        content: "第一张",
        ts: new Date().toISOString(),
        images: [meta],
      });
      await service.appendMessage("user1", session.id, {
        role: "user",
        content: "丢图",
        ts: new Date().toISOString(),
        images: [{ id: "att_ffffffffffffffff", mediaType: "image/png", bytes: 10 }],
      });

      const { result, messages } = await service.chatStream(
        "user1",
        "继续",
        {
          provider: "deepseek",
          model: "deepseek-v4-flash",
          api_key: "test-key",
          base_url: "https://api.deepseek.com",
        },
        "你是一个助手",
        undefined,
        createMockModel({ text: "继续" }),
      );
      const replayed = messages.find((m) => m.content !== "继续" && Array.isArray(m.content));
      assert.ok(replayed, "history image must replay as parts");
      const parts = replayed.content as Array<{ type: string }>;
      assert.ok(parts.some((p) => p.type === "image"), "replayed parts contain the image");
      const degraded = messages.find((m) =>
        Array.isArray(m.content) &&
        m.content.some((p) => p.type === "text" && (p as { text: string }).text.includes("已丢失")),
      );
      assert.ok(degraded, "missing attachment degrades to placeholder text");
      await result.text;
    });

    it("appendMessage round-trips tool_results", async () => {
      const session = await service.createSession("user1");
      await service.appendMessage("user1", session.id, {
        role: "assistant",
        content: "好了",
        ts: new Date().toISOString(),
        tool_results: [
          {
            call_id: "c9",
            tool_name: "get_node",
            display: "已读取",
            link: "/api/pages/user1/math/math.html",
            status: "success",
            duration_ms: 5,
          },
        ],
      });

      const loaded = await service.readSession("user1", session.id);
      const assistant = loaded!.messages.find((m) => m.role === "assistant");
      assert.equal(assistant!.tool_results!.length, 1);
      assert.equal(assistant!.tool_results![0].link, "/api/pages/user1/math/math.html");
    });
  });
});
