import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyInstance } from "fastify";
import fse from "fs-extra";
import path from "node:path";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";
import { removeDirWithRetry } from "../_test-utils.js";
import { mapManagementRoutes } from "./map-management.js";
import { ensureTransferHandlers } from "../services/map-transfer/transfer-service.js";
import { ensureCatalog, registerMap } from "../services/knowledge-maps/catalog-service.js";
import { resolveDataSpace, resolveLayout } from "../services/knowledge-maps/paths.js";

const TEST_DIR = path.join(process.cwd(), "data-test-map-transfer-routes");
const USER = "default";
const A = "map-math";
const B = "map-functions";

function layout() {
  return resolveLayout(TEST_DIR);
}

function space() {
  return resolveDataSpace(layout(), USER);
}

async function seed(): Promise<void> {
  await ensureCatalog({
    layout: layout(),
    userId: USER,
    firstMap: { id: A, name: "数学", legacy: true },
    now: "2026-01-01T00:00:00.000Z",
  });
  await registerMap(layout(), USER, { name: "函数专题", requestedId: B });
  for (const [mapId, children] of [
    [A, [{ id: "math", label: "数学", ref: "nodes/math/node.json" }]],
    [B, []],
  ] as const) {
    await fse.outputJson(path.join(space().mapDirOf(mapId), "map.json"), {
      id: "root",
      label: mapId,
      _version: CURRENT_DATA_VERSION,
      _migration_failed: false,
      children,
    });
  }
  await fse.outputJson(path.join(space().mapDirOf(A), "nodes/math/node.json"), {
    id: "math",
    label: "数学",
    children: ["function"],
    _version: CURRENT_DATA_VERSION,
  });
  await fse.outputJson(path.join(space().mapDirOf(A), "nodes/function/node.json"), {
    id: "function",
    label: "函数",
    parent: "math",
    children: [],
    html_files: ["intro.html"],
    _version: CURRENT_DATA_VERSION,
  });
  await fse.outputFile(path.join(space().mapDirOf(A), "nodes/function/intro.html"), "<h1>F</h1>");
}

async function buildApp(): Promise<FastifyInstance> {
  ensureTransferHandlers();
  const app = Fastify({ logger: false });
  await app.register(mapManagementRoutes, { dataDir: TEST_DIR });
  await app.ready();
  return app;
}

async function preview(
  app: FastifyInstance,
  type: "copy" | "move",
  roots: string[],
): Promise<{ operation_id: string; preview_token: string }> {
  const res = await app.inject({
    method: "POST",
    url: `/api/users/${USER}/maps/operations/preview`,
    payload: {
      type,
      source_map_id: A,
      target_map_id: B,
      parent_id: "root",
      input: { roots },
    },
  });
  assert.equal(res.statusCode, 201, res.body);
  const body = res.json();
  return { operation_id: body.operation.operation_id, preview_token: body.preview.preview_token };
}

async function confirm(app: FastifyInstance, op: { operation_id: string; preview_token: string }) {
  const res = await app.inject({
    method: "POST",
    url: `/api/users/${USER}/maps/operations/${op.operation_id}/confirm`,
    payload: { preview_token: op.preview_token },
  });
  return res;
}

describe("routes/map-transfer F07/F08", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await seed();
    app = await buildApp();
  });

  afterEach(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  it("copy：预览 + 确认 → 目标节点与页面存在，源不变", async () => {
    const op = await preview(app, "copy", ["function"]);
    const res = await confirm(app, op);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().status, "completed");
    assert.equal(
      await fse.pathExists(path.join(space().mapDirOf(B), "nodes/function/node.json")),
      true,
    );
    assert.equal(
      await fse.pathExists(path.join(space().mapDirOf(A), "nodes/function/node.json")),
      true,
    );
  });

  it("move：确认后源目录消失、目标出现", async () => {
    const op = await preview(app, "move", ["function"]);
    const res = await confirm(app, op);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(await fse.pathExists(path.join(space().mapDirOf(A), "nodes/function")), false);
    assert.equal(
      await fse.pathExists(path.join(space().mapDirOf(B), "nodes/function/node.json")),
      true,
    );
  });

  it("copy-undo：确认后副本删除", async () => {
    const copied = await preview(app, "copy", ["function"]);
    assert.equal((await confirm(app, copied)).statusCode, 200);
    const undoRes = await app.inject({
      method: "POST",
      url: `/api/users/${USER}/maps/operations/preview`,
      payload: {
        type: "copy-undo",
        source_map_id: A,
        target_map_id: B,
        parent_id: "root",
        input: { original_operation_id: copied.operation_id },
      },
    });
    assert.equal(undoRes.statusCode, 201, undoRes.body);
    const undo = undoRes.json();
    const res = await app.inject({
      method: "POST",
      url: `/api/users/${USER}/maps/operations/${undo.operation.operation_id}/confirm`,
      payload: { preview_token: undo.preview.preview_token },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(await fse.pathExists(path.join(space().mapDirOf(B), "nodes/function")), false);
  });
});
