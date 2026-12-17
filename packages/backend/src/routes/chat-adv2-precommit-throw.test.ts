/**
 * 对抗审查测试 ADV2 — chat turn fn 内、agent flow 之前的代码（preCommit）抛错时，
 * 客户端应仍收到 error+done（不应挂起）。
 *
 * 暴露 BUG-BB（BUG-E 的严重形态）：preCommit 在 fn 第一行、agent flow 之前。
 * 若 preCommit 抛错，agent flow 没机会发 done 事件，而 outer catch 在
 * lockAcquired=true 时 fall through 不补救 → SSE 无 done，客户端永久挂起。
 *
 * 本测试 monkey-patch GitStateService.prototype.autoCommitIfAvailable 抛错。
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
import { GitStateService } from "../services/git-state-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-adv2-precommit-throw");
const MOCK_PORT = 18562;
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
      const chunk = (c: string, f: string | null) => JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { content: c }, finish_reason: f }] });
      res.write(`data: ${chunk("hi", null)}\n\n`);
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

describe("ADV2 chat preCommit throw still emits done", () => {
  let app: FastifyInstance;
  let mockServer: http.Server;
  let mapService: MapService;
  let origDataDir: string;
  let origAutoCommit: typeof GitStateService.prototype.autoCommitIfAvailable;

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
    origAutoCommit = GitStateService.prototype.autoCommitIfAvailable;
    // Make preCommit (and postCommit) throw — simulates git failure while git is
    // "available" (isGitAvailable=true) but autoCommit itself errors.
    GitStateService.prototype.autoCommitIfAvailable = async function () {
      throw new Error("ADV2: simulated git autoCommit failure");
    };
  });

  afterEach(async () => {
    GitStateService.prototype.autoCommitIfAvailable = origAutoCommit;
    const { config } = await import("../config.js");
    (config as any).dataDir = origDataDir;
    await app.close();
    await closeServer(mockServer);
    await removeDirWithRetry(TEST_DIR);
  });

  it("emits done even when preCommit throws before agent flow", async () => {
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
    // BUG-BB: preCommit throws BEFORE agent flow runs, so no done event is emitted
    // and no error event either — the client hangs waiting for a terminal event.
    const hasTerminal = types.includes("done") || types.includes("error");
    assert.ok(hasTerminal, "SSE must have a terminal event (done/error) even if preCommit throws; got: " + JSON.stringify(types));
  });
});
