/**
 * 路由层：地图范围内的普通聊天（未带 noteTarget）也要装配笔记工具，
 * 让 agent 能自己选择父节点并调用 create_note 新建 Markdown 笔记。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import { removeDirWithRetry } from "../_test-utils.js";
import { registerChatSendRoute } from "./chat-send-routes.js";
import { registerMapScopeHook, rewriteExplicitMapRequest } from "./request-scope.js";
import { MapService } from "../services/map-service.js";
import { ConfigService } from "../services/config-service.js";
import { ChatService } from "../services/chat-service.js";
import { GitStateService } from "../services/git-state-service.js";
import { ReplayLogService } from "../services/replay-log-service.js";
import { activeTurnRegistry } from "../services/debug/active-turn-registry.js";
import { createTwoMapsV1, FIXTURE_MAP_A, FIXTURE_USER } from "../test-cases/_fixtures/multi-map/fixtures.js";

const TEST_DIR = path.join(process.cwd(), "data-test-chat-note-tools");
const MOCK_PORT = 18559;
const MOCK_BASE_URL = `http://localhost:${MOCK_PORT}/v1`;

function createMockOpenAIServer(port: number): Promise<{ server: http.Server; toolNames: () => string[] }> {
  return new Promise((resolve) => {
    const receivedToolNames: string[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk.toString(); });
      req.on("end", () => {
        try {
          const parsed = JSON.parse(body) as { tools?: Array<{ function?: { name?: string } }> };
          for (const tool of parsed.tools ?? []) {
            if (tool.function?.name) receivedToolNames.push(tool.function.name);
          }
        } catch { /* ignore non-chat bodies */ }
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
        const chunk = (content: string, finish: string | null) =>
          JSON.stringify({
            id: "note-tools-test", object: "chat.completion.chunk", created: 1, model: "mock",
            choices: [{ index: 0, delta: { content }, finish_reason: finish }],
          });
        res.write(`data: ${chunk("好的", null)}\n\n`);
        res.write(`data: ${chunk("", "stop")}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });
    server.listen(port, () => resolve({ server, toolNames: () => [...receivedToolNames] }));
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

describe("Chat Send 路由 — 地图聊天自动装配笔记工具", () => {
  let app: FastifyInstance;
  let mockServer: http.Server;
  let getToolNames: () => string[];

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    const mock = await createMockOpenAIServer(MOCK_PORT);
    mockServer = mock.server;
    getToolNames = mock.toolNames;
    activeTurnRegistry.clear();

    const fixture = await createTwoMapsV1(TEST_DIR);
    const configService = new ConfigService(fixture.spaceRoot);
    await configService.addLLMConfig("settings", "mock-llm", {
      protocol: "openai", provider: "mock", model: "mock-model",
      api_key: "test-key", base_url: MOCK_BASE_URL,
    });
    await configService.setActiveLLM("settings", "mock-llm");

    app = Fastify({ logger: false, rewriteUrl: rewriteExplicitMapRequest });
    app.register(cors, { origin: true });
    await registerMapScopeHook(app, TEST_DIR);
    app.decorate("mapService", new MapService(TEST_DIR));
    registerChatSendRoute(app, {
      chatService: new ChatService(TEST_DIR),
      configService: new ConfigService(TEST_DIR),
      gitStateService: new GitStateService(TEST_DIR),
      replayLogService: new ReplayLogService(TEST_DIR),
      mapService: new MapService(TEST_DIR),
    });
    await app.ready();
  });

  afterEach(async () => {
    await closeServer(mockServer);
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  it("exposes create_note to the agent without a noteTarget", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/users/${FIXTURE_USER}/maps/${FIXTURE_MAP_A}/chat`,
      payload: { message: "帮我在函数下新建一篇 Markdown 笔记" },
    });
    assert.equal(res.statusCode, 200, res.body.slice(0, 300));
    assert.ok(
      getToolNames().includes("create_note"),
      `地图聊天应把 create_note 交给模型，实际工具: ${getToolNames().join(", ")}`,
    );
    assert.equal(getToolNames().includes("propose_note_create"), false);
  });
});
