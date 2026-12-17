import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";
import { removeDirWithRetry } from "../../../_test-utils.js";
import {
  FIXTURE_MAP_A,
  FIXTURE_MAP_B,
  FIXTURE_PAGE_A,
  FIXTURE_PAGE_B,
  createCorruptLegacy,
  createFutureLegacy,
  createLegacyV0,
  createTwoMapsV1,
  readFixtureCatalog,
  readValidatedMap,
} from "./fixtures.js";
import { migrateUserLayout } from "../../../services/knowledge-maps/layout-migration.js";
import { LEGACY_MAP_ID } from "../../../services/knowledge-maps/layout-migration.js";
import { resolveDataSpace, resolveLayout } from "../../../services/knowledge-maps/paths.js";

const TEST_DIR = path.join(process.cwd(), "data-test-multi-map-fixtures");

describe("test-cases/_fixtures/multi-map", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("V1 双图样本：schema 可解析，A/B 同名对象指纹不同", async () => {
    const fixture = await createTwoMapsV1(TEST_DIR);
    const catalog = await readFixtureCatalog(fixture.catalogPath);
    assert.equal(catalog.compat_map_id, FIXTURE_MAP_A);
    assert.equal(catalog.maps.length, 2);

    const a = await readValidatedMap(fixture.mapA.dir);
    const b = await readValidatedMap(fixture.mapB.dir);
    assert.equal(a.node.id, b.node.id, "同名节点");
    assert.equal(a.node.primary_html_file, "intro.html");
    assert.notEqual(a.mastery.mastery, b.mastery.mastery);
    assert.equal(await fse.readFile(fixture.mapA.pagePath, "utf-8"), `<html><body><h1>${FIXTURE_PAGE_A}</h1></body></html>`);
    assert.equal(await fse.readFile(fixture.mapB.pagePath, "utf-8"), `<html><body><h1>${FIXTURE_PAGE_B}</h1></body></html>`);
    assert.equal(await fse.pathExists(fixture.sharedConfigPath), true);
  });

  it("V15 旧布局样本可被布局迁移接管，指纹保留", async () => {
    const legacy = await createLegacyV0({ root: TEST_DIR, fingerprint: FIXTURE_PAGE_A });
    const result = await migrateUserLayout({ dataRoot: TEST_DIR, userId: legacy.userId, gitMode: "none" });
    assert.equal(result.status?.status, "completed");
    const space = resolveDataSpace(resolveLayout(TEST_DIR), legacy.userId);
    assert.equal(
      await fse.readFile(
        path.join(space.mapDirOf(LEGACY_MAP_ID), "nodes", "function", "intro.html"),
        "utf-8",
      ),
      `<html><body><h1>${FIXTURE_PAGE_A}</h1></body></html>`,
    );
  });

  it("V14 旧布局样本迁移到当前版本", async () => {
    await createLegacyV0({ root: TEST_DIR, dataVersion: 14 });
    const result = await migrateUserLayout({ dataRoot: TEST_DIR, userId: "default", gitMode: "none" });
    assert.equal(result.status?.status, "completed");
    assert.equal(result.status?.business_from_version, 14);
    assert.equal(result.status?.business_to_version, CURRENT_DATA_VERSION);
  });

  it("缺少 _version 旧样本按 V1 处理", async () => {
    await createLegacyV0({ root: TEST_DIR, dataVersion: null });
    const result = await migrateUserLayout({ dataRoot: TEST_DIR, userId: "default", gitMode: "none" });
    assert.equal(result.status?.status, "completed");
    assert.equal(result.status?.business_from_version, 1);
  });

  it("损坏 / 未来版本样本返回明确失败", async () => {
    await createCorruptLegacy(TEST_DIR);
    const corrupt = await migrateUserLayout({ dataRoot: TEST_DIR, userId: "default", gitMode: "none" });
    assert.equal(corrupt.status?.status, "failed");

    await removeDirWithRetry(TEST_DIR);
    await createFutureLegacy(TEST_DIR);
    const future = await migrateUserLayout({ dataRoot: TEST_DIR, userId: "default", gitMode: "none" });
    assert.equal(future.status?.status, "failed");
    assert.match(future.status?.error ?? "", /99/);
  });
});
