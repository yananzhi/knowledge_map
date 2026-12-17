/**
 * F07/F08 路由层隔离评审回归：预览 → 确认 的绑定完整性与并发。
 */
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

const TEST_DIR = path.join(process.cwd(), "data-test-map-transfer-routes-review");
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
    [B, [{ id: "function", label: "旧函数", ref: "nodes/function/node.json" }]],
  ] as const) {
    await fse.outputJson(path.join(space().mapDirOf(mapId), "map.json"), {
      id: "root", label: mapId, _version: CURRENT_DATA_VERSION,
      _migration_failed: false, children,
    });
  }
  const writeNode = async (mapId: string, node: Record<string, unknown> & { id: string }) => {
    await fse.outputJson(path.join(space().mapDirOf(mapId), "nodes", node.id, "node.json"), {
      children: [], _version: CURRENT_DATA_VERSION, ...node,
    });
  };
  await writeNode(A, { id: "math", label: "数学", children: ["function"] });
  await writeNode(A, {
    id: "function", label: "函数", parent: "math", children: ["linear"],
    html_files: ["intro.html"],
  });
  await fse.outputFile(path.join(space().mapDirOf(A), "nodes/function/intro.html"), "<h1>F</h1>");
  await writeNode(A, { id: "linear", label: "一次函数", parent: "function" });
  await writeNode(B, { id: "function", label: "旧函数" });
}

async function buildApp(): Promise<FastifyInstance> {
  ensureTransferHandlers();
  const app = Fastify({ logger: false });
  await app.register(mapManagementRoutes, { dataDir: TEST_DIR });
  await app.ready();
  return app;
}

async function preview(app: FastifyInstance, type: "copy" | "move", roots: string[]) {
  const res = await app.inject({
    method: "POST",
    url: `/api/users/${USER}/maps/operations/preview`,
    payload: { type, source_map_id: A, target_map_id: B, parent_id: "root", input: { roots } },
  });
  assert.equal(res.statusCode, 201, res.body);
  const body = res.json();
  return { operation_id: body.operation.operation_id as string, preview_token: body.preview.preview_token as string };
}

async function confirm(app: FastifyInstance, op: { operation_id: string; preview_token: string }) {
  return app.inject({
    method: "POST",
    url: `/api/users/${USER}/maps/operations/${op.operation_id}/confirm`,
    payload: { preview_token: op.preview_token },
  });
}

describe("routes/map-transfer F07/F08 评审回归", () => {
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

  // 边界：预览后目标图新增了与子树内节点同名的 ID，ID 分配结果变化必须让确认失效。
  // 挂到已有节点的 children 下（而非 root children），确保 map.children 不变，
  // 从而专门验证 target.id_map 这条绑定，不依赖 target.parent 的 digest 变化。
  it("边界：预览后目标图新增同名节点 → 确认返回 stale 而非静默改写 ID", async () => {
    const op = await preview(app, "copy", ["function"]);
    await fse.outputJson(path.join(space().mapDirOf(B), "nodes/linear/node.json"), {
      id: "linear", label: "同名节点", parent: "function", children: [], _version: CURRENT_DATA_VERSION,
    });
    await fse.outputJson(path.join(space().mapDirOf(B), "nodes/function/node.json"), {
      id: "function", label: "旧函数", children: ["linear"], _version: CURRENT_DATA_VERSION,
    });
    const res = await confirm(app, op);
    // I03 契约：stale 由路由映射为 409 PREVIEW_STALE + differences。
    assert.equal(res.statusCode, 409, res.body);
    const body = res.json();
    assert.equal(body.code, "PREVIEW_STALE", `应返回 PREVIEW_STALE，实际 ${body.code}`);
    assert.ok(
      body.differences.some((d: { key: string }) => d.key === "target.id_map"),
      `differences 应包含 target.id_map，实际 ${JSON.stringify(body.differences)}`,
    );
  });

  // 并发：同一预览重复确认，第二次应幂等返回 completed，且不得重复写节点。
  it("并发：同一 operation 重复确认 → 第二次幂等 completed", async () => {
    const op = await preview(app, "copy", ["function"]);
    const first = await confirm(app, op);
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(first.json().status, "completed");
    const second = await confirm(app, op);
    assert.equal(second.statusCode, 200, second.body);
    assert.equal(second.json().status, "completed");
    const map = await fse.readJson(path.join(space().mapDirOf(B), "map.json"));
    const ids = (map.children as { id: string }[]).map((child) => child.id);
    assert.equal(ids.filter((id) => id === "function-n2").length, 1, "副本不应重复挂载");
  });
});
