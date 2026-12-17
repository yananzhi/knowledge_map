import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../../_test-utils.js";
import { resolveLayout } from "./paths.js";
import {
  archiveMap,
  deriveMapId,
  ensureCatalog,
  isMapErrorCode,
  listMapSummaries,
  readCatalog,
  registerMap,
  renameMap,
  restoreMap,
  updateCatalog,
} from "./catalog-service.js";
import { resolveCompatMapScope, resolveMapScope } from "./map-scope.js";

const TEST_DIR = path.join(process.cwd(), "data-test-multi-map-catalog");

function layoutOf(dir: string) {
  return resolveLayout(dir);
}

async function seedCatalog(layout = layoutOf(TEST_DIR)) {
  return ensureCatalog({
    layout,
    userId: "default",
    firstMap: { id: "map-math", name: "数学", legacy: true },
    now: "2026-01-01T00:00:00.000Z",
  });
}

describe("knowledge-maps/catalog-service", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("ensureCatalog 写定兼容图 ID，且幂等", async () => {
    const layout = layoutOf(TEST_DIR);
    const first = await seedCatalog(layout);
    assert.equal(first.catalog.compat_map_id, "map-math");
    assert.equal(first.catalog.maps.length, 1);
    assert.equal(first.catalog.maps[0].legacy, true);

    const second = await ensureCatalog({
      layout,
      userId: "default",
      firstMap: { id: "map-other", name: "另一张" },
    });
    assert.equal(second.catalog.compat_map_id, "map-math");
    assert.equal(second.catalog.maps.length, 1);
  });

  it("清单落盘为 JSON，且写的不是半截文件", async () => {
    const layout = layoutOf(TEST_DIR);
    await seedCatalog(layout);
    const raw = await fse.readJson(path.join(TEST_DIR, "_knowledge-maps", "default", "catalog.json"));
    assert.equal(raw.layout_version, 1);
    assert.equal(raw.data_space, "default");
    const leftovers = (await fse.readdir(path.join(TEST_DIR, "_knowledge-maps", "default"))).filter((n) =>
      n.includes(".tmp-"),
    );
    assert.deepEqual(leftovers, []);
  });

  it("未知/超前布局版本明确拒绝", async () => {
    const layout = layoutOf(TEST_DIR);
    const dir = path.join(TEST_DIR, "_knowledge-maps", "default");
    await fse.ensureDir(dir);
    await fse.writeJson(path.join(dir, "catalog.json"), {
      layout_version: 9,
      data_space: "default",
      maps: [],
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    });
    await assert.rejects(
      () => readCatalog(layout, "default"),
      (err: unknown) => isMapErrorCode(err, "LAYOUT_UNKNOWN"),
    );
  });

  it("同名地图拒绝创建；改名同样判重", async () => {
    const layout = layoutOf(TEST_DIR);
    await seedCatalog(layout);

    await assert.rejects(
      () => registerMap(layout, "default", { name: "数学" }),
      (err: unknown) => isMapErrorCode(err, "MAP_NAME_CONFLICT"),
    );

    const created = await registerMap(layout, "default", { name: "函数专题" });
    assert.match(created.entry.id, /^map-[a-z0-9]+(-[a-z0-9]+)*$/);

    await assert.rejects(
      () => renameMap(layout, "default", created.entry.id, "数学"),
      (err: unknown) => isMapErrorCode(err, "MAP_NAME_CONFLICT"),
    );

    const renamed = await renameMap(layout, "default", created.entry.id, "函数");
    const entry = renamed.catalog.maps.find((m) => m.id === created.entry.id);
    assert.equal(entry?.name, "函数");
    // 改名不改变 ID / 目录
    assert.equal(renamed.catalog.maps.filter((m) => m.id === created.entry.id).length, 1);
  });

  it("地图 ID 分配避开已占用 ID，并为 CJK 名称回退", async () => {
    const taken = new Set(["map-math"]);
    const cjk = deriveMapId("函数", taken);
    assert.match(cjk, /^map-[a-z0-9]+/);
    assert.equal(taken.has(cjk), false);

    assert.equal(deriveMapId("Math", new Set(["map-math"])), "map-math-n2");
    assert.equal(deriveMapId("Math", new Set(["map-math", "map-math-n2"])), "map-math-n3");
  });

  it("归档保留目录与 ID，且不能归档最后一张可用图", async () => {
    const layout = layoutOf(TEST_DIR);
    await seedCatalog(layout);
    const { entry } = await registerMap(layout, "default", { name: "函数专题" });

    const archived = await archiveMap(layout, "default", entry.id);
    const archivedEntry = archived.catalog.maps.find((m) => m.id === entry.id);
    assert.equal(archivedEntry?.status, "archived");
    assert.ok(archivedEntry?.archived_at);

    // 只剩兼容图（唯一可用图）→ 拒绝归档
    await assert.rejects(
      () => archiveMap(layout, "default", "map-math"),
      (err: unknown) => isMapErrorCode(err, "LAST_ACTIVE_MAP"),
    );

    // 归档图不接受写入范围解析
    await assert.rejects(
      () => resolveMapScope(layout, "default", entry.id),
      (err: unknown) => isMapErrorCode(err, "MAP_ARCHIVED"),
    );
    // 只读解析可通过
    const readScope = await resolveMapScope(layout, "default", entry.id, { requireActive: false });
    assert.equal(readScope.mapId, entry.id);
  });

  it("恢复保留原 ID；同名时要求改名或抛冲突", async () => {
    const layout = layoutOf(TEST_DIR);
    await seedCatalog(layout);
    const a = await registerMap(layout, "default", { name: "函数专题" });
    await archiveMap(layout, "default", a.entry.id);

    // 占据同名
    const b = await registerMap(layout, "default", { name: "函数专题" });
    await assert.rejects(
      () => restoreMap(layout, "default", a.entry.id),
      (err: unknown) => isMapErrorCode(err, "MAP_NAME_CONFLICT"),
    );

    const restored = await restoreMap(layout, "default", a.entry.id, { renameTo: "函数复习" });
    const entry = restored.catalog.maps.find((m) => m.id === a.entry.id);
    assert.equal(entry?.status, "active");
    assert.equal(entry?.name, "函数复习");
    assert.equal(entry?.archived_at, null);
    assert.notEqual(b.entry.id, a.entry.id);
  });

  it("兼容图解析始终指向 compat_map_id，不受改名影响", async () => {
    const layout = layoutOf(TEST_DIR);
    await seedCatalog(layout);
    await registerMap(layout, "default", { name: "函数专题" });
    await renameMap(layout, "default", "map-math", "数学（改名）");

    const scope = await resolveCompatMapScope(layout, "default");
    assert.equal(scope.mapId, "map-math");
    assert.equal(scope.entry.name, "数学（改名）");
    assert.equal(scope.mapDataRoot, path.join(TEST_DIR, "_knowledge-maps", "default", "maps"));
    assert.equal(scope.mapDir, path.join(scope.mapDataRoot, "map-math"));
  });

  it("并发更新不丢地图（清单锁串行）", async () => {
    const layout = layoutOf(TEST_DIR);
    await seedCatalog(layout);

    const names = Array.from({ length: 6 }, (_, i) => `专题${i + 1}`);
    await Promise.all(names.map((name) => registerMap(layout, "default", { name })));

    const store = await readCatalog(layout, "default");
    assert.ok(store);
    assert.equal(store.catalog.maps.length, 7);
    const ids = new Set(store.catalog.maps.map((m) => m.id));
    assert.equal(ids.size, 7);
  });

  it("updateCatalog 回调抛错时不写盘（保持原清单）", async () => {
    const layout = layoutOf(TEST_DIR);
    await seedCatalog(layout);

    await assert.rejects(() =>
      updateCatalog(layout, "default", () => {
        throw new MapScopeError("INVALID_REQUEST", "boom");
      }),
    );
    const store = await readCatalog(layout, "default");
    assert.equal(store?.catalog.maps.length, 1);
  });

  it("摘要区分兼容图并有可用状态", async () => {
    const layout = layoutOf(TEST_DIR);
    const store = await seedCatalog(layout);
    const { entry } = await registerMap(layout, "default", { name: "函数专题" });
    const summaries = listMapSummaries(
      (await readCatalog(layout, "default")) ?? store,
    );
    assert.equal(summaries.length, 2);
    assert.equal(summaries.find((s) => s.id === entry.id)?.is_compat, false);
    assert.equal(summaries.find((s) => s.id === "map-math")?.is_compat, true);
  });
});
