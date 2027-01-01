import { it } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { removeDirWithRetry } from "../_test-utils.js";
import { ChatService } from "../services/chat-service.js";
import { ConfigService } from "../services/config-service.js";
import { activeTurnRegistry } from "../services/debug/active-turn-registry.js";
import { turnRegistry } from "../services/debug/turn-registry.js";
import { GitStateService } from "../services/git-state-service.js";
import { MapService } from "../services/map-service.js";
import { ReplayLogService } from "../services/replay-log-service.js";
import { createTwoMapsV1, FIXTURE_MAP_A, FIXTURE_USER } from "../test-cases/_fixtures/multi-map/fixtures.js";
import { registerChatSendRoute } from "./chat-send-routes.js";
import { registerMapScopeHook, rewriteExplicitMapRequest } from "./request-scope.js";

async function closedProxy(): Promise<string> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  return `http://test:proxy-password@127.0.0.1:${address.port}`;
}

for (const scenario of [
  { name: "代理地址无效", proxy: () => "6.3", hint: /代理地址无效/ },
  { name: "代理端口拒绝连接", proxy: closedProxy, hint: /无法连接模型代理.*端口/ },
  { name: "代理拒绝隧道（407）", hint: /407.*身份验证/ },
]) {
  it(`${scenario.name}时保留会话错误、返回真实 trace 并结束调试计时`, async t => {
    const dir = await mkdtemp(path.join(tmpdir(), "kw-chat-proxy-"));
    const app = Fastify({ rewriteUrl: rewriteExplicitMapRequest });
    t.after(async () => {
      await app.close();
      await removeDirWithRetry(dir);
    });
    const fixture = await createTwoMapsV1(dir);
    const settings = new ConfigService(fixture.spaceRoot);
    let proxyUrl = await scenario.proxy?.();
    let connectCount = 0;
    if (!proxyUrl) {
      const proxy = createHttpServer().listen(0, "127.0.0.1");
      t.after(() => { proxy.close(); });
      proxy.on("connect", (_req, socket) => {
        connectCount++;
        socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
      });
      await once(proxy, "listening");
      const address = proxy.address();
      assert.ok(address && typeof address === "object");
      proxyUrl = `http://127.0.0.1:${address.port}`;
    }
    await settings.addLLMConfig("settings", "test", {
      protocol: "openai", provider: "mock", model: "mock-model", api_key: "test-key",
      base_url: "http://127.0.0.1:18999/v1", proxy_url: proxyUrl,
    });
    await settings.setActiveLLM("settings", "test");
    await registerMapScopeHook(app, dir);
    const mapService = new MapService(dir);
    app.decorate("mapService", mapService);
    registerChatSendRoute(app, {
      mapService, chatService: new ChatService(dir), configService: new ConfigService(dir),
      gitStateService: new GitStateService(dir), replayLogService: new ReplayLogService(dir),
    });
    const chat = new ChatService(path.join(fixture.spaceRoot, "maps"));
    const session = await chat.createSession(FIXTURE_MAP_A, {});
    // Bound regressions that would otherwise exhaust the full network retry budget.
    const deadline = setTimeout(() => activeTurnRegistry.abortByUserSession(FIXTURE_MAP_A, session.id), 10_000);
    t.after(() => clearTimeout(deadline));
    const response = await app.inject({
      method: "POST", url: `/api/users/${FIXTURE_USER}/maps/${FIXTURE_MAP_A}/chat`,
      payload: { session_id: session.id, message: "面积模型属于哪个范畴？" },
    });
    assert.equal(response.statusCode, 200);
    const events = response.body.split("\n").filter(line => line.startsWith("data: "))
      .map((line): { type: string; content?: string; errorType?: string; error?: boolean; trace_id?: string } => JSON.parse(line.slice(6)));
    const errors = events.filter(event => event.type === "error");
    const done = events.filter(event => event.type === "done");
    const saved = await chat.readSession(FIXTURE_MAP_A, session.id);
    assert.deepEqual({
      messages: saved?.messages.map(m => [m.role, m.status]),
      running: turnRegistry.snapshot().some(turn => turn.sessionId === session.id),
      phase: turnRegistry.lastCompletedTurn()?.phase,
    }, { messages: [["user", "complete"], ["assistant", "error"]], running: false, phase: "error" });
    assert.equal(errors.length, 1);
    assert.equal(errors[0].errorType, "proxy_error");
    assert.match(errors[0].content ?? "", scenario.hint);
    if (!scenario.proxy) assert.equal(connectCount, 1);
    assert.ok(saved?.messages[1].content.includes(errors[0].content ?? ""));
    assert.equal(done.length, 1);
    assert.equal(done[0].error, true);
    assert.equal(done[0].trace_id, turnRegistry.lastCompletedTurn()?.traceId);
    const trace = await readFile(path.join(fixture.mapA.dir, "traces", "agents", session.id + ".jsonl"), "utf8");
    assert.match(trace, /"errorType":"proxy_error"/);
    assert.doesNotMatch(response.body + trace + JSON.stringify(saved), /proxy-password/);
  });
}
