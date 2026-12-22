import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import Fastify from "fastify";
import { resolveInternalPaths } from "../services/concurrency/internal-paths.js";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "../services/map-service.js";
import { mapRoutes } from "./map.js";
import { mcpBatchRoutes } from "./mcp-batch-routes.js";

const TEST_DIR = path.join(process.cwd(), "data-test-mcp-batch-routes");
const USER_ID = "mcp-batch-user";
const TOKEN = "mcp-batch-test-token";

const items = [
  {
    parent_id: "math",
    node_id: "math-trig",
    label: "三角函数",
    filename: "math-trig.html",
    content: "<html><body><h1>三角函数</h1></body></html>",
  },
  {
    parent_id: "math-trig",
    node_id: "math-trig-sine",
    label: "正弦",
    filename: "math-trig-sine.html",
    content: "<html><body><h1>正弦</h1></body></html>",
  },
  {
    parent_id: "math-trig",
    node_id: "math-trig-cosine",
    label: "余弦",
    filename: "math-trig-cosine.html",
    content: "<html><body><h1>余弦</h1></body></html>",
  },
] as const;

describe("MCP batch routes", () => {
  let app: Fastify.FastifyInstance;
  let mapService: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    mapService = new MapService(TEST_DIR);
    await mapService.initUser(USER_ID, [{ id: "math", label: "数学" }]);
    app = Fastify();
    app.decorate("mapService", mapService);
    await app.register(mapRoutes);
    await app.register(mcpBatchRoutes, { token: TOKEN });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  it("previews without writing and applies once with idempotency", async () => {
    const preview = await app.inject({
      method: "POST",
      url: `/api/mcp/v1/users/${USER_ID}/batch/preview`,
      headers: { "x-kw-mcp-token": TOKEN },
      payload: { items },
    });
    assert.equal(preview.statusCode, 200, preview.body);
    const previewBody = preview.json() as { preview_token: string; revision: number; item_count: number };
    assert.equal(previewBody.revision, 0);
    assert.equal(previewBody.item_count, 3);
    await assert.rejects(() => mapService.readNode(USER_ID, "math-trig"));

    const applyPayload = {
      preview_token: previewBody.preview_token,
      idempotency_key: "trig-pages-v1",
      items,
      confirm: true,
    };
    const applied = await app.inject({
      method: "POST",
      url: `/api/mcp/v1/users/${USER_ID}/batch/apply`,
      headers: { "x-kw-mcp-token": TOKEN },
      payload: applyPayload,
    });
    assert.equal(applied.statusCode, 200, applied.body);
    assert.equal(applied.json().revision, 1);
    assert.equal((await mapService.readNode(USER_ID, "math-trig-sine")).label, "正弦");

    const repeated = await app.inject({
      method: "POST",
      url: `/api/mcp/v1/users/${USER_ID}/batch/apply`,
      headers: { "x-kw-mcp-token": TOKEN },
      payload: applyPayload,
    });
    assert.equal(repeated.statusCode, 200, repeated.body);
    assert.deepEqual(repeated.json(), applied.json());
    assert.equal(mapService.getRevision(USER_ID), 1);
  });

  it("rejects apply when the map changed after preview", async () => {
    const preview = await app.inject({
      method: "POST",
      url: `/api/mcp/v1/users/${USER_ID}/batch/preview`,
      headers: { "x-kw-mcp-token": TOKEN },
      payload: { items: [items[0]] },
    });
    const token = (preview.json() as { preview_token: string }).preview_token;
    await mapService.addNode(USER_ID, "math", { id: "other-topic", label: "其他" });
    mapService.bumpRevision(USER_ID);

    const applied = await app.inject({
      method: "POST",
      url: `/api/mcp/v1/users/${USER_ID}/batch/apply`,
      headers: { "x-kw-mcp-token": TOKEN },
      payload: { preview_token: token, idempotency_key: "stale-batch", items: [items[0]], confirm: true },
    });
    assert.equal(applied.statusCode, 409);
    assert.equal(applied.json().code, "REVISION_CONFLICT");
    await assert.rejects(() => mapService.readNode(USER_ID, "math-trig"));
  });

  it("applies a batch in one domain transaction and persists an idempotency receipt", async () => {
    const prevMode = process.env.KW_CONCURRENCY_MODE;
    process.env.KW_CONCURRENCY_MODE = "domain";
    try {
      const preview = await app.inject({
        method: "POST",
        url: `/api/mcp/v1/users/${USER_ID}/batch/preview`,
        headers: { "x-kw-mcp-token": TOKEN },
        payload: { items },
      });
      assert.equal(preview.statusCode, 200, preview.body);
      const previewBody = preview.json() as { preview_token: string; revision: number };
      assert.equal(previewBody.revision, 0);

      const applyPayload = {
        preview_token: previewBody.preview_token,
        idempotency_key: "domain-batch-v1",
        items,
        confirm: true,
      };
      const applied = await app.inject({
        method: "POST",
        url: `/api/mcp/v1/users/${USER_ID}/batch/apply`,
        headers: { "x-kw-mcp-token": TOKEN },
        payload: applyPayload,
      });
      assert.equal(applied.statusCode, 200, applied.body);
      assert.equal(applied.json().revision, 1);
      assert.equal((await mapService.readNode(USER_ID, "math-trig-sine")).label, "正弦");
      const html = await fse.readFile(
        path.join(TEST_DIR, USER_ID, "nodes", "math-trig-sine", "math-trig-sine.html"),
        "utf-8",
      );
      assert.ok(html.includes("正弦"));

      const receiptDir = path.join(resolveInternalPaths(TEST_DIR).receiptsRoot, "mcp-batch");
      const receiptFiles = await fse.readdir(receiptDir);
      assert.equal(receiptFiles.length, 1);
      const receipt = await fse.readJson(path.join(receiptDir, receiptFiles[0]!));
      assert.equal(receipt.version, 1);
      assert.equal(receipt.userId, USER_ID);
      assert.equal(receipt.idempotencyKey, "domain-batch-v1");
      assert.deepEqual(receipt.result, applied.json());
      assert.equal(receipt.requestHash.length, 64);

      const paths = resolveInternalPaths(TEST_DIR);
      assert.deepEqual(await fse.readdir(paths.journalRoot).catch(() => []), []);
      assert.deepEqual(await fse.readdir(paths.stagingRoot).catch(() => []), []);
    } finally {
      if (prevMode === undefined) delete process.env.KW_CONCURRENCY_MODE;
      else process.env.KW_CONCURRENCY_MODE = prevMode;
    }
  });
});
