import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { registerChatSessionRoutes } from "./chat-session-routes.js";
import { ChatService } from "../services/chat-service.js";
import { ConfigService } from "../services/config-service.js";
import { MapService } from "../services/map-service.js";
import { GitStateService } from "../services/git-state-service.js";
import { sessionTurnRegistry } from "../services/concurrency/session-turn-registry.js";
import { removeDirWithRetry } from "../_test-utils.js";

async function fixture(run: (ctx: { app: ReturnType<typeof Fastify>; chat: ChatService; map: MapService; sessionId: string }) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "kw-manual-compact-"));
  const app = Fastify({ logger: false });
  const chat = new ChatService(dir);
  const config = new ConfigService(dir);
  const map = new MapService(dir);
  app.decorate("mapService", map);
  registerChatSessionRoutes(app, { chatService: chat, configService: config, gitStateService: new GitStateService(dir) });
  try {
    const connection = await config.addConnection("test-user", { name: "test", protocol: "openai", provider: "test", base_url: "https://example.invalid/v1", api_key: "test", default_model: "deepseek-v4.1-flash", models: [{ model: "deepseek-v4.1-flash", max_tokens: 8192, thinking_effort: "high" }] });
    await config.setActiveConnection("test-user", connection);
    const session = await chat.createSession("test-user");
    for (let i = 0; i < 4; i++) {
      for (const role of ["user", "assistant"] as const) {
        await chat.appendMessage("test-user", session.id, { id: `${role}${i}`, role, content: `${role} ${i}: ${"historical confirmed facts ".repeat(50)}`, ts: "2026-12-25T00:00:00.000Z" });
      }
    }
    await app.ready();
    await run({ app, chat, map, sessionId: session.id });
  } finally {
    await app.close();
    await removeDirWithRetry(dir);
    sessionTurnRegistry.clear();
  }
}

function response(text: string, finishReason = "stop"): Response {
  return new Response(JSON.stringify({ id: "summary", object: "chat.completion", created: 1, model: "deepseek-v4.1-flash", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: finishReason }], usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020 } }), { headers: { "content-type": "application/json" } });
}

describe("manual compaction shared generation", () => {
  it("generates outside the map lock, preserves appended tail, and passes cancellation into publication", () => fixture(async ({ app, chat, map, sessionId }) => {
    const before = await chat.readSession("test-user", sessionId);
    const publish = mock.method(chat, "storeCompactionCheckpoint");
    const fetchMock = mock.method(globalThis, "fetch", async () => {
      assert.equal(map.getLockHolder("test-user"), null);
      await chat.appendMessage("test-user", sessionId, { id: "new-tail", role: "user", content: "new tail", ts: "2026-12-25T00:00:00.000Z" });
      return response("Preserved early facts.");
    });
    try {
      const result = await app.inject({ method: "POST", url: `/api/chat/test-user/sessions/${sessionId}/compact` });
      assert.equal(result.statusCode, 200, result.body);
      const after = await chat.readSession("test-user", sessionId);
      assert.equal(after?.compaction?.covered_through_message_id, "assistant1");
      assert.deepEqual(after?.messages.slice(0, 8), before?.messages);
      assert.equal(after?.messages.at(-1)?.id, "new-tail");
      assert.equal(publish.mock.callCount(), 1);
      assert.ok(publish.mock.calls[0]?.arguments[4] instanceof AbortSignal);
      assert.equal(fetchMock.mock.callCount(), 1);
    } finally {
      fetchMock.mock.restore();
      publish.mock.restore();
    }
  }));

  for (const [name, text, finishReason] of [["empty", "", "stop"], ["non-reducing", "x".repeat(8000), "stop"], ["truncated", "partial summary", "length"], ["provider failure", "failed", "error"]] as const) {
    it(`keeps the previous session unchanged after a ${name} summary`, () => fixture(async ({ app, chat, sessionId }) => {
      const before = await chat.readSession("test-user", sessionId);
      const fetchMock = mock.method(globalThis, "fetch", async () => response(text, finishReason));
      try {
        const result = await app.inject({ method: "POST", url: `/api/chat/test-user/sessions/${sessionId}/compact` });
        assert.equal(result.statusCode, 502, result.body);
        assert.deepEqual(await chat.readSession("test-user", sessionId), before);
        assert.equal(fetchMock.mock.callCount(), 1);
        const lease = sessionTurnRegistry.tryClaim("test-user", sessionId);
        assert.ok(lease, "failed compaction must release its turn lease");
        lease.release();
      } finally {
        fetchMock.mock.restore();
      }
    }));
  }
});
