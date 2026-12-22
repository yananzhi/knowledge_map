/**
 * 应用层中止通道 — POST /api/chat/:userId/abort 路由测试
 *
 * 守护维度（plan/tmp/2026-08-12-chat-abort-application-channel.md）：
 *   RT1 命中 → 200 { aborted: true }（D1①）
 *   RT2 未命中 → 200 { aborted: false } 幂等（D2③ / G1）
 *   RT3 缺 session_id → 400 + 日志（G6）
 *   RT4 真实 SSE 链路：LLM 挂起中 abort → SSE 收到 error+done、锁释放、turn 结束（G7）
 *   RT6 排队（等写锁）中 abort → 立即 error+done，不等 holder 完成（G3 集成）
 *   RT7 abort 后立刻发新消息 → 新 turn 正常完成，旧 entry 已清理（G5）
 *
 * 复用 CC3 模式：真实 mock OpenAI server + Fastify inject。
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
import { registerChatAbortRoute } from "./chat-abort-routes.js";
import { MapService } from "../services/map-service.js";
import { ConfigService } from "../services/config-service.js";
import { ChatService } from "../services/chat-service.js";
import { GitStateService } from "../services/git-state-service.js";
import { ReplayLogService } from "../services/replay-log-service.js";
import { activeTurnRegistry } from "../services/debug/active-turn-registry.js";
import { sessionTurnRegistry } from "../services/concurrency/session-turn-registry.js";

const TEST_DIR = path.join(process.cwd(), "data-test-chat-abort");
const MOCK_PORT = 18556;
const MOCK_BASE_URL = `http://localhost:${MOCK_PORT}/v1`;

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

type MockMode = "hang" | "normal";

/** mock OpenAI server：每个请求按 mode 队列取行为（测试显式 _queueMode 声明，
 *  队列空时默认 normal）。hang = 保持 SSE 永不结束。记录已收到请求数，供
 *  测试等待「LLM 请求真的发出」再 abort——否则 abort 会在请求发出前命中，
 *  AI SDK 走 pre-aborted 路径不发请求，mode 队列不会被消耗。 */
function createMockOpenAIServer(port: number): Promise<http.Server> {
  return new Promise((resolve) => {
    const modes: MockMode[] = [];
    let requestCount = 0;
    const server = http.createServer((_req, res) => {
      requestCount++;
      const mode = modes.shift() ?? "normal";
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      if (mode === "hang") {
        // 不发任何 chunk —— LLM 请求挂起，直到客户端 abort
        return;
      }
      const delta = JSON.stringify({ reply: "hello" });
      const chunk = (content: string, finish: string | null) =>
        JSON.stringify({
          id: "abort-test", object: "chat.completion.chunk", created: 1, model: "mock",
          choices: [{ index: 0, delta: { content }, finish_reason: finish }],
        });
      res.write(`data: ${chunk(delta, null)}\n\n`);
      res.write(`data: ${chunk("", "stop")}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
    (server as any)._queueMode = (mode: MockMode) => modes.push(mode);
    (server as any)._llmRequestCount = () => requestCount;
    server.listen(port, () => resolve(server));
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => err ? reject(err) : resolve());
  });
}

async function waitForEntry(userId: string, timeoutMs = 3000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (activeTurnRegistry.snapshot().some((e) => e.userId === userId)) return;
    await new Promise<void>((r) => setTimeout(r, 50));
  }
  assert.fail(`activeTurnRegistry 未在 ${timeoutMs}ms 内出现 userId=${userId} 的 entry`);
}

/** 等待 mock LLM server 收到至少 min 个请求（此时主 agent 的 streamText 已
 *  真正挂起在 LLM 通话中，abort 会走「通话中中止」路径而非 pre-aborted）。 */
async function waitForLlmRequest(server: http.Server, min: number, timeoutMs = 5000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if ((server as any)._llmRequestCount() >= min) return;
    await new Promise<void>((r) => setTimeout(r, 50));
  }
  assert.fail(`mock LLM server 未在 ${timeoutMs}ms 内收到 ${min} 个请求（收到 ${(server as any)._llmRequestCount()}）`);
}

describe("Chat Abort API — 应用层显式中止通道", () => {
  let app: FastifyInstance;
  let mockServer: http.Server;
  let mapService: MapService;
  let origDataDir: string;
  /** RT6 手动持锁的释放句柄（describe 级：断言失败时 afterEach 兜底释放，
   *  避免挂起的排队请求让 app.close() 卡死）。 */
  let releaseHeldLock: (() => void) | null = null;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
    mockServer = await createMockOpenAIServer(MOCK_PORT);
    activeTurnRegistry.clear();

    const { config } = await import("../config.js");
    origDataDir = config.dataDir;
    (config as any).dataDir = TEST_DIR;

    // 自组装路由（不用 chat.ts 聚合）：chat.ts 的 chatService 是模块级单例，
    // 在 import 时用原始 config.dataDir 创建——patch config.dataDir 不影响它，
    // session 会写到真实数据目录。这里显式注入 TEST_DIR 的 ctx。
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
    registerChatAbortRoute(app);
    await app.ready();
    sessionTurnRegistry.clear();
  });

  afterEach(async () => {
    releaseHeldLock?.();
    releaseHeldLock = null;
    sessionTurnRegistry.clear();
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
      llms: { "mock": { protocol: "openai", provider: "mock", model: "mock", api_key: "k", base_url: MOCK_BASE_URL } },
    } as any);
  }

  function abortReq(userId: string, sessionId: string) {
    return app.inject({
      method: "POST",
      url: `/api/chat/${userId}/abort`,
      payload: { session_id: sessionId },
    });
  }

  it("RT1: abort 命中活跃 turn → 200 { aborted: true }，SSE 收到 error+done（LLM 挂起中）", async () => {
    await mapService.initUser("user1", [{ id: "math", label: "数学" }]);
    await writeConfig("user1");
    (mockServer as any)._queueMode("hang");

    // 发 chat 请求 → LLM 挂起 → SSE 不结束
    const resP = app.inject({
      method: "POST",
      url: "/api/chat/user1",
      payload: { message: "你好" },
    });

    // 等 entry 注册（agent turn 已进入 LLM 通话）
    await waitForEntry("user1");
    // 等 LLM 请求真的发出（主 agent 挂起在通话中），保证 abort 走「通话中
    // 中止」路径，而不是 AI SDK pre-aborted 不发请求
    await waitForLlmRequest(mockServer, 1);
    assert.ok(activeTurnRegistry.snapshot().some((e) => e.userId === "user1" && e.controller.signal.aborted === false),
      "注册的 turn 尚未被 abort");

    const cs = new ChatService(TEST_DIR);
    const index = await cs.readIndex("user1");
    assert.ok(index.active_session_id, "chat 请求应已创建活跃会话");

    const t0 = Date.now();
    const abortRes = await abortReq("user1", index.active_session_id!);
    assert.equal(abortRes.statusCode, 200);
    const abortBody = abortRes.json() as { aborted: boolean; count: number };
    assert.equal(abortBody.aborted, true, "应命中并 abort 活跃 turn");
    assert.equal(abortBody.count, 1, "应只命中该会话一个活跃 turn");

    // SSE 应快速结束（LLM 通话中被掐断），带 error+done
    const res = await resP;
    assert.equal(res.statusCode, 200);
    assert.ok(Date.now() - t0 < 5000, "abort 后 SSE 应立即结束，而非等 LLM 自然完成");
    const events = parseSSEEvents(res.body);
    assert.ok(events.some((e) => e.type === "error"), "abort 应产生 error 事件");
    assert.ok(events.some((e) => e.type === "done"), "abort 应产生 done 事件");
    assert.equal(activeTurnRegistry.snapshot().length, 0, "turn 结束后 entry 应被清理");
  });

  it("RT2: abort 未命中 → 200 { aborted: false } 幂等", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/chat/user1/abort",
      payload: { session_id: "s_never_exists" },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { aborted: boolean; count: number };
    assert.equal(body.aborted, false, "无活跃 turn 时应返回 aborted:false");
    assert.equal(body.count, 0, "无活跃 turn 时 count 应为 0");
  });

  it("跨户 abort 不命中：userB 杀 userA 的 session → aborted:false，A 的 turn 不受影响", async () => {
    const controller = new AbortController();
    const entry = activeTurnRegistry.register({ userId: "userA", sessionId: "s_a", controller });
    try {
      const res = await abortReq("userB", "s_a");
      assert.equal(res.statusCode, 200);
      assert.equal((res.json() as { aborted: boolean }).aborted, false);
      assert.equal(controller.signal.aborted, false, "他户 abort 不得掐断 A 的 turn");
    } finally {
      entry.dispose();
    }
  });

  it("RT3: 缺 session_id → 400", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/chat/user1/abort",
      payload: {},
    });
    assert.equal(res.statusCode, 400, "缺 session_id 应 400");

    // 空 body / null body / 空白 session_id 同样 400（边界健壮性）
    const noBody = await app.inject({ method: "POST", url: "/api/chat/user1/abort" });
    assert.equal(noBody.statusCode, 400, "无 body 应 400");
    const nullBody = await app.inject({ method: "POST", url: "/api/chat/user1/abort", payload: null });
    assert.equal(nullBody.statusCode, 400, "null body 应 400");
    const blank = await app.inject({ method: "POST", url: "/api/chat/user1/abort", payload: { session_id: "   " } });
    assert.equal(blank.statusCode, 400, "空白 session_id 应 400");
  });

  it("RT6: 排队（等会话占位）中 abort → 立即 error+done，不等 holder 完成", async () => {
    await mapService.initUser("user1", [{ id: "math", label: "数学" }]);
    await writeConfig("user1");

    // 预先创建会话并手动占住 session placeholder，让 chat 请求排队
    const cs = new ChatService(TEST_DIR);
    await cs.createSession("user1", {});
    const index = await cs.readIndex("user1");
    assert.ok(index.active_session_id, "排队请求也应创建会话");
    const heldLease = sessionTurnRegistry.tryClaim("user1", index.active_session_id!);
    assert.ok(heldLease, "session placeholder should be free");
    releaseHeldLock = () => heldLease.release();

    const resP = app.inject({
      method: "POST",
      url: "/api/chat/user1",
      payload: { message: "你好" },
    });

    // 排队中的 turn 也应已注册（等占位阶段，traceId 未知）
    await waitForEntry("user1");
    assert.equal(activeTurnRegistry.snapshot()[0].traceId, null, "排队阶段尚无 traceId");

    // abort 排队中的 turn —— 应立即结束 SSE，不等 holder
    const t0 = Date.now();
    const abortRes = await abortReq("user1", index.active_session_id!);
    assert.equal(abortRes.statusCode, 200);
    assert.equal((abortRes.json() as { aborted: boolean }).aborted, true);

    const res = await resP;
    assert.ok(Date.now() - t0 < 5000, "排队中 abort 应立即结束 SSE");
    const events = parseSSEEvents(res.body);
    assert.ok(events.some((e) => e.type === "queued"), "排队时应有 queued 事件");
    assert.ok(events.some((e) => e.type === "error"), "abort 应有 error 事件");
    assert.ok(events.some((e) => e.type === "done"), "abort 应有 done 事件");

    // 释放 holder —— 占位机制不受影响
    releaseHeldLock?.();
    releaseHeldLock = null;
  });

  it("RT7: abort 后立刻发新消息 → 新 turn 正常完成，不被旧 abort 误杀", async () => {
    await mapService.initUser("user1", [{ id: "math", label: "数学" }]);
    await writeConfig("user1");
    (mockServer as any)._queueMode("hang"); // 第 1 个请求挂起
    (mockServer as any)._queueMode("normal"); // 第 2 个请求正常

    // 第一轮：挂起 → abort（等 LLM 请求发出后再 abort）
    const firstP = app.inject({ method: "POST", url: "/api/chat/user1", payload: { message: "第一条" } });
    await waitForEntry("user1");
    await waitForLlmRequest(mockServer, 1);
    const cs = new ChatService(TEST_DIR);
    const index = await cs.readIndex("user1");
    const sid = index.active_session_id!;
    await abortReq("user1", sid);
    const first = await firstP;
    assert.ok(parseSSEEvents(first.body).some((e) => e.type === "done"));

    // 第二轮（同 session）：mock 恢复 normal → 应正常完成
    const secondP = app.inject({
      method: "POST",
      url: "/api/chat/user1",
      payload: { message: "第二条", session_id: sid },
    });
    const second = await secondP;
    const events = parseSSEEvents(second.body);
    assert.ok(events.some((e) => e.type === "done"), "新 turn 应正常完成");
    assert.ok(!events.some((e) => e.type === "error"), "新 turn 不应有 error（旧 abort 未误杀）");
    // 第二 turn 完成后 registry 应清理干净（旧 abort 的 entry 已 dispose，
    // 新 turn 的 entry 也在结束后 dispose——不残留任何 stale controller）
    assert.equal(activeTurnRegistry.snapshot().length, 0, "turn 结束后 registry 应无残留");
  });

  it("RT8: 注册后取锁前抛错（LLM 配置解析失败）→ entry 必须被清理，不泄漏", async () => {
    await mapService.initUser("user1", [{ id: "math", label: "数学" }]);

    // 重新注册路由：configService.getEffectiveLLMConfig 抛错 → handler 在
    // 注册 entry 之后、withWriteLockTimed 之前的 await 处 reject。
    // 若 entry 在错误路径不被 dispose，registry 会残留 stale entry，
    // 后续 abort 请求会误命中已死 turn（aborted:true 假阳性）。
    const brokenConfig = new ConfigService(TEST_DIR);
    const origGet = brokenConfig.getEffectiveLLMConfig.bind(brokenConfig);
    (brokenConfig as any).getEffectiveLLMConfig = async () => { throw new Error("config parse failure"); };
    const app2 = Fastify({ logger: false });
    registerChatSendRoute(app2, {
      chatService: new ChatService(TEST_DIR),
      configService: brokenConfig as any,
      gitStateService: new GitStateService(TEST_DIR),
      replayLogService: new ReplayLogService(TEST_DIR),
      mapService,
    });
    await app2.ready();

    try {
      // Fastify 对「SSE 头已发 + handler reject」在 light-my-request 下会
      // 抛 ERR_HTTP_HEADERS_SENT 的 unhandledRejection（真实 HTTP 下 Fastify
      // 会 destroy socket，不产生 rejection）。临时吞掉，避免测试 runner
      // 因测试基础设施噪音而 fail——本用例只关心 registry 泄漏。
      const runnerListeners = process.listeners("unhandledRejection");
      process.removeAllListeners("unhandledRejection");
      const swallow = () => {};
      process.on("unhandledRejection", swallow);
      try {
        // 不 await 完整响应（writeHead 已发出 SSE 头，Fastify 无法回写 500，
        // 连接可能悬挂）；用 race 兜底，只需验证 handler 已 reject。
        const resP = app2.inject({ method: "POST", url: "/api/chat/user1", payload: { message: "你好" } });
        await Promise.race([
          resP.catch(() => null),
          new Promise<void>((r) => setTimeout(r, 500)),
        ]);
        // 等 handler reject 的微任务沉淀（重负载下 fsync 事务可能略慢，轮询而非固定短睡）
        const waitT0 = Date.now();
        while (Date.now() - waitT0 < 5000 && activeTurnRegistry.snapshot().length > 0) {
          await new Promise<void>((r) => setTimeout(r, 50));
        }
      } finally {
        process.removeListener("unhandledRejection", swallow);
        for (const l of runnerListeners) process.on("unhandledRejection", l);
      }
      assert.equal(activeTurnRegistry.snapshot().length, 0,
        "注册后取锁前抛错 → entry 必须被 dispose，不得泄漏 stale entry");
    } finally {
      await app2.close();
      void origGet;
    }
  });

  it("RT8: real socket disconnect of a queued request removes only the queued waiter, leaving the running holder intact", async () => {
    await mapService.initUser("user1", [{ id: "math", label: "数学" }]);
    await writeConfig("user1");
    const chatService = new ChatService(TEST_DIR);
    const session = await chatService.createSession("user1", { title: "rt8-queued-disconnect" });
    const lease = sessionTurnRegistry.tryClaim("user1", session.id);
    assert.ok(lease, "test holder should claim the session turn slot");

    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    assert.ok(address && typeof address !== "string");
    const controller = new AbortController();
    try {
      const res = await fetch(`http://127.0.0.1:${address.port}/api/chat/user1`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "queued-disconnect", session_id: session.id }),
        signal: controller.signal,
      });
      assert.equal(res.status, 200);
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let text = "";
      const deadline = Date.now() + 5000;
      while (!text.includes('"queued"')) {
        if (Date.now() > deadline) assert.fail(`queued event not received: ${text}`);
        const { value, done } = await reader.read();
        if (done) assert.fail(`queued stream ended early: ${text}`);
        text += decoder.decode(value, { stream: true });
      }
      assert.ok(activeTurnRegistry.snapshot().some((e) => e.userId === "user1" && e.sessionId === session.id));

      // Abort only the client-side HTTP request (real socket close); the
      // session holder lease is still held.
      controller.abort();
      await reader.cancel().catch(() => undefined);
      const waitDeadline = Date.now() + 5000;
      while (
        Date.now() < waitDeadline
        && activeTurnRegistry.snapshot().some((e) => e.userId === "user1")
      ) {
        await new Promise<void>((r) => setTimeout(r, 25));
      }
      assert.equal(
        activeTurnRegistry.snapshot().filter((e) => e.userId === "user1").length,
        0,
        "disconnected queued request must dispose its active-turn entry",
      );
      assert.equal(
        (mockServer as any)._llmRequestCount(),
        0,
        "disconnected queued request must not call the LLM",
      );
    } finally {
      lease.release();
    }

    await new Promise<void>((r) => setTimeout(r, 300));
    assert.equal(
      activeTurnRegistry.snapshot().some((e) => e.userId === "user1"),
      false,
      "queued request must not start after the holder releases",
    );
    const afterRelease = await abortReq("user1", session.id);
    const afterReleaseBody = afterRelease.json() as { aborted: boolean; count: number };
    assert.equal(afterReleaseBody.aborted, false);
    assert.equal(afterReleaseBody.count, 0);
    assert.equal(
      (mockServer as any)._llmRequestCount(),
      0,
      "no LLM request may be issued by the disconnected queued turn",
    );
  });
});