import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyInstance } from "fastify";
import fse from "fs-extra";
import path from "node:path";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";
import { removeDirWithRetry } from "../_test-utils.js";
import { mapManagementRoutes } from "./map-management.js";
import { ensureCatalog } from "../services/knowledge-maps/catalog-service.js";
import { resolveDataSpace, resolveLayout } from "../services/knowledge-maps/paths.js";

const TEST_DIR = path.join(process.cwd(), "data-test-multi-map-routes");

function layout() {
  return resolveLayout(TEST_DIR);
}

function space() {
  return resolveDataSpace(layout(), "default");
}

async function seedV1(): Promise<void> {
  const l = layout();
  await ensureCatalog({
    layout: l,
    userId: "default",
    firstMap: { id: "map-math", name: "数学", legacy: true },
    now: "2026-01-01T00:00:00.000Z",
  });
  const s = space();
  await fse.outputJson(path.join(s.mapDirOf("map-math"), "map.json"), {
    id: "root",
    label: "数学",
    _version: CURRENT_DATA_VERSION,
    _migration_failed: false,
    children: [],
  });
}

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(mapManagementRoutes, { dataDir: TEST_DIR });
  await app.ready();
  return app;
}

describe("routes/map-management", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    app = await buildApp();
  });

  afterEach(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  it("GET /maps 返回布局、清单与兼容图", async () => {
    await seedV1();
    const res = await app.inject({ method: "GET", url: "/api/users/default/maps" });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.layout, "v1");
    assert.equal(body.compat_map_id, "map-math");
    assert.equal(body.maps.length, 1);
    assert.equal(body.maps[0].legacy, true);
    assert.equal(body.maps[0].is_compat, true);
    assert.equal(body.migration, null);
  });

  it("旧布局返回 v0 且清单为空（前端据此显示迁移入口）", async () => {
    await fse.outputJson(path.join(TEST_DIR, "default", "map.json"), { _version: 15 });
    const res = await app.inject({ method: "GET", url: "/api/users/default/maps" });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.layout, "v0");
    assert.deepEqual(body.maps, []);
    assert.equal(body.compat_map_id, null);
  });

  it("POST /maps 建图：真实空目录 + 根节点 + 完成的操作记录", async () => {
    await seedV1();
    const res = await app.inject({
      method: "POST",
      url: "/api/users/default/maps",
      payload: { name: "函数专题" },
    });
    assert.equal(res.statusCode, 201, res.body);
    const body = res.json();
    assert.match(body.map.id, /^map-/);
    assert.equal(body.map.name, "函数专题");
    assert.equal(body.map.status, "active");
    assert.ok(body.operation_id);

    const mapDir = space().mapDirOf(body.map.id);
    const map = await fse.readJson(path.join(mapDir, "map.json"));
    assert.equal(map.label, "函数专题");
    assert.deepEqual(map.children, []);
    assert.equal(map._version, CURRENT_DATA_VERSION);
    assert.equal(await fse.pathExists(path.join(mapDir, "nodes")), true);

    const operationFile = space().operationPathOf(body.operation_id);
    const op = await fse.readJson(operationFile);
    assert.equal(op.operation.status, "completed");
    assert.equal(op.operation.type, "create-map");

    const list = (await app.inject({ method: "GET", url: "/api/users/default/maps" })).json();
    assert.equal(list.maps.length, 2);
  });

  it("同名 / 空名创建被拒绝", async () => {
    await seedV1();
    const dup = await app.inject({
      method: "POST",
      url: "/api/users/default/maps",
      payload: { name: "数学" },
    });
    assert.equal(dup.statusCode, 409);
    assert.equal(dup.json().code, "MAP_NAME_CONFLICT");

    const empty = await app.inject({
      method: "POST",
      url: "/api/users/default/maps",
      payload: { name: "   " },
    });
    assert.equal(empty.statusCode, 400);
    assert.equal(empty.json().code, "INVALID_REQUEST");

    // 失败没有留下半张图
    const list = (await app.inject({ method: "GET", url: "/api/users/default/maps" })).json();
    assert.equal(list.maps.length, 1);
  });

  it("PATCH 改名只改显示名，ID 与目录不变", async () => {
    await seedV1();
    const res = await app.inject({
      method: "PATCH",
      url: "/api/users/default/maps/map-math",
      payload: { name: "数学（新）" },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().map.name, "数学（新）");
    assert.equal(res.json().map.id, "map-math");
    assert.equal(await fse.pathExists(path.join(space().mapDirOf("map-math"), "map.json")), true);

    const dup = await app.inject({
      method: "PATCH",
      url: "/api/users/default/maps/map-math",
      payload: { name: "  " },
    });
    assert.equal(dup.statusCode, 400);
  });

  it("归档拒绝最后一张图；归档后可恢复", async () => {
    await seedV1();
    const created = await app.inject({
      method: "POST",
      url: "/api/users/default/maps",
      payload: { name: "函数专题" },
    });
    const mapId = created.json().map.id as string;

    const last = await app.inject({
      method: "POST",
      url: "/api/users/default/maps/map-math/archive",
    });
    // 有两张图时归档兼容图是允许的；先归档新图，再验证最后一张保护
    assert.equal(last.statusCode, 200);

    const lastActive = await app.inject({
      method: "POST",
      url: `/api/users/default/maps/${mapId}/archive`,
    });
    assert.equal(lastActive.statusCode, 409);
    assert.equal(lastActive.json().code, "LAST_ACTIVE_MAP");

    const restored = await app.inject({
      method: "POST",
      url: "/api/users/default/maps/map-math/restore",
      payload: {},
    });
    assert.equal(restored.statusCode, 200);
    assert.equal(restored.json().map.status, "active");
  });

  it("恢复遇同名要求改名", async () => {
    await seedV1();
    const b = await app.inject({
      method: "POST",
      url: "/api/users/default/maps",
      payload: { name: "函数专题" },
    });
    const mapId = b.json().map.id as string;
    await app.inject({ method: "POST", url: `/api/users/default/maps/${mapId}/archive` });
    const c = await app.inject({
      method: "POST",
      url: "/api/users/default/maps",
      payload: { name: "函数专题" },
    });
    assert.equal(c.statusCode, 201);

    const conflict = await app.inject({
      method: "POST",
      url: `/api/users/default/maps/${mapId}/restore`,
      payload: {},
    });
    assert.equal(conflict.statusCode, 409);
    assert.equal(conflict.json().code, "MAP_NAME_CONFLICT");

    const renamed = await app.inject({
      method: "POST",
      url: `/api/users/default/maps/${mapId}/restore`,
      payload: { name: "函数复习" },
    });
    assert.equal(renamed.statusCode, 200);
    assert.equal(renamed.json().map.name, "函数复习");
    assert.equal(renamed.json().map.id, mapId);
  });

  it("非法 userId / 不存在的 mapId 返回明确错误", async () => {
    const bad = await app.inject({ method: "GET", url: "/api/users/a.b/maps" });
    assert.equal(bad.statusCode, 400);
    assert.equal(bad.json().code, "INVALID_REQUEST");

    await seedV1();
    const missing = await app.inject({
      method: "GET",
      url: "/api/users/default/maps/map-nope",
    });
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.json().code, "MAP_NOT_FOUND");
  });

  it("未迁移的数据空间建图返回 MAP_NOT_FOUND，且不写目录", async () => {
    await fse.outputJson(path.join(TEST_DIR, "default", "map.json"), { _version: 15 });
    const res = await app.inject({
      method: "POST",
      url: "/api/users/default/maps",
      payload: { name: "函数专题" },
    });
    assert.equal(res.statusCode, 404);
    assert.equal(res.json().code, "MAP_NOT_FOUND");
    assert.equal(
      await fse.pathExists(path.join(TEST_DIR, "_knowledge-maps", "default", "maps")),
      false,
    );
  });

  it("迁移状态查询 + 重试接管旧图", async () => {
    await fse.outputJson(path.join(TEST_DIR, "default", "map.json"), {
      id: "root",
      label: "知识地图",
      _version: 15,
      children: [],
    });
    await fse.outputJson(path.join(TEST_DIR, "default", "nodes", "function", "node.json"), {
      id: "function",
      label: "函数",
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
      node_type: "knowledge",
      html_files: [],
      guidance: null,
      primary_html_file: null,
      link_target: null,
      _version: 15,
    });

    const before = await app.inject({
      method: "GET",
      url: "/api/users/default/maps/migration",
    });
    assert.equal(before.json().layout, "v0");

    const retry = await app.inject({
      method: "POST",
      url: "/api/users/default/maps/migration/retry",
    });
    assert.equal(retry.statusCode, 200, retry.body);
    const body = retry.json();
    assert.equal(body.migrated, true);
    assert.equal(body.layout, "v1");
    assert.equal(body.migration.status, "completed");

    const list = (await app.inject({ method: "GET", url: "/api/users/default/maps" })).json();
    assert.equal(list.maps.length, 1);
    assert.equal(list.maps[0].legacy, true);
  });

  it("接入已有目录：preview 只读统计，import 新建地图并登记清单", async () => {
    await seedV1();
    const source = path.join(TEST_DIR, "old-pc", "default");
    await fse.outputJson(path.join(source, "map.json"), {
      id: "root",
      label: "旧数学",
      _version: CURRENT_DATA_VERSION,
      children: [{ id: "fraction", label: "分数", ref: "nodes/fraction/node.json" }],
    });
    await fse.outputJson(path.join(source, "nodes", "fraction", "node.json"), {
      id: "fraction",
      label: "分数",
      _version: CURRENT_DATA_VERSION,
    });
    await fse.outputFile(
      path.join(source, "nodes", "fraction", "intro.html"),
      "<html>KW_ROUTE_F05</html>",
    );

    const preview = await app.inject({
      method: "POST",
      url: "/api/users/default/maps/import/preview",
      payload: { source_dir: source },
    });
    assert.equal(preview.statusCode, 200, preview.body);
    assert.equal(preview.json().preview.map_name, "旧数学");
    assert.equal(preview.json().preview.node_count, 1);
    assert.equal(preview.json().preview.page_count, 1);

    const imported = await app.inject({
      method: "POST",
      url: "/api/users/default/maps/import",
      payload: { source_dir: source },
    });
    assert.equal(imported.statusCode, 201, imported.body);
    const body = imported.json();
    assert.equal(body.map.name, "旧数学");
    assert.match(body.operation_id, /^op-/);

    const mapDir = space().mapDirOf(body.map.id as string);
    assert.equal(
      await fse.pathExists(path.join(mapDir, "nodes", "fraction", "intro.html")),
      true,
    );
    const list = (await app.inject({ method: "GET", url: "/api/users/default/maps" })).json();
    assert.equal(list.maps.length, 2);
  });
});
