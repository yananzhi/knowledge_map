import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyInstance } from "fastify";
import fse from "fs-extra";
import path from "node:path";
import { z } from "zod";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";
import { removeDirWithRetry } from "../_test-utils.js";
import { mapManagementRoutes } from "./map-management.js";
import { ensureCatalog, registerMap } from "../services/knowledge-maps/catalog-service.js";
import { resolveDataSpace, resolveLayout } from "../services/knowledge-maps/paths.js";
import {
  clearMapOperationHandlersForTest,
  registerMapOperationHandler,
  type MapOperationHandler,
} from "../services/knowledge-maps/preview-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-multi-map-operation-routes");
const USER = "default";
const SOURCE = "map-math";
const TARGET = "map-functions";

function layout() {
  return resolveLayout(TEST_DIR);
}

function space() {
  return resolveDataSpace(layout(), USER);
}

const handler: MapOperationHandler = {
  type: "copy",
  input: z.object({ marker: z.string().optional() }),
  async buildPreview(ctx) {
    const fact = await fse
      .readFile(path.join(space().mapDirOf(ctx.targetMapId ?? ""), "fact.txt"), "utf-8")
      .catch(() => "missing");
    return {
      summary: "复制 1 个分支",
      effects: [{ kind: "copy", label: "复制 1 个分支", count: 3 }],
      facts: [{ key: "target.fact", digest: fact }],
      handler_input: { marker: ctx.input.marker ?? null },
      objects: [{ source_id: "function", target_id: "function" }],
    };
  },
  async revalidate(ctx, preview) {
    const fact = await fse
      .readFile(path.join(space().mapDirOf(ctx.targetMapId ?? ""), "fact.txt"), "utf-8")
      .catch(() => "missing");
    const expected = preview.facts[0]?.digest ?? "";
    return fact === expected ? [] : [{ key: "target.fact", label: "目标状态", expected, actual: fact }];
  },
  async buildChanges(ctx) {
    return [
      {
        kind: "create-file",
        target: `maps/${ctx.targetMapId ?? ""}/result.txt`,
        content: "ok",
        requireAbsent: true,
      },
    ];
  },
};

async function seed(): Promise<void> {
  await ensureCatalog({
    layout: layout(),
    userId: USER,
    firstMap: { id: SOURCE, name: "数学", legacy: true },
    now: "2026-01-01T00:00:00.000Z",
  });
  await registerMap(layout(), USER, { name: "函数专题", requestedId: TARGET });
  for (const mapId of [SOURCE, TARGET]) {
    const dir = space().mapDirOf(mapId);
    await fse.outputJson(path.join(dir, "map.json"), {
      id: "root",
      label: mapId,
      _version: CURRENT_DATA_VERSION,
      _migration_failed: false,
      children: [],
    });
    await fse.outputFile(path.join(dir, "fact.txt"), "v1");
  }
}

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(mapManagementRoutes, { dataDir: TEST_DIR });
  await app.ready();
  return app;
}

async function createPreview(app: FastifyInstance) {
  const res = await app.inject({
    method: "POST",
    url: `/api/users/${USER}/maps/operations/preview`,
    payload: {
      type: "copy",
      source_map_id: SOURCE,
      target_map_id: TARGET,
      parent_id: "root",
      input: { marker: "m1" },
    },
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json() as {
    preview: { preview_token: string; operation_id: string };
    operation: { operation_id: string; request_digest: string };
  };
}

describe("routes/map-management operations (I03.4)", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    clearMapOperationHandlersForTest();
    registerMapOperationHandler(handler);
    await seed();
    app = await buildApp();
  });

  afterEach(async () => {
    await app.close();
    clearMapOperationHandlersForTest();
    await removeDirWithRetry(TEST_DIR);
  });

  it("POST /maps/operations/preview 合法 → 201，返回 preview + operation", async () => {
    const body = await createPreview(app);
    assert.equal(body.preview.operation_id, body.operation.operation_id);
    assert.match(body.preview.preview_token, /^[0-9a-f-]{36}$/);
    assert.match(body.operation.request_digest, /^[a-f0-9]{64}$/);
  });

  it("未注册类型 → 400 INVALID_REQUEST", async () => {
    clearMapOperationHandlersForTest();
    const res = await app.inject({
      method: "POST",
      url: `/api/users/${USER}/maps/operations/preview`,
      payload: { type: "copy", source_map_id: SOURCE, target_map_id: TARGET, input: {} },
    });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().code, "INVALID_REQUEST");
  });

  it("POST confirm 成功 → 200 completed", async () => {
    const body = await createPreview(app);
    const res = await app.inject({
      method: "POST",
      url: `/api/users/${USER}/maps/operations/${body.operation.operation_id}/confirm`,
      payload: { preview_token: body.preview.preview_token },
    });
    assert.equal(res.statusCode, 200, res.body);
    const confirmed = res.json();
    assert.equal(confirmed.status, "completed");
    assert.equal(confirmed.operation.status, "completed");
  });

  it("confirm stale → 409 PREVIEW_STALE + differences", async () => {
    const body = await createPreview(app);
    await fse.writeFile(path.join(space().mapDirOf(TARGET), "fact.txt"), "v2");
    const res = await app.inject({
      method: "POST",
      url: `/api/users/${USER}/maps/operations/${body.operation.operation_id}/confirm`,
      payload: { preview_token: body.preview.preview_token },
    });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().code, "PREVIEW_STALE");
    assert.equal(res.json().differences[0].key, "target.fact");
  });

  it("confirm token 错 → 404 PREVIEW_NOT_FOUND", async () => {
    const body = await createPreview(app);
    const res = await app.inject({
      method: "POST",
      url: `/api/users/${USER}/maps/operations/${body.operation.operation_id}/confirm`,
      payload: { preview_token: "wrong" },
    });
    assert.equal(res.statusCode, 404);
    assert.equal(res.json().code, "PREVIEW_NOT_FOUND");
  });

  it("POST cancel → 200 cancelled", async () => {
    const body = await createPreview(app);
    const res = await app.inject({
      method: "POST",
      url: `/api/users/${USER}/maps/operations/${body.operation.operation_id}/cancel`,
      payload: { preview_token: body.preview.preview_token },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().operation.status, "cancelled");
  });

  it("GET /maps/operations 支持 status/type/map 过滤与 limit/offset", async () => {
    const first = await createPreview(app);
    await app.inject({
      method: "POST",
      url: `/api/users/${USER}/maps/operations/${first.operation.operation_id}/confirm`,
      payload: { preview_token: first.preview.preview_token },
    });
    await createPreview(app);

    const all = await app.inject({
      method: "GET",
      url: `/api/users/${USER}/maps/operations`,
    });
    assert.equal(all.statusCode, 200, all.body);
    assert.equal(all.json().total, 2);
    assert.equal(all.json().operations.length, 2);
    assert.equal(all.json().operations[0].source_map_name, "数学");
    assert.equal(all.json().operations[0].target_map_name, "函数专题");

    const completed = await app.inject({
      method: "GET",
      url: `/api/users/${USER}/maps/operations?status=completed`,
    });
    assert.equal(completed.json().total, 1);
    assert.equal(completed.json().operations[0].operation.status, "completed");

    const byMap = await app.inject({
      method: "GET",
      url: `/api/users/${USER}/maps/operations?map_id=${TARGET}`,
    });
    assert.equal(byMap.json().total, 2);

    const paged = await app.inject({
      method: "GET",
      url: `/api/users/${USER}/maps/operations?limit=1&offset=1`,
    });
    assert.equal(paged.json().total, 2);
    assert.equal(paged.json().operations.length, 1);
  });

  it("GET /maps/operations/:id 详情含预览摘要、不含 token；不存在 → 404", async () => {
    const body = await createPreview(app);
    const res = await app.inject({
      method: "GET",
      url: `/api/users/${USER}/maps/operations/${body.operation.operation_id}`,
    });
    assert.equal(res.statusCode, 200, res.body);
    const detail = res.json();
    assert.equal(detail.has_preview, true);
    assert.equal(detail.preview.effects[0].label, "复制 1 个分支");
    assert.equal(JSON.stringify(detail).includes(body.preview.preview_token), false);

    const missing = await app.inject({
      method: "GET",
      url: `/api/users/${USER}/maps/operations/op-missing-1`,
    });
    assert.equal(missing.statusCode, 404);
  });
});
