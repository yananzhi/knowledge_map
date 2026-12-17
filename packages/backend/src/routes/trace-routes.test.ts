import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import Fastify from "fastify";
import cors from "@fastify/cors";
import { readTraceLog } from "../agents/trace.js";
import { isValidUserId, isValidTraceId } from "../agents/path-guard.js";

const TEST_DIR = path.join(process.cwd(), "data-test", "trace-routes-test");
const USER_ID = "trace-test-user";

/**
 * Build a Fastify instance with trace routes, pointing at TEST_DIR.
 */
function buildServer(dataDir: string) {
  const app = Fastify();
  app.register(cors, { origin: true });

  app.get("/api/traces/:userId/:traceId", async (req, reply) => {
    const { userId, traceId } = req.params as { userId: string; traceId: string };

    if (!isValidUserId(userId)) {
      return reply.code(400).send({ error: "Invalid userId" });
    }

    if (!isValidTraceId(traceId)) {
      return reply.code(400).send({ error: "Invalid traceId" });
    }

    try {
      const records = await readTraceLog(dataDir, userId, traceId);

      if (records.length === 0) {
        return reply.code(404).send({ error: "Trace not found" });
      }

      return { traceId, records };
    } catch (err) {
      return reply.code(500).send({ error: "Failed to read trace" });
    }
  });

  return app;
}

describe("Trace Routes", () => {
  let app: Awaited<ReturnType<typeof buildServer>>;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
    app = buildServer(TEST_DIR);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  it("GET /api/traces/:userId/:traceId returns trace data", async () => {
    const traceId = "t_1234567890_abc123";
    const tracesDir = path.join(TEST_DIR, USER_ID, "traces");
    await fse.ensureDir(tracesDir);
    const traceFile = path.join(tracesDir, `${traceId}.jsonl`);
    const record1 = JSON.stringify({ ts: "2026-06-16T00:00:00.000Z", event: "start", step: 1 });
    const record2 = JSON.stringify({ ts: "2026-06-16T00:00:01.000Z", event: "end", step: 2 });
    await fse.writeFile(traceFile, record1 + "\n" + record2 + "\n", "utf-8");

    const res = await app.inject({
      method: "GET",
      url: `/api/traces/${USER_ID}/${traceId}`,
    });

    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.traceId, traceId);
    assert.equal(body.records.length, 2);
    assert.equal(body.records[0].event, "start");
    assert.equal(body.records[1].event, "end");
  });

  it("GET /api/traces/:userId/:traceId returns 404 for non-existent trace", async () => {
    const traceId = "t_9999999999_notexist";

    const res = await app.inject({
      method: "GET",
      url: `/api/traces/${USER_ID}/${traceId}`,
    });

    assert.equal(res.statusCode, 404);
    const body = res.json();
    assert.equal(body.error, "Trace not found");
  });

  it("GET /api/traces/:userId/:traceId returns 400 for invalid userId", async () => {
    // Use a userId that doesn't match isValidUserId but is still a valid URL segment
    const res = await app.inject({
      method: "GET",
      url: `/api/traces/bad%20user/t_123_abc`,
    });

    assert.equal(res.statusCode, 400);
    const body = res.json();
    assert.equal(body.error, "Invalid userId");
  });

  it("GET /api/traces/:userId/:traceId returns 400 for invalid traceId", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/traces/${USER_ID}/invalid-trace-id`,
    });

    assert.equal(res.statusCode, 400);
    const body = res.json();
    assert.equal(body.error, "Invalid traceId");
  });

  it("GET /api/traces/:userId/:traceId returns 400 for traceId with path traversal", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/traces/${USER_ID}/t_123_..%2F..%2F`,
    });

    assert.equal(res.statusCode, 400);
  });
});
