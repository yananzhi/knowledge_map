/**
 * Tests for POST /api/chat/:userId/sessions (create session).
 *
 * Uses Fastify inject pattern (no real HTTP) with a temp data directory.
 *
 * Regression guard for: when no request body is sent (e.g. frontend sends
 * POST without body because node_id is optional and empty), req.body is
 * undefined and the handler crashed with:
 *   TypeError: Cannot read properties of undefined (reading 'node_id')
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import Fastify from "fastify";
import cors from "@fastify/cors";
import { chatRoutes } from "./chat.js";
import {
  ChatService,
  getChatRevision,
  resetChatRevisions,
} from "../services/chat-service.js";
import { activeTurnRegistry } from "../services/debug/active-turn-registry.js";
import { sessionTurnRegistry } from "../services/concurrency/session-turn-registry.js";

const TEST_DIR = path.join(process.cwd(), "data-test-chat-session-routes");

describe("Chat Session Routes", () => {
  let app: Awaited<ReturnType<typeof Fastify>>;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);

    const { config } = await import("../config.js");
    const origDataDir = config.dataDir;
    (config as any).dataDir = TEST_DIR;

    app = Fastify({ logger: false });
    app.register(cors, { origin: true });
    await app.register(chatRoutes);
    await app.ready();

    (app as any)._origDataDir = origDataDir;
  });

  afterEach(async () => {
    const { config } = await import("../config.js");
    (config as any).dataDir = (app as any)._origDataDir;

    await app.close();
    await removeDirWithRetry(TEST_DIR);
    resetChatRevisions();
    activeTurnRegistry.clear();
    sessionTurnRegistry.clear();
  });

  describe("POST /api/chat/:userId/sessions/:sessionId/compact", () => {
    it("returns a conflict while another session turn owns the lease", async () => {
      const session = await new ChatService(TEST_DIR).createSession("user1");
      const lease = sessionTurnRegistry.tryClaim("user1", session.id);
      assert.ok(lease);
      try {
        const res = await app.inject({
          method: "POST",
          url: `/api/chat/user1/sessions/${session.id}/compact`,
        });
        assert.equal(res.statusCode, 409);
        assert.equal(res.json().error, "session-busy");
      } finally {
        lease.release();
      }
    });

    it("returns not-found for a session outside this map scope", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/chat/user1/sessions/missing-session/compact",
      });
      assert.equal(res.statusCode, 404);
      assert.equal(res.json().error, "session-not-found");
    });
  });

  describe("GET /api/chat/:userId/revision", () => {
    it("R1: 返回当前 chat revision（无写时为 0）", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/api/chat/user1/revision",
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().revision, 0);
    });

    it("R1b: session 写入后 revision 增长", async () => {
      const service = new ChatService(TEST_DIR);
      const session = await service.createSession("user1");
      await service.appendMessage("user1", session.id, {
        role: "user", content: "hi", ts: new Date().toISOString(),
      });

      const res = await app.inject({
        method: "GET",
        url: "/api/chat/user1/revision",
      });
      assert.ok(res.json().revision >= 1, "append 后 revision 应 ≥ 1");
    });
  });

  describe("GET /api/chat/:userId/sessions/:sessionId/turn", () => {
    it("R2: 无活跃 turn → idle", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/api/chat/user1/sessions/s_unknown/turn",
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().status, "idle");
    });

    it("R3: 有排队中的 turn → queued", async () => {
      activeTurnRegistry.register({
        userId: "user1",
        sessionId: "s_queued",
        controller: new AbortController(),
      });
      const res = await app.inject({
        method: "GET",
        url: "/api/chat/user1/sessions/s_queued/turn",
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().status, "queued");
    });

    it("R4: markRunning 后 → running", async () => {
      const entry = activeTurnRegistry.register({
        userId: "user1",
        sessionId: "s_running",
        controller: new AbortController(),
      });
      entry.markRunning();
      const res = await app.inject({
        method: "GET",
        url: "/api/chat/user1/sessions/s_running/turn",
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().status, "running");
    });
  });

  describe("POST /api/chat/:userId/sessions", () => {
    it("creates session with node_id in body", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/chat/user1/sessions",
        payload: { node_id: "math-fraction" },
      });

      assert.equal(res.statusCode, 200, `Expected 200, got ${res.statusCode}: ${res.body}`);
      const body = res.json();
      assert.ok(body.session, "Should return session object");
      assert.equal(body.session.node_id, "math-fraction");
      assert.ok(body.session.id, "Session should have an id");
    });

    it("creates session with title in body", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/chat/user1/sessions",
        payload: { title: "Test Session" },
      });

      assert.equal(res.statusCode, 200, `Expected 200, got ${res.statusCode}: ${res.body}`);
      const body = res.json();
      assert.equal(body.session.title, "Test Session");
    });

    it("creates session with both node_id and title", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/chat/user1/sessions",
        payload: { node_id: "math-fraction", title: "Fraction Chat" },
      });

      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.session.node_id, "math-fraction");
      assert.equal(body.session.title, "Fraction Chat");
    });

    it("creates session with empty body (no node_id, no title)", async () => {
      // This was the bug: when frontend sends POST without body (because
      // node_id is optional and empty), req.body is undefined and the
      // handler crashed with TypeError.
      const res = await app.inject({
        method: "POST",
        url: "/api/chat/user1/sessions",
        payload: {},
      });

      assert.equal(res.statusCode, 200, `Expected 200, got ${res.statusCode}: ${res.body}`);
      const body = res.json();
      assert.ok(body.session, "Should return session object");
      assert.ok(body.session.id, "Session should have an id");
      assert.equal(body.session.node_id, undefined);
      assert.equal(body.session.title, undefined);
    });

    it("creates session with no payload at all", async () => {
      // Even more minimal: no payload property at all, simulating a fetch
      // POST with no body (Content-Length: 0).
      const res = await app.inject({
        method: "POST",
        url: "/api/chat/user1/sessions",
      });

      assert.equal(res.statusCode, 200, `Expected 200, got ${res.statusCode}: ${res.body}`);
      const body = res.json();
      assert.ok(body.session, "Should return session object");
      assert.ok(body.session.id, "Session should have an id");
    });
  });
});
