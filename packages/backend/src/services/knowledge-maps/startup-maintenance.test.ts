import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../../_test-utils.js";
import {
  FIXTURE_MAP_A,
  FIXTURE_PAGE_A,
  FIXTURE_USER,
  createCorruptLegacy,
  createLegacyV0,
  createTwoMapsV1,
  readFixtureCatalog,
} from "../../test-cases/_fixtures/multi-map/fixtures.js";
import {
  LEGACY_MAP_ID,
  detectUserLayout,
  readMigrationStatus,
} from "./layout-migration.js";
import { listDataScopes, resolveDataSpace, resolveLayout } from "./paths.js";
import { runStartupMaintenance } from "./startup-maintenance.js";

const TEST_DIR = path.join(process.cwd(), "data-test-multi-map-startup");

describe("knowledge-maps/startup-maintenance", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("旧布局 → V1：保留原目录、共享设置拆分、兼容图可读", async () => {
    const legacy = await createLegacyV0({
      root: TEST_DIR,
      fingerprint: FIXTURE_PAGE_A,
      withGit: true,
    });

    const result = await runStartupMaintenance(TEST_DIR);

    assert.equal(await detectUserLayout(TEST_DIR, FIXTURE_USER), "v1");
    assert.ok(result.layoutMigrations.statuses.length >= 1, "应记录布局迁移状态");
    assert.equal(result.layoutMigrations.statuses[0]?.status, "completed");

    // 原目录保留（设计：迁移只复制，不删源）
    assert.equal(await fse.pathExists(legacy.mapPath), true);

    const space = resolveDataSpace(resolveLayout(TEST_DIR), FIXTURE_USER);
    const catalog = await readFixtureCatalog(space.catalogPath);
    assert.equal(catalog.maps.length, 1);
    assert.equal(catalog.maps[0]?.id, LEGACY_MAP_ID);
    assert.equal(catalog.compat_map_id, LEGACY_MAP_ID);

    // 共享设置搬到 settings/，地图数据搬到 maps/<legacy>/
    assert.equal(await fse.pathExists(space.settingsConfigPath), true);
    assert.equal(await fse.pathExists(path.join(space.skillsDir, "demo", "SKILL.md")), true);
    assert.equal(await fse.pathExists(path.join(space.dependencyGraphDir, "math.json")), true);
    const pagePath = path.join(
      space.mapDirOf(LEGACY_MAP_ID),
      "nodes",
      "function",
      "intro.html",
    );
    assert.match(await fse.readFile(pagePath, "utf-8"), new RegExp(FIXTURE_PAGE_A));
  });

  it("重复启动幂等：不再新增地图，也不报错", async () => {
    await createLegacyV0({ root: TEST_DIR, withGit: true });
    await runStartupMaintenance(TEST_DIR);
    const second = await runStartupMaintenance(TEST_DIR);

    const space = resolveDataSpace(resolveLayout(TEST_DIR), FIXTURE_USER);
    const catalog = await readFixtureCatalog(space.catalogPath);
    assert.equal(catalog.maps.length, 1);
    assert.equal(
      second.layoutMigrations.statuses.filter((s) => s.status === "completed").length,
      0,
    );
  });

  it("坏旧数据：启动不抛错，旧布局仍可用并记录失败状态", async () => {
    await createCorruptLegacy(TEST_DIR);
    const result = await runStartupMaintenance(TEST_DIR);

    assert.equal(await detectUserLayout(TEST_DIR, FIXTURE_USER), "v0");
    const status = await readMigrationStatus(TEST_DIR, FIXTURE_USER);
    assert.equal(status?.status, "failed");
    assert.ok(result.layoutMigrations.statuses.some((s) => s.status === "failed"));
  });

  it("listDataScopes：已迁移用户只枚举 V1 地图，不回落到保留的旧目录", async () => {
    await createLegacyV0({ root: TEST_DIR, withGit: true });
    await runStartupMaintenance(TEST_DIR);
    await createTwoMapsV1(TEST_DIR, "second-user");

    const scopes = await listDataScopes(TEST_DIR);
    const v1 = scopes.filter((s) => s.layout === "v1");
    const v0 = scopes.filter((s) => s.layout === "v0");

    assert.equal(v0.length, 0, "旧目录保留但不再作为活动范围");
    assert.deepEqual(
      v1.map((s) => `${s.userId}/${s.mapId}`).sort(),
      [`${FIXTURE_USER}/${LEGACY_MAP_ID}`, `second-user/${FIXTURE_MAP_A}`, "second-user/map-b"].sort(),
    );
    const first = v1.find((s) => s.userId === "second-user" && s.mapId === FIXTURE_MAP_A);
    assert.equal(first?.dataDir, resolveDataSpace(resolveLayout(TEST_DIR), "second-user").mapsDir);
  });
});
