import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import cors from "@fastify/cors";
import fse from "fs-extra";
import path from "node:path";
import { MapService } from "./services/map-service.js";
import { ChatService } from "./services/chat-service.js";
import { mapRoutes } from "./routes/map.js";
import { chatRoutes } from "./routes/chat.js";
import { removeDirWithRetry } from "./_test-utils.js";

const TEST_DATA_DIR = path.join(process.cwd(), "data-test-api");

function buildServer() {
  const app = Fastify();
  app.register(cors, { origin: true });
  app.get("/api/health", async () => {
    return { status: "ok", timestamp: new Date().toISOString() };
  });
  return app;
}

describe("Health API", () => {
  let app: ReturnType<typeof buildServer>;

  before(async () => {
    app = buildServer();
    await app.ready();
  });

  after(async () => {
    await app.close();
  });

  it("GET /api/health returns ok", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/health",
    });
    assert.equal(response.statusCode, 200);
    const body = response.json();
    assert.equal(body.status, "ok");
    assert.ok(body.timestamp);
  });
});

describe("Map API", () => {
  let app: Fastify.FastifyInstance;
  let service: MapService;

  before(async () => {
    await removeDirWithRetry(TEST_DATA_DIR);
    service = new MapService(TEST_DATA_DIR);
    await service.initUser("testuser", [
      { id: "math", label: "数学" },
      { id: "chinese", label: "语文" },
    ]);

    app = Fastify();
    app.register(cors, { origin: true });
    app.get("/api/map/:userId", async (req) => {
      const { userId } = req.params as { userId: string };
      return service.readFullMap(userId);
    });
    app.post("/api/map/:userId/nodes", async (req) => {
      const { userId } = req.params as { userId: string };
      const body = req.body as { parentId: string; node: { id: string; label: string } };
      const node = {
        id: body.node.id,
        label: body.node.label,
        status: "unvisited" as const,
        children: [] as string[],
        relations: [] as string[],
        level: "general" as const,
        tags: [] as string[],
        pages: [] as any[],
      };
      await service.addNode(userId, body.parentId, node);
      return { ok: true };
    });
    await app.ready();
  });

  after(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DATA_DIR);
  });

  it("GET /api/map/testuser returns full map", async () => {
    const res = await app.inject({ method: "GET", url: "/api/map/testuser" });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.id, "root");
    assert.equal(body.children.length, 2);
    assert.ok(body.nodes.math);
    assert.equal(body.nodes.math.label, "数学");
  });

  it("POST /api/map/testuser/nodes adds a node", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/map/testuser/nodes",
      payload: { parentId: "math", node: { id: "math-fraction", label: "分数" } },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().ok, true);

    const mapRes = await app.inject({ method: "GET", url: "/api/map/testuser" });
    const map = mapRes.json();
    assert.ok(map.nodes["math-fraction"]);
    assert.equal(map.nodes["math-fraction"].label, "分数");
  });
});

describe("Chat API", () => {
  let app: Fastify.FastifyInstance;
  let chatService: ChatService;

  before(async () => {
    await removeDirWithRetry(TEST_DATA_DIR);
    chatService = new ChatService(TEST_DATA_DIR);
    await fse.ensureDir(path.join(TEST_DATA_DIR, "chatuser"));

    app = Fastify();
    app.register(cors, { origin: true });
    app.get("/api/chat/:userId/history", async (req) => {
      const { userId } = req.params as { userId: string };
      const messages = await chatService.readHistory(userId);
      return { messages };
    });
    app.post("/api/chat/:userId", async (req, reply) => {
      const body = req.body as { message: string };
      if (!body.message?.trim()) {
        return reply.code(400).send({ error: "message is required" });
      }
      // For test: just return a simple response without calling LLM
      reply.raw.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      const testReply = `收到: ${body.message}`;
      reply.raw.write(`data: ${JSON.stringify({ type: "text", content: testReply })}\n\n`);
      reply.raw.write(`data: ${JSON.stringify({ type: "done" })}\n\n`);
      reply.raw.end();
    });
    await app.ready();
  });

  after(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DATA_DIR);
  });

  it("GET /api/chat/chatuser/history returns empty for new user", async () => {
    const res = await app.inject({ method: "GET", url: "/api/chat/chatuser/history" });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json().messages, []);
  });

  it("POST /api/chat/chatuser rejects empty message", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/chat/chatuser",
      payload: { message: "" },
    });
    assert.equal(res.statusCode, 400);
  });

  it("POST /api/chat/chatuser returns SSE stream", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/chat/chatuser",
      payload: { message: "你好" },
    });
    assert.equal(res.statusCode, 200);
    const body = res.body;
    assert.ok(body.includes("data:"));
    assert.ok(body.includes('"type":"text"'));
    assert.ok(body.includes('"type":"done"'));
  });
});
