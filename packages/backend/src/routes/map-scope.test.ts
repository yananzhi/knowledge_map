import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyInstance } from "fastify";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "../services/map-service.js";
import { archiveMap } from "../services/knowledge-maps/catalog-service.js";
import { resolveDataSpace, resolveLayout } from "../services/knowledge-maps/paths.js";
import { mapRoutes } from "./map.js";
import { pageRoutes } from "./pages.js";
import { registerMapScopeHook, rewriteExplicitMapRequest } from "./request-scope.js";
import {
  FIXTURE_MAP_A,
  FIXTURE_MAP_B,
  FIXTURE_PAGE_A,
  FIXTURE_PAGE_B,
  createTwoMapsV1,
} from "../test-cases/_fixtures/multi-map/fixtures.js";

const TEST_DIR = path.join(process.cwd(), "data-test-multi-map-map-scope-routes");

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false, rewriteUrl: rewriteExplicitMapRequest });
  await registerMapScopeHook(app, TEST_DIR);
  app.decorate("mapService", new MapService(TEST_DIR));
  await app.register(mapRoutes);
  await app.register(pageRoutes);
  await app.ready();
  return app;
}

function pagePath(mapId: string, fileName = "intro.html"): string {
  return `/api/users/default/maps/${mapId}/pages/function/${fileName}`;
}

describe("routes/map-scope（A/B 同名对象隔离）", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await createTwoMapsV1(TEST_DIR);
    app = await buildApp();
  });

  afterEach(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  it("显式地图地址读取各自的树（A≠B）", async () => {
    const a = await app.inject({ method: "GET", url: `/api/users/default/maps/${FIXTURE_MAP_A}/map` });
    const b = await app.inject({ method: "GET", url: `/api/users/default/maps/${FIXTURE_MAP_B}/map` });
    assert.equal(a.statusCode, 200, a.body);
    assert.equal(b.statusCode, 200, b.body);
    assert.equal(a.json().label, "数学");
    assert.equal(b.json().label, "函数专题");
  });

  it("同名页面按地图返回不同内容（指纹）", async () => {
    const a = await app.inject({ method: "GET", url: pagePath(FIXTURE_MAP_A) });
    const b = await app.inject({ method: "GET", url: pagePath(FIXTURE_MAP_B) });
    assert.equal(a.statusCode, 200, a.body);
    assert.equal(b.statusCode, 200, b.body);
    assert.match(a.body, new RegExp(FIXTURE_PAGE_A));
    assert.match(b.body, new RegExp(FIXTURE_PAGE_B));
    assert.doesNotMatch(a.body, new RegExp(FIXTURE_PAGE_B));
  });

  it("旧地址只读兼容图（A），不会读到前台地图 B", async () => {
    const legacy = await app.inject({ method: "GET", url: "/api/pages/default/function/intro.html" });
    assert.equal(legacy.statusCode, 200, legacy.body);
    assert.match(legacy.body, new RegExp(FIXTURE_PAGE_A));

    const legacyMap = await app.inject({ method: "GET", url: "/api/map/default" });
    assert.equal(legacyMap.statusCode, 200, legacyMap.body);
    assert.equal(legacyMap.json().label, "数学");
  });

  it("写 A 不影响 B（同名节点各自落盘）", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/users/default/maps/${FIXTURE_MAP_B}/map/nodes`,
      payload: { parentId: "function", node: { id: "derivative", label: "导数" } },
    });
    assert.equal(res.statusCode, 200, res.body);

    const space = resolveDataSpace(resolveLayout(TEST_DIR), "default");
    assert.equal(
      await fse.pathExists(path.join(space.mapDirOf(FIXTURE_MAP_B), "nodes", "derivative", "node.json")),
      true,
    );
    assert.equal(
      await fse.pathExists(path.join(space.mapDirOf(FIXTURE_MAP_A), "nodes", "derivative", "node.json")),
      false,
    );
    const b = await app.inject({ method: "GET", url: `/api/users/default/maps/${FIXTURE_MAP_B}/map` });
    assert.ok(b.json().nodes.derivative);
    const a = await app.inject({ method: "GET", url: `/api/users/default/maps/${FIXTURE_MAP_A}/map` });
    assert.equal(a.json().nodes.derivative, undefined);
  });

  it("不存在的地图返回 404 + code；归档图写入口 409", async () => {
    const missing = await app.inject({
      method: "GET",
      url: "/api/users/default/maps/map-nope/map",
    });
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.json().code, "MAP_NOT_FOUND");

    await archiveMap(resolveLayout(TEST_DIR), "default", FIXTURE_MAP_B);
    const write = await app.inject({
      method: "POST",
      url: `/api/users/default/maps/${FIXTURE_MAP_B}/map/nodes`,
      payload: { parentId: "root", node: { id: "new-node", label: "新" } },
    });
    assert.equal(write.statusCode, 409);
    assert.equal(write.json().code, "MAP_ARCHIVED");

    const read = await app.inject({
      method: "GET",
      url: `/api/users/default/maps/${FIXTURE_MAP_B}/map`,
    });
    assert.equal(read.statusCode, 200, read.body);
  });
});
