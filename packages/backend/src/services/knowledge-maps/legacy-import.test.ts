import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";
import { removeDirWithRetry } from "../../_test-utils.js";
import { ensureCatalog, readCatalog } from "./catalog-service.js";
import { isMapErrorCode } from "./catalog-service.js";
import { importLegacyMap, previewLegacyImport } from "./legacy-import.js";
import { resolveLayout } from "./paths.js";

const TEST_DIR = path.join(process.cwd(), "data-test-multi-map-legacy-import");
const DATA_ROOT = path.join(TEST_DIR, "data");
const SOURCE_ROOT = path.join(TEST_DIR, "old-pc");
const SOURCE = path.join(SOURCE_ROOT, "default");

const layout = () => resolveLayout(DATA_ROOT);

async function seedDataSpace(): Promise<void> {
  await ensureCatalog({
    layout: layout(),
    userId: "default",
    firstMap: { id: "map-math", name: "数学", legacy: true },
    now: "2026-01-01T00:00:00.000Z",
  });
}

async function seedSource(version = CURRENT_DATA_VERSION): Promise<void> {
  await fse.ensureDir(path.join(SOURCE, "nodes", "n1"));
  await fse.writeJson(
    path.join(SOURCE, "map.json"),
    {
      id: "root",
      label: "旧数学",
      _version: version,
      children: [{ id: "n1", label: "分数", ref: "nodes/n1/node.json" }],
    },
    { spaces: 2 },
  );
  await fse.writeJson(
    path.join(SOURCE, "nodes", "n1", "node.json"),
    { id: "n1", label: "分数", _version: version },
    { spaces: 2 },
  );
  await fse.writeFile(
    path.join(SOURCE, "nodes", "n1", "intro.html"),
    "<html><body>KW_LEGACY_IMPORT_FINGERPRINT</body></html>",
  );
  await fse.ensureDir(path.join(SOURCE, "sessions"));
  await fse.writeJson(path.join(SOURCE, "sessions", "s1.json"), { id: "s1" });
  await fse.ensureDir(path.join(SOURCE, "tasks"));
  await fse.writeJson(path.join(SOURCE, "tasks", "t1.json"), { id: "t1" });
  // 共享设置：不得随地图接入复制。
  await fse.writeJson(path.join(SOURCE, "config.json"), { llm: { api_key: "SHOULD_NOT_COPY" } });
  await fse.ensureDir(path.join(SOURCE, "skills"));
  await fse.writeJson(path.join(SOURCE, "skills", "skill.json"), { name: "keep-on-source" });
  await fse.writeFile(path.join(SOURCE, "unknown.bin"), "unknown");
}

describe("knowledge-maps/legacy-import", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("preview 只读：统计节点/页面/会话/任务并标出共享设置与未知条目", async () => {
    await seedSource();

    const preview = await previewLegacyImport(SOURCE);
    assert.equal(preview.requires_selection, false);
    assert.equal(preview.map_name, "旧数学");
    assert.equal(preview.business_version, CURRENT_DATA_VERSION);
    assert.equal(preview.node_count, 1);
    assert.equal(preview.page_count, 1);
    assert.equal(preview.session_count, 1);
    assert.equal(preview.task_count, 1);
    assert.equal(preview.has_git, false);
    assert.deepEqual([...preview.skipped_shared_entries].sort(), ["config.json", "skills"]);
    assert.deepEqual(preview.unknown_entries, ["unknown.bin"]);

    // 只读预览不产生任何目标目录。
    assert.equal(await fse.pathExists(path.join(DATA_ROOT, "_knowledge-maps")), false);
  });

  it("apply 复制为新地图并登记清单；源目录原样保留、共享设置不随迁", async () => {
    await seedDataSpace();
    await seedSource();
    const sourceMapBefore = await fse.readFile(path.join(SOURCE, "map.json"));

    const result = await importLegacyMap({
      dataRoot: DATA_ROOT,
      userId: "default",
      sourceDir: SOURCE,
    });

    assert.equal(result.map.name, "旧数学");
    assert.equal(result.node_count, 1);
    assert.match(result.operation_id, /^op-/);

    const store = await readCatalog(layout(), "default");
    assert.ok(store);
    assert.equal(store.catalog.maps.length, 2, "接入后应多出一张地图");
    assert.ok(store.catalog.maps.some((m) => m.id === result.map.id && m.name === "旧数学"));

    const mapDir = path.join(
      DATA_ROOT,
      "_knowledge-maps",
      "default",
      "maps",
      result.map.id,
    );
    assert.equal(await fse.pathExists(path.join(mapDir, "map.json")), true);
    const importedMap = (await fse.readJson(path.join(mapDir, "map.json"))) as {
      _version?: number;
    };
    assert.equal(importedMap._version, CURRENT_DATA_VERSION);
    assert.equal(
      await fse.pathExists(path.join(mapDir, "nodes", "n1", "intro.html")),
      true,
      "页面必须随地图复制",
    );
    assert.equal(await fse.pathExists(path.join(mapDir, "sessions", "s1.json")), true);
    assert.equal(await fse.pathExists(path.join(mapDir, "tasks", "t1.json")), true);
    assert.equal(
      await fse.pathExists(path.join(mapDir, "config.json")),
      false,
      "共享配置不得复制进地图目录",
    );
    assert.equal(
      await fse.pathExists(path.join(mapDir, "skills")),
      false,
      "共享技能不得复制进地图目录",
    );
    assert.equal(
      await fse.pathExists(path.join(mapDir, "unknown.bin")),
      true,
      "未知条目随目录保留（显式上报而非静默丢弃）",
    );

    // 源目录：内容不变、配置与技能仍在。
    assert.deepEqual(await fse.readFile(path.join(SOURCE, "map.json")), sourceMapBefore);
    assert.equal(await fse.pathExists(path.join(SOURCE, "config.json")), true);
    assert.equal(await fse.pathExists(path.join(SOURCE, "skills", "skill.json")), true);

    // 操作记录写到完成态。
    const opFile = path.join(
      DATA_ROOT,
      "_knowledge-maps",
      "default",
      "operations",
      `${result.operation_id}.json`,
    );
    const op = (await fse.readJson(opFile)) as { operation: { status: string; type: string } };
    assert.equal(op.operation.status, "completed");
    assert.equal(op.operation.type, "directory-import");
  });

  it("旧业务版本按既有 migrator 链升级到当前版本", async () => {
    await seedDataSpace();
    await seedSource(CURRENT_DATA_VERSION - 1);

    const result = await importLegacyMap({
      dataRoot: DATA_ROOT,
      userId: "default",
      sourceDir: SOURCE,
      name: "旧版数学",
    });
    const mapDir = path.join(DATA_ROOT, "_knowledge-maps", "default", "maps", result.map.id);
    const importedMap = (await fse.readJson(path.join(mapDir, "map.json"))) as {
      _version?: number;
    };
    assert.equal(importedMap._version, CURRENT_DATA_VERSION);
    assert.equal(result.map.name, "旧版数学");
  });

  it("传入数据根时列出候选并要求先选具体目录", async () => {
    await seedSource();
    const preview = await previewLegacyImport(SOURCE_ROOT);
    assert.equal(preview.requires_selection, true);
    assert.equal(preview.candidates.length, 1);
    assert.equal(preview.candidates[0].name, "旧数学");

    await seedDataSpace();
    await assert.rejects(
      () => importLegacyMap({ dataRoot: DATA_ROOT, userId: "default", sourceDir: SOURCE_ROOT }),
      (err: unknown) => isMapErrorCode(err, "INVALID_REQUEST"),
    );
  });

  it("结构过新明确拒绝，不登记空图", async () => {
    await seedSource(CURRENT_DATA_VERSION + 1);
    await assert.rejects(
      () => previewLegacyImport(SOURCE),
      (err: unknown) =>
        isMapErrorCode(err, "INVALID_REQUEST") &&
        err instanceof Error &&
        err.message.includes("高于当前应用支持"),
    );
  });

  it("目标名称冲突时拒绝，且不改变清单", async () => {
    await seedDataSpace();
    await seedSource();
    await assert.rejects(
      () =>
        importLegacyMap({
          dataRoot: DATA_ROOT,
          userId: "default",
          sourceDir: SOURCE,
          name: "数学",
        }),
      (err: unknown) => isMapErrorCode(err, "MAP_NAME_CONFLICT"),
    );
    const store = await readCatalog(layout(), "default");
    assert.equal(store?.catalog.maps.length, 1);
  });
});
