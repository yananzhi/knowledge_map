import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../../_test-utils.js";
import {
  FIXTURE_MAP_A,
  FIXTURE_MAP_B,
  FIXTURE_PAGE_A,
  FIXTURE_PAGE_B,
  createLegacyV0,
  createTwoMapsV1,
} from "../../test-cases/_fixtures/multi-map/fixtures.js";
import { resolveDataSpace, resolveLayout } from "./paths.js";
import { resolveRequestMapScope } from "./request-scope.js";
import { archiveMap } from "./catalog-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-multi-map-request-scope");

describe("knowledge-maps/request-scope", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("旧布局：dataDir 不变，目录键仍是 userId", async () => {
    await createLegacyV0({ root: TEST_DIR, fingerprint: FIXTURE_PAGE_A });
    const scope = await resolveRequestMapScope(TEST_DIR, "default");
    assert.equal(scope.layout, "v0");
    assert.equal(scope.mapId, null);
    assert.equal(scope.dirKey, "default");
    assert.equal(scope.dataDir, path.resolve(TEST_DIR));
    assert.equal(scope.space, null);
  });

  it("空目录：按 userId 透传（新用户尚未建图）", async () => {
    await fse.ensureDir(TEST_DIR);
    const scope = await resolveRequestMapScope(TEST_DIR, "default");
    assert.equal(scope.layout, "absent");
    assert.equal(scope.dirKey, "default");
    assert.equal(scope.space, null);
  });

  it("新布局显式地图：dataDir=maps 根、目录键=mapId", async () => {
    const fixture = await createTwoMapsV1(TEST_DIR);
    const a = await resolveRequestMapScope(TEST_DIR, "default", { mapId: FIXTURE_MAP_A });
    const b = await resolveRequestMapScope(TEST_DIR, "default", { mapId: FIXTURE_MAP_B });
    assert.equal(a.layout, "v1");
    assert.equal(a.dirKey, FIXTURE_MAP_A);
    assert.equal(a.dataDir, resolveDataSpace(resolveLayout(TEST_DIR), "default").mapsDir);
    assert.equal(a.space?.spaceRoot, fixture.spaceRoot);
    assert.equal(a.mapId, FIXTURE_MAP_A);
    assert.equal(b.mapId, FIXTURE_MAP_B);
  });

  it("新布局旧地址：固定解析到兼容图，不随前台变化", async () => {
    await createTwoMapsV1(TEST_DIR);
    const scope = await resolveRequestMapScope(TEST_DIR, "default");
    assert.equal(scope.mapId, FIXTURE_MAP_A);
    assert.equal(scope.dirKey, FIXTURE_MAP_A);
  });

  it("地图不存在：MAP_NOT_FOUND；非法 mapId：INVALID_REQUEST", async () => {
    await createTwoMapsV1(TEST_DIR);
    await assert.rejects(
      () => resolveRequestMapScope(TEST_DIR, "default", { mapId: "map-nope" }),
      (err: unknown) => (err as { code?: string }).code === "MAP_NOT_FOUND",
    );
    await assert.rejects(
      () => resolveRequestMapScope(TEST_DIR, "default", { mapId: "../escape" }),
      (err: unknown) => (err as { code?: string }).code === "INVALID_REQUEST",
    );
  });

  it("归档图：写入口拒绝，只读入口放行", async () => {
    await createTwoMapsV1(TEST_DIR);
    const layout = resolveLayout(TEST_DIR);
    await archiveMap(layout, "default", FIXTURE_MAP_B);

    await assert.rejects(
      () => resolveRequestMapScope(TEST_DIR, "default", { mapId: FIXTURE_MAP_B }),
      (err: unknown) => (err as { code?: string }).code === "MAP_ARCHIVED",
    );
    const readScope = await resolveRequestMapScope(TEST_DIR, "default", {
      mapId: FIXTURE_MAP_B,
      allowArchived: true,
    });
    assert.equal(readScope.mapId, FIXTURE_MAP_B);
  });
});
