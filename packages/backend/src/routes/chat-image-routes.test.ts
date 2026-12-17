/**
 * 聊天图片路由测试（2026-09-28 chat images）。
 *
 *  T1 非图片字节 → 400（附件零落盘、会话零副作用）
 *  T2 9 张图 → 400（配额门）
 *  T3 有效 PNG 走完全流程：SSE done → 用户消息落盘带 images 元信息 →
 *     GET /api/chat/:userId/attachments/:id 回显字节一致
 *  T4 未知附件 id → 404
 *
 * 复用 chat-abort 的真实 mock OpenAI server + Fastify inject 模式。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import http from "node:http";
import fse from "fs-extra";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import { registerChatSendRoute } from "./chat-send-routes.js";
import { registerChatAttachmentRoutes } from "./chat-attachment-routes.js";
import { MapService } from "../services/map-service.js";
import { ConfigService } from "../services/config-service.js";
import { ChatService } from "../services/chat-service.js";
import { GitStateService } from "../services/git-state-service.js";
import { ReplayLogService } from "../services/replay-log-service.js";
import { activeTurnRegistry } from "../services/debug/active-turn-registry.js";

const TEST_DIR = path.join(process.cwd(), "data-test-chat-image");
const MOCK_PORT = 18557;
const MOCK_BASE_URL = `http://localhost:${MOCK_PORT}/v1`;

const PNG_1X1_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function createMockOpenAIServer(port: number): Promise<http.Server> {
  return new Promise((resolve) => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      const chunk = (content: string, finish: string | null) =>
        JSON.stringify({
          id: "image-test", object: "chat.completion.chunk", created: 1, model: "mock",
          choices: [{ index: 0, delta: { content }, finish_reason: finish }],
        });
      res.write(`data: ${chunk("收到图片", null)}\n\n`);
      res.write(`data: ${chunk("", "stop")}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
    server.listen(port, () => resolve(server));
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

describe("chat image routes", () => {
  let app: FastifyInstance;
  let mockServer: http.Server;
  let mapService: MapService;
  let origDataDir: string;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
    mockServer = await createMockOpenAIServer(MOCK_PORT);
    activeTurnRegistry.clear();

    const { config } = await import("../config.js");
    origDataDir = config.dataDir;
    (config as any).dataDir = TEST_DIR;

    mapService = new MapService(TEST_DIR);
    app = Fastify({ logger: false });
    (app as any).mapService = mapService;
    app.register(cors, { origin: true });
    registerChatSendRoute(app, {
      chatService: new ChatService(TEST_DIR),
      configService: new ConfigService(TEST_DIR),
      gitStateService: new GitStateService(TEST_DIR),
      replayLogService: new ReplayLogService(TEST_DIR),
      mapService,
    });
    registerChatAttachmentRoutes(app);
    await app.ready();
  });

  afterEach(async () => {
    const { config } = await import("../config.js");
    (config as any).dataDir = origDataDir;
    activeTurnRegistry.clear();
    await app.close();
    await closeServer(mockServer);
    await removeDirWithRetry(TEST_DIR);
  });

  async function writeConfig(userId: string): Promise<void> {
    const cs = new ConfigService(TEST_DIR);
    await cs.writeConfig(userId, {
      active_llm: "mock",
      llms: { mock: { protocol: "openai", provider: "mock", model: "mock", api_key: "k", base_url: MOCK_BASE_URL } },
    } as never);
  }

  it("T1: 非图片字节 → 400，会话零副作用", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/chat/user1",
      payload: {
        message: "看图",
        images: [{ mediaType: "image/png", data: Buffer.from("not an image").toString("base64") }],
      },
    });
    assert.equal(res.statusCode, 400);
    const cs = new ChatService(TEST_DIR);
    const index = await cs.readIndex("user1");
    assert.equal(index.active_session_id, undefined);
  });

  it("T2: 9 张图 → 400（配额门）", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/chat/user1",
      payload: {
        message: "看图",
        images: Array.from({ length: 9 }, () => ({ mediaType: "image/png", data: PNG_1X1_B64 })),
      },
    });
    assert.equal(res.statusCode, 400);
  });

  it("T3: 有效 PNG 全流程 → 落盘元信息 + 附件回显字节一致", async () => {
    await mapService.initUser("user1", [{ id: "math", label: "数学" }]);
    await writeConfig("user1");
    const res = await app.inject({
      method: "POST",
      url: "/api/chat/user1",
      payload: { message: "看看这张图", images: [{ mediaType: "image/png", data: PNG_1X1_B64, name: "dot.png" }] },
    });
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /done/);

    const cs = new ChatService(TEST_DIR);
    const index = await cs.readIndex("user1");
    const session = await cs.readSession("user1", index.active_session_id!);
    const userMsg = session!.messages.find((m) => m.role === "user");
    assert.ok(userMsg);
    assert.equal(userMsg.images?.length, 1);
    assert.equal(userMsg.images?.[0].mediaType, "image/png");
    assert.match(userMsg.images?.[0].id ?? "", /^att_[0-9a-f]{16}$/);

    const attRes = await app.inject({
      method: "GET",
      url: `/api/chat/user1/attachments/${userMsg.images![0].id}`,
    });
    assert.equal(attRes.statusCode, 200);
    assert.equal(attRes.headers["content-type"], "image/png");
    assert.deepEqual(
      Buffer.from((attRes as unknown as { rawPayload: Uint8Array }).rawPayload),
      Buffer.from(PNG_1X1_B64, "base64"),
    );
  });

  it("T4: 未知附件 id → 404", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/chat/user1/attachments/att_ffffffffffffffff",
    });
    assert.equal(res.statusCode, 404);
  });
});
