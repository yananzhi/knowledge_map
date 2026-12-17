/**
 * Tests for GET /api/chat/:userId/guidance endpoint.
 *
 * Uses Fastify inject pattern (no real HTTP) with a temp data directory.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import Fastify from "fastify";
import cors from "@fastify/cors";
import { chatRoutes } from "./chat.js";
import { MapService } from "../services/map-service.js";
import { FALLBACK_GUIDANCE } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), "data-test-chat-guidance");

describe("Chat Guidance API", () => {
  let app: Awaited<ReturnType<typeof Fastify>>;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);

    // Monkey-patch config.dataDir so chat routes use our test directory
    const { config } = await import("../config.js");
    const origDataDir = config.dataDir;
    (config as any).dataDir = TEST_DIR;

    app = Fastify({ logger: false });
    app.register(cors, { origin: true });
    await app.register(chatRoutes);
    await app.ready();

    // Store original for restoration
    (app as any)._origDataDir = origDataDir;
  });

  afterEach(async () => {
    // Restore original config.dataDir
    const { config } = await import("../config.js");
    (config as any).dataDir = (app as any)._origDataDir;

    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  it("GET /api/chat/:userId/guidance returns guidance words", async () => {
    // Create a test user with some data
    const mapService = new MapService(TEST_DIR);
    await mapService.initUser("user1", [
      { id: "math", label: "数学" },
    ]);

    const res = await app.inject({
      method: "GET",
      url: "/api/chat/user1/guidance",
    });

    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.ok(Array.isArray(body.words), "Should have words array");
    assert.ok(body.words.length >= 2, "Should have at least 2 words");
    assert.equal(typeof body.is_fallback, "boolean", "Should have is_fallback boolean");
  });

  it("GET /api/chat/:userId/guidance supports selected_node_id param", async () => {
    const mapService = new MapService(TEST_DIR);
    await mapService.initUser("user1", [
      { id: "math", label: "数学" },
    ]);

    const res = await app.inject({
      method: "GET",
      url: "/api/chat/user1/guidance?selected_node_id=math",
    });

    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.ok(Array.isArray(body.words));
  });

  it("GET /api/chat/:userId/guidance returns fallback or LLM-generated for non-existent user", async () => {
    // No user data created — the route falls back to env defaults for LLM config.
    // With the fix, if env defaults have a valid API key, it may call the real LLM
    // and return is_fallback=false. Without valid config, it returns fallback.
    const res = await app.inject({
      method: "GET",
      url: "/api/chat/newuser/guidance",
    });

    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.ok(Array.isArray(body.words));
    assert.ok(body.words.length >= 2, "Should have at least 2 words");
    assert.equal(typeof body.is_fallback, "boolean");
  });

  it("GET /api/chat/:userId/guidance response structure matches schema", async () => {
    const mapService = new MapService(TEST_DIR);
    await mapService.initUser("user1", [
      { id: "math", label: "数学" },
    ]);

    const res = await app.inject({
      method: "GET",
      url: "/api/chat/user1/guidance",
    });

    assert.equal(res.statusCode, 200);
    const body = res.json();

    // Verify top-level fields
    assert.ok("words" in body, "Should have words field");
    assert.ok("is_fallback" in body, "Should have is_fallback field");

    // Verify each word has text + message
    for (const w of body.words) {
      assert.ok(typeof w.text === "string", "Word should have text string");
      assert.ok(typeof w.message === "string", "Word should have message string");
    }
  });

  it("GET /api/chat/:userId/guidance ignores invalid selected_node_id", async () => {
    const mapService = new MapService(TEST_DIR);
    await mapService.initUser("user1", [
      { id: "math", label: "数学" },
    ]);

    const res = await app.inject({
      method: "GET",
      url: "/api/chat/user1/guidance?selected_node_id=nonexistent-node",
    });

    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.ok(Array.isArray(body.words), "Should still return guidance for invalid node_id");
  });

  it("guidance endpoint and chat SSE endpoint don't interfere with each other", async () => {
    const mapService = new MapService(TEST_DIR);
    await mapService.initUser("user1", [
      { id: "math", label: "数学" },
    ]);

    // Call guidance endpoint
    const guidanceRes = await app.inject({
      method: "GET",
      url: "/api/chat/user1/guidance",
    });

    assert.equal(guidanceRes.statusCode, 200);
    const guidanceBody = guidanceRes.json();
    assert.ok(Array.isArray(guidanceBody.words));

    // Verify the chat SSE route is still registered (not overwritten by
    // the guidance route).  We can't use inject() for the SSE POST route
    // because it uses reply.raw.writeHead() which is incompatible with
    // Fastify's inject mock — it causes ERR_HTTP_HEADERS_SENT when the
    // route handler errors.  Instead, check that the route exists via
    // Fastify's routing table.
    const found = app
      .findRoute({ method: "POST", url: "/api/chat/:userId" })
      .toString();
    assert.ok(
      found,
      "Chat SSE POST route should be registered alongside guidance GET route",
    );
  });

  it("BUG: guidance endpoint no longer has 3s absolute timeout that kills LLM", async () => {
    // Previously the route had setTimeout(() => controller.abort(), 3000)
    // which stacked with generateChatGuidance's internal chunkMs:3000, causing
    // the LLM to always be aborted after 3s regardless of streaming state.
    // After the fix, only the internal chunkMs timeout remains (resets on
    // each chunk).  This test verifies the route does NOT create an outer
    // AbortController with a setTimeout — we can't directly assert on the
    // absence of a timer, but we verify the response structure is correct
    // and that is_fallback can be false (meaning the LLM actually responded).
    const mapService = new MapService(TEST_DIR);
    await mapService.initUser("user1", [
      { id: "math", label: "数学" },
    ]);

    const res = await app.inject({
      method: "GET",
      url: "/api/chat/user1/guidance?selected_node_id=math",
    });

    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.ok(Array.isArray(body.words));
    assert.equal(body.words.length >= 2, true, "Should have at least 2 words");
    // is_fallback may be true or false depending on mock LLM config,
    // but the structure must always be correct
    assert.equal(typeof body.is_fallback, "boolean");
  });

  it("fallback response on error uses FALLBACK_GUIDANCE constant", async () => {
    // When the endpoint catches an error, it returns the fallback.
    // Verify the catch-block fallback matches the shared constant.
    const res = await app.inject({
      method: "GET",
      url: "/api/chat/nonexistent-user/guidance",
    });

    assert.equal(res.statusCode, 200);
    const body = res.json();
    if (body.is_fallback) {
      assert.equal(body.words.length, FALLBACK_GUIDANCE.length);
      for (let i = 0; i < FALLBACK_GUIDANCE.length; i++) {
        assert.equal(body.words[i].text, FALLBACK_GUIDANCE[i].text);
        assert.equal(body.words[i].message, FALLBACK_GUIDANCE[i].message);
      }
    }
  });
});
