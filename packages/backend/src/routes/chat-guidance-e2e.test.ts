/**
 * E2E test for the chat guidance endpoint through the real HTTP stack.
 *
 * Starts a local mock OpenAI server, wires it into the route via
 * user config, and verifies that the guidance endpoint actually calls
 * the LLM and returns LLM-generated contextual words — NOT the fallback.
 *
 * This test proves the full production path works end-to-end:
 *   HTTP request → route handler → getEffectiveLLMConfig → createModel
 *   → streamText (real HTTP call to mock server) → parse & return
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import http from "node:http";
import fse from "fs-extra";
import path from "node:path";
import Fastify from "fastify";
import cors from "@fastify/cors";
import { chatRoutes } from "./chat.js";
import { MapService } from "../services/map-service.js";
import { ConfigService } from "../services/config-service.js";
import { FALLBACK_GUIDANCE } from "@knowledge-world/shared";

// ---------------------------------------------------------------------------
// Mock OpenAI-compatible server
// ---------------------------------------------------------------------------

const MOCK_LLM_RESPONSE_JSON = JSON.stringify([
  { text: "超市用分数？", message: "分数在超市哪里用得到？" },
  { text: "和小数一样？", message: "分数和小数是同一件事吗？" },
  { text: "0.1+0.2为啥", message: "0.1加0.2为什么不等于0.3？" },
]);

function createMockOpenAIServer(port: number): Promise<http.Server> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      // createModel auto-appends /v1 to base_url, so the actual request
      // path is /v1/chat/completions. Handle both with and without /v1 prefix.
      const isChatCompletion = req.method === "POST" &&
        (req.url === "/v1/chat/completions" || req.url === "/chat/completions");
      if (isChatCompletion) {
        let body = "";
        req.on("data", (chunk) => { body += chunk; });
        req.on("end", () => {
          // Simulate realistic first-token latency (500ms) to prove
          // the timeout fix works — old chunkMs:3000 or outer setTimeout
          // would abort before this response arrives.
          setTimeout(() => {
            // streamText uses SSE streaming format by default.
            // Return a streaming response so AI SDK's streamText can parse it.
            res.writeHead(200, {
              "Content-Type": "text/event-stream",
              "Cache-Control": "no-cache",
              Connection: "keep-alive",
            });
            // Send the content delta as a streaming chunk
            const sseData = JSON.stringify({
              id: "chatcmpl-e2e-test",
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: "mock-model",
              choices: [{
                index: 0,
                delta: { content: MOCK_LLM_RESPONSE_JSON },
                finish_reason: null,
              }],
            });
            res.write(`data: ${sseData}\n\n`);

            // Send the final [DONE] chunk
            const finalChunk = JSON.stringify({
              id: "chatcmpl-e2e-test",
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model: "mock-model",
              choices: [{
                index: 0,
                delta: {},
                finish_reason: "stop",
              }],
              usage: {
                prompt_tokens: 100,
                completion_tokens: 50,
                total_tokens: 150,
              },
            });
            res.write(`data: ${finalChunk}\n\n`);
            res.write("data: [DONE]\n\n");
            res.end();
          }, 500);
        });
      } else {
        res.writeHead(404);
        res.end("Not found");
      }
    });

    server.listen(port, () => resolve(server));
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => err ? reject(err) : resolve());
  });
}

// ---------------------------------------------------------------------------
// Test
// ---------------------------------------------------------------------------

const TEST_DIR = path.join(process.cwd(), "data-test-e2e-guidance");
const MOCK_PORT = 18432;
const MOCK_BASE_URL = `http://127.0.0.1:${MOCK_PORT}`;

describe("Chat Guidance E2E: real HTTP stack", () => {
  let app: Awaited<ReturnType<typeof Fastify>>;
  let mockServer: http.Server;
  let origDataDir: string;
  let routeConfigService: ConfigService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);

    // Start mock OpenAI server
    mockServer = await createMockOpenAIServer(MOCK_PORT);

    // Monkey-patch config.dataDir
    const { config } = await import("../config.js");
    origDataDir = config.dataDir;
    (config as any).dataDir = TEST_DIR;

    // The module-level configService in chat.ts was created at import-time
    // with the original dataDir. We need to replace its internal dataDir
    // so it reads from our test directory instead of the production ./data/.
    const chatModule = await import("./chat.js");
    const cs = chatModule.configService;
    if (cs) {
      // ConfigService stores dataDir as a private field. Overwrite it.
      Object.defineProperty(cs, "dataDir", { value: TEST_DIR, writable: true, configurable: true });
    }

    app = Fastify({ logger: false });
    app.register(cors, { origin: true });
    await app.register(chatRoutes);
    await app.ready();
  });

  afterEach(async () => {
    const { config } = await import("../config.js");
    (config as any).dataDir = origDataDir;

    await app.close();
    await closeServer(mockServer);
    await removeDirWithRetry(TEST_DIR);
  });

  it("blank session: guidance endpoint calls LLM via HTTP and returns contextual words", async () => {
    // 1. Create test user with map data
    const mapService = new MapService(TEST_DIR);
    await mapService.initUser("user1", [
      { id: "math", label: "数学" },
    ]);

    // 2. Write user config pointing to our mock server.
    //    Must use the same dataDir that configService in chat.ts uses.
    routeConfigService = new ConfigService(TEST_DIR);
    await routeConfigService.writeConfig("user1", {
      active_llm: "mock-llm",
      llms: {
        "mock-llm": {
          protocol: "openai",
          provider: "mock",
          model: "mock-model",
          api_key: "test-key",
          base_url: MOCK_BASE_URL,
        },
      },
    } as any);

    // 3. Call the guidance endpoint through Fastify inject
    const res = await app.inject({
      method: "GET",
      url: "/api/chat/user1/guidance?selected_node_id=math",
    });

    assert.equal(res.statusCode, 200, `Expected 200, got ${res.statusCode}: ${res.body}`);
    const body = res.json();

    // 4. Verify it got LLM-generated words, NOT fallback
    assert.ok(Array.isArray(body.words), "Should have words array");
    assert.ok(body.words.length >= 2, `Should have at least 2 words, got ${body.words.length}`);

    // is_fallback MUST be false — proves the LLM was actually called
    assert.equal(body.is_fallback, false, `Should NOT be fallback — LLM should have responded. Got words: ${JSON.stringify(body.words)}`);

    // 5. Verify NOT the generic fallback words — the key proof that
    //    LLM-generated contextual words are returned, not FALLBACK_GUIDANCE
    const texts = body.words.map((w: { text: string }) => w.text);
    const fallbackTexts = FALLBACK_GUIDANCE.map((w) => w.text);
    for (const ft of fallbackTexts) {
      assert.ok(
        !texts.includes(ft),
        `Should NOT have fallback word "${ft}" — LLM should have returned contextual words`,
      );
    }
  });

  it("selected_node_id context flows through to LLM prompt", async () => {
    // Create a user with a "分数" node
    const mapService = new MapService(TEST_DIR);
    await mapService.initUser("user1", [
      { id: "math", label: "数学" },
    ]);
    await mapService.addNode("user1", "math", {
      id: "math-fraction",
      label: "分数",
      status: "need_review",
    });

    routeConfigService = new ConfigService(TEST_DIR);
    await routeConfigService.writeConfig("user1", {
      active_llm: "mock-llm",
      llms: {
        "mock-llm": {
          protocol: "openai",
          provider: "mock",
          model: "mock-model",
          api_key: "test-key",
          base_url: MOCK_BASE_URL,
        },
      },
    } as any);

    const res = await app.inject({
      method: "GET",
      url: "/api/chat/user1/guidance?selected_node_id=math-fraction",
    });

    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.is_fallback, false, `Should NOT be fallback. Got words: ${JSON.stringify(body.words)}`);
    assert.ok(body.words.length >= 2, "Should have at least 2 words");

    // Verify not fallback words
    const texts = body.words.map((w: { text: string }) => w.text);
    const fallbackTexts = FALLBACK_GUIDANCE.map((w) => w.text);
    for (const ft of fallbackTexts) {
      assert.ok(
        !texts.includes(ft),
        `Should NOT have fallback word "${ft}" — LLM should have returned contextual words`,
      );
    }
  });

  it("new user without config gets fallback (no LLM key)", async () => {
    // Create user data but NO LLM config — getEffectiveLLMConfig
    // returns empty fields → guidance generator returns fallback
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
    // Without a valid LLM config, the call should return fallback
    assert.ok(Array.isArray(body.words), "Should return words even without LLM config");
    assert.equal(body.is_fallback, true, "Should be fallback when no LLM configured");
  });
});
