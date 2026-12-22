/**
 * 交叉功能测试 CC3 — chat 入口写锁：单 turn 正常 + 锁被占时排队
 *
 * 守护不变式：POST /api/chat/:userId 在方案 B 下用 withWriteLockTimed 包住整个
 * turn。验证：
 *   1. 单 turn（锁空闲）正常跑完，SSE 含 done 事件，不发 queued。
 *   2. 锁被占时，chat 请求先发 queued 事件，等锁释放后继续完成。
 *
 * 用真实 mock OpenAI server（文本响应，不写节点）+ Fastify inject 消费 SSE。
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
import { MapService } from "../services/map-service.js";
import { ConfigService } from "../services/config-service.js";
import { ChatService } from "../services/chat-service.js";
import { GitStateService } from "../services/git-state-service.js";
import { ReplayLogService } from "../services/replay-log-service.js";
import { sessionTurnRegistry } from "../services/concurrency/session-turn-registry.js";

const TEST_DIR = path.join(process.cwd(), "data-test-cc3-chat-lock");
const MOCK_PORT = 18555;
const MOCK_BASE_URL = `http://localhost:${MOCK_PORT}/v1`;

/** Parse a Fastify inject SSE body into a list of event objects. */
function parseSSEEvents(body: string): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  for (const chunk of body.split("\n\n")) {
    const dataLine = chunk.split("\n").find((l) => l.startsWith("data: "));
    if (!dataLine) continue;
    const json = dataLine.slice("data: ".length);
    try { events.push(JSON.parse(json)); } catch { /* skip */ }
  }
  return events;
}

function createMockOpenAIServer(port: number): Promise<http.Server> {
  return new Promise((resolve) => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      const delta = JSON.stringify({ reply: "hello" });
      const chunk = (content: string, finish: string | null) =>
        JSON.stringify({
          id: "cc3", object: "chat.completion.chunk", created: 1, model: "mock",
          choices: [{ index: 0, delta: { content }, finish_reason: finish }],
        });
      res.write(`data: ${chunk(delta, null)}\n\n`);
      res.write(`data: ${chunk("", "stop")}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
    server.listen(port, () => resolve(server));
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => err ? reject(err) : resolve());
  });
}

describe("CC3 chat route write lock", () => {
  let app: FastifyInstance;
  let mockServer: http.Server;
  let mapService: MapService;
  let origDataDir: string;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
    mockServer = await createMockOpenAIServer(MOCK_PORT);

    const { config } = await import("../config.js");
    origDataDir = config.dataDir;
    (config as any).dataDir = TEST_DIR;

    // Build a shared MapService singleton exactly like app.ts does, so the lock
    // acquired manually in the test is the same one chat.ts uses.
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
    await app.ready();
    sessionTurnRegistry.clear();
  });

  afterEach(async () => {
    sessionTurnRegistry.clear();
    const { config } = await import("../config.js");
    (config as any).dataDir = origDataDir;
    await app.close();
    await closeServer(mockServer);
    await removeDirWithRetry(TEST_DIR);
  });

  async function writeConfig(userId: string): Promise<void> {
    const cs = new ConfigService(TEST_DIR);
    await cs.writeConfig(userId, {
      active_llm: "mock",
      llms: { "mock": { protocol: "openai", provider: "mock", model: "mock", api_key: "k", base_url: MOCK_BASE_URL } },
    } as any);
  }

  it("single turn (lock free) completes and does not emit queued", async () => {
    await mapService.initUser("user1", [{ id: "math", label: "数学" }]);
    await writeConfig("user1");

    const res = await app.inject({
      method: "POST",
      url: "/api/chat/user1",
      payload: { message: "你好" },
    });
    assert.equal(res.statusCode, 200);
    const events = parseSSEEvents(res.body);
    assert.ok(events.some((e) => e.type === "done"), "should emit done");
    assert.ok(!events.some((e) => e.type === "queued"), "should NOT emit queued when lock is free");
  });

  it("emits queued when lock is held, then proceeds after release", async () => {
    await mapService.initUser("user1", [{ id: "math", label: "数学" }]);
    await writeConfig("user1");

    // Hold the session placeholder manually so the chat request must queue.
    const chatService = new ChatService(TEST_DIR);
    await chatService.createSession("user1", {});
    const index = await chatService.readIndex("user1");
    assert.ok(index.active_session_id, "session must exist before holding the placeholder");
    const heldLease = sessionTurnRegistry.tryClaim("user1", index.active_session_id!);
    assert.ok(heldLease, "session placeholder should be free");

    // Fire the chat request — it should emit `queued` while waiting.
    const resP = app.inject({
      method: "POST",
      url: "/api/chat/user1",
      payload: { message: "你好" },
    });

    // Wait until the chat request reaches withWriteLockTimed and queues (its
    // onWait fires synchronously on entering the slow path, writing the queued
    // SSE event into the response buffer). We poll the lock holder rather than
    // a fixed sleep so this is robust under CI/load — the holder is "manual"
    // (set below) while we hold it, and flips to the chat session once we
    // release and the queued request acquires. We just need the request to
    // have *entered* the slow path, which happens fast; a short bounded poll
    // for the response being ready is not possible (inject resolves only at
    // end), so we yield generously and then release.
    await new Promise<void>((r) => setTimeout(r, 500));
    // Release the session placeholder so the turn can proceed.
    heldLease!.release();

    const res = await resP;
    assert.equal(res.statusCode, 200);
    const events = parseSSEEvents(res.body);
    assert.ok(events.some((e) => e.type === "queued"), "should emit queued while waiting for lock");
    assert.ok(events.some((e) => e.type === "done"), "should eventually emit done after lock released");
  });
});
