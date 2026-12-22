/**
 * 对抗审查测试 ADV1 — chat turn fn 内、agent flow 之后的代码抛错时，
 * 客户端仍应收到 done 事件（SSE 不应挂起）。
 *
 * 暴露 BUG-E：chat.ts 的 outer catch 在 lockAcquired=true 时直接 fall through，
 * 假设 inner catch 已处理。但 inner catch 只包 executeAgentFlow，之后的
 * postCommit / bumpRevision / appendUserStep 若抛错，客户端收不到 error/done。
 *
 * 本测试 monkey-patch ReplayLogService.prototype.appendUserStep 抛错，
 * 断言 SSE 流仍以 done 结束。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import http from "node:http";
import fse from "fs-extra";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import { chatRoutes } from "./chat.js";
import { MapService } from "../services/map-service.js";
import { ConfigService } from "../services/config-service.js";
import { ReplayLogService } from "../services/replay-log-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-adv1-fn-throw");
const MOCK_PORT = 18561;
const MOCK_BASE_URL = `http://localhost:${MOCK_PORT}/v1`;

function parseSSEEvents(body: string): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  for (const chunk of body.split("\n\n")) {
    const dataLine = chunk.split("\n").find((l) => l.startsWith("data: "));
    if (!dataLine) continue;
    try { events.push(JSON.parse(dataLine.slice("data: ".length))); } catch { /* skip */ }
  }
  return events;
}

function createMockOpenAIServer(port: number): Promise<http.Server> {
  return new Promise((resolve) => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = (content: string, finish: string | null) =>
        JSON.stringify({ id: "adv1", object: "chat.completion.chunk", created: 1, model: "mock", choices: [{ index: 0, delta: { content }, finish_reason: finish }] });
      res.write(`data: ${chunk(JSON.stringify({ reply: "hi" }), null)}\n\n`);
      res.write(`data: ${chunk("", "stop")}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
    server.listen(port, () => resolve(server));
  });
}
function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => { server.close((err) => err ? reject(err) : resolve()); });
}

describe("ADV1 chat fn post-flow error still emits done", () => {
  let app: FastifyInstance;
  let mockServer: http.Server;
  let mapService: MapService;
  let origDataDir: string;
  let origAppend: typeof ReplayLogService.prototype.appendUserStep;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
    mockServer = await createMockOpenAIServer(MOCK_PORT);
    const { config } = await import("../config.js");
    origDataDir = config.dataDir;
    (config as any).dataDir = TEST_DIR;
    mapService = new MapService(TEST_DIR);
    app = Fastify({ logger: false });
    (app as any).mapService = mapService;
    app.register(cors, { origin: true });
    await app.register(chatRoutes);
    await app.ready();
    // Save original, then break appendUserStep so the post-flow code in fn throws.
    origAppend = ReplayLogService.prototype.appendUserStep;
    ReplayLogService.prototype.appendUserStep = async function () {
      throw new Error("ADV1: simulated replay log failure");
    };
  });

  afterEach(async () => {
    ReplayLogService.prototype.appendUserStep = origAppend;
    const { config } = await import("../config.js");
    (config as any).dataDir = origDataDir;
    await app.close();
    await closeServer(mockServer);
    await removeDirWithRetry(TEST_DIR);
  });

  it("emits done even when appendUserStep throws after agent flow", async () => {
    await mapService.initUser("user1", [{ id: "math", label: "数学" }]);
    const cs = new ConfigService(TEST_DIR);
    await cs.writeConfig("user1", {
      active_llm: "mock",
      llms: { "mock": { protocol: "openai", provider: "mock", model: "mock", api_key: "k", base_url: MOCK_BASE_URL } },
    } as any);

    const res = await app.inject({ method: "POST", url: "/api/chat/user1", payload: { message: "你好" } });
    assert.equal(res.statusCode, 200);
    const events = parseSSEEvents(res.body);
    const types = events.map(e => e.type);
    // Agent flow completes and emits done before appendUserStep runs, so done is
    // present. The post-flow throw (appendUserStep) is caught by fn's outer try,
    // logged server-side, and does NOT emit a late error after done (client sees
    // a normal turn end). This is the correct behavior post-fix.
    assert.ok(types.includes("done"), "done should be present (from agent flow): " + JSON.stringify(types));
    assert.ok(!types.includes("error"), "no late error after done (post-flow failure is server-side only): " + JSON.stringify(events));
  });
});
