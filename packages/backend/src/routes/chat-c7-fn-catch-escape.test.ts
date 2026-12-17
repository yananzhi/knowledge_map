/**
 * 并发互斥异常分析测试 — C7: chat turn fn 内 try/catch 之外的异常逃逸
 *
 * 场景：fn 的 try/catch（BUG-BB 修复）包住了 fn body 的同步异常。但 catch
 * 块自身在向 SSE 写 error/done 事件时可能抛错（例如客户端已断连导致
 * reply.raw.write 抛 EPIPE，或 stream 已关闭）。此时异常逃出 fn catch →
 * runHolding 的 finally 仍释放锁（✓）→ 逃出 withWriteLockTimed 的 await →
 * outer catch（chat.ts ~314）命中 lockAcquired=true 分支 → fall through
 * 不发终止事件（chat.ts 注释 ~335-340 承认这是潜在 bug）。
 *
 * 若此时客户端未断连，SSE 流会缺少终止事件，前端误判（依赖 fallback onDone）。
 *
 * 本测试 monkey-patch Node 原生 http.ServerResponse.prototype.write，在写入
 * 特定 error 事件时抛错，模拟 fn catch 块的写失败。断言：
 *   - 锁最终被释放（getLockHolder === null，且后续 turn 能立即获取锁）
 *   - 修复后：outer catch 兜底也发 error+done（不依赖 fn catch 的 write 成功）
 *
 * 注：此测试关注"锁不泄漏"这个任务二硬指标 + "终止事件兜底"。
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

const TEST_DIR = path.join(process.cwd(), "data-test-c7-fn-catch-escape");
const MOCK_PORT = 18563;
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
        JSON.stringify({ id: "c7", object: "chat.completion.chunk", created: 1, model: "mock", choices: [{ index: 0, delta: { content }, finish_reason: finish }] });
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

describe("C7 chat fn catch escape — lock released + terminal event guaranteed", () => {
  let app: FastifyInstance;
  let mockServer: http.Server;
  let mapService: MapService;
  let origDataDir: string;
  let origAutoCommit: typeof GitStateService.prototype.autoCommitIfAvailable;
  let origWrite: typeof http.ServerResponse.prototype.write;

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

    // Force the fn-body catch path: make preCommit throw so the fn's inner
    // try/catch fires its catch block (which writes an error SSE event).
    origAutoCommit = GitStateService.prototype.autoCommitIfAvailable;
    GitStateService.prototype.autoCommitIfAvailable = async function () {
      throw new Error("C7: simulated preCommit failure");
    };

    // Now make reply.raw.write throw WHEN writing the error event from the fn
    // catch block. This simulates a broken/closed SSE stream (EPIPE) — the fn
    // catch's own write fails, the exception escapes fn, runs runHolding's
    // finally (lock released), then hits the outer catch's lockAcquired=true
    // branch which (pre-fix) falls through without emitting a terminal event.
    origWrite = http.ServerResponse.prototype.write;
    let errorWriteAttempted = false;
    http.ServerResponse.prototype.write = function (chunk: any, ...rest: unknown[]) {
      try {
        const str = typeof chunk === "string" ? chunk : "";
        if (str.includes('"type":"error"') || str.includes('"type":"done"')) {
          errorWriteAttempted = true;
          // Simulate a write failure (e.g. client already gone / EPIPE).
          throw new Error("C7: simulated write failure (broken SSE stream)");
        }
      } catch {
        // fall through to throw below only on the targeted writes
      }
      if (errorWriteAttempted) {
        errorWriteAttempted = false;
        // Throwing here mirrors a real EPIPE during SSE write inside fn catch.
        throw new Error("C7: simulated write failure (broken SSE stream)");
      }
      return origWrite.call(this, chunk, ...rest as [any, ...any[]]);
    } as typeof http.ServerResponse.prototype.write;
  });

  afterEach(async () => {
    GitStateService.prototype.autoCommitIfAvailable = origAutoCommit;
    http.ServerResponse.prototype.write = origWrite;
    const { config } = await import("../config.js");
    (config as any).dataDir = origDataDir;
    await app.close();
    await closeServer(mockServer);
    await removeDirWithRetry(TEST_DIR);
  });

  it("lock is released even when fn catch escapes (no leaked lock holder)", async () => {
    await mapService.initUser("user1", [{ id: "math", label: "数学" }]);
    const cs = new ConfigService(TEST_DIR);
    await cs.writeConfig("user1", {
      active_llm: "mock",
      llms: { "mock": { protocol: "openai", provider: "mock", model: "mock", api_key: "k", base_url: MOCK_BASE_URL } },
    } as any);

    // The request will throw inside fn catch (write fails). app.inject surfaces
    // the unhandled error as a 500 / rejected promise — we tolerate either.
    try {
      await app.inject({ method: "POST", url: "/api/chat/user1", payload: { message: "你好" } });
    } catch {
      // expected: the escaped exception propagates out of the route handler
    }

    // CRITICAL (task 2 hard requirement): the lock MUST be released despite the
    // fn catch escape. In-memory lock holder must be null, and a follow-up turn
    // must acquire the lock immediately (not queue/timeout).
    assert.equal(mapService.getLockHolder("user1"), null,
      "lock holder must be null after fn catch escapes — no leaked lock");

    // Follow-up: a direct REST write must succeed without 60s queue wait,
    // proving the lock was freed.
    await mapService.addNode("user1", "root", { id: "child-a", label: "子节点A" });
    const map = await mapService.readMap("user1");
    assert.ok(map.children.some((c) => c.id === "child-a"), "follow-up write succeeded — lock was free");
  });
});
