import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { simpleGit } from "simple-git";
import { removeDirWithRetry } from "../../_test-utils.js";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";
import { resolveDataSpace, resolveLayout } from "./paths.js";
import {
  LEGACY_MAP_ID,
  cleanupStaleStaging,
  detectUserLayout,
  migrateAllUserLayouts,
  migrateUserLayout,
  readMigrationStatus,
  upgradeAllMaps,
} from "./layout-migration.js";

const TEST_DIR = path.join(process.cwd(), "data-test-multi-map-layout-migration");

function layout() {
  return resolveLayout(TEST_DIR);
}

function spaceOf(userId = "default") {
  return resolveDataSpace(layout(), userId);
}

function legacyDir(userId = "default") {
  return path.join(TEST_DIR, userId);
}

async function writeV15Legacy(userId = "default"): Promise<void> {
  const dir = legacyDir(userId);
  await fse.outputJson(path.join(dir, "map.json"), {
    id: "root",
    label: "知识地图",
    _version: 15,
    _migration_failed: false,
    children: [{ id: "function", label: "函数", ref: "nodes/function/node.json" }],
  });
  await fse.outputJson(path.join(dir, "nodes", "function", "node.json"), {
    id: "function",
    label: "函数",
    status: "unvisited",
    children: [],
    relations: [],
    level: "general",
    tags: [],
    node_type: "knowledge",
    html_files: ["intro.html"],
    guidance: null,
    primary_html_file: "intro.html",
    link_target: null,
    _version: 15,
  });
  await fse.outputFile(
    path.join(dir, "nodes", "function", "intro.html"),
    "<html><body>KW_A_FUNCTION</body></html>",
  );
  await fse.outputJson(path.join(dir, "config.json"), {
    llms: {
      default: {
        protocol: "openai",
        provider: "deepseek",
        model: "deepseek-chat",
        base_url: "https://api.deepseek.com",
        api_key: "sk-test",
      },
    },
    active_llm: "default",
  });
  await fse.outputFile(path.join(dir, "skills", "demo", "SKILL.md"), "# demo");
  await fse.outputFile(path.join(dir, "dependency-graph", "math.json"), "{}");
  await fse.outputFile(path.join(dir, "unknown-notes.txt"), "keep me");
}

describe("knowledge-maps/layout-migration", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("V15 旧布局迁移：原目录保留，地图/共享设置分家，未知条目上报", async () => {
    await writeV15Legacy();
    const before = await fse.readFile(
      path.join(legacyDir(), "nodes", "function", "intro.html"),
      "utf-8",
    );

    const result = await migrateUserLayout({ dataRoot: TEST_DIR, userId: "default" });
    assert.equal(result.migrated, true);
    const status = result.status;
    assert.ok(status);
    assert.equal(status.status, "completed");
    assert.equal(status.business_from_version, 15);
    assert.equal(status.business_to_version, CURRENT_DATA_VERSION);
    assert.deepEqual(status.unknown_entries, ["unknown-notes.txt"]);

    const space = spaceOf();
    assert.equal(await detectUserLayout(TEST_DIR, "default"), "v1");
    assert.equal(await fse.pathExists(space.catalogPath), true);
    const catalog = await fse.readJson(space.catalogPath);
    assert.equal(catalog.compat_map_id, LEGACY_MAP_ID);
    assert.equal(catalog.maps[0].legacy, true);

    // 地图数据
    const mapDir = space.mapDirOf(LEGACY_MAP_ID);
    const after = await fse.readFile(path.join(mapDir, "nodes", "function", "intro.html"), "utf-8");
    assert.equal(after, before);
    assert.equal(await fse.pathExists(path.join(mapDir, "unknown-notes.txt")), true);

    // 共享设置
    assert.equal(await fse.pathExists(path.join(space.settingsDir, "config.json")), true);
    assert.equal(await fse.pathExists(path.join(space.settingsDir, "skills", "demo", "SKILL.md")), true);
    assert.equal(
      await fse.pathExists(path.join(space.settingsDir, "dependency-graph", "math.json")),
      true,
    );
    assert.equal(await fse.pathExists(path.join(mapDir, "config.json")), false);

    // 原目录原样保留
    assert.equal(await fse.pathExists(path.join(legacyDir(), "map.json")), true);
    assert.equal(await fse.pathExists(path.join(legacyDir(), "config.json")), true);

    // 迁移状态可查
    const read = await readMigrationStatus(TEST_DIR, "default");
    assert.equal(read?.status, "completed");
    assert.equal(
      await fse.pathExists(path.join(space.spaceRoot, "migration.json")),
      true,
    );

    // 重复迁移幂等
    const second = await migrateUserLayout({ dataRoot: TEST_DIR, userId: "default" });
    assert.equal(second.migrated, false);
    const leftovers = (await fse.readdir(TEST_DIR)).filter((n) =>
      n.startsWith("_knowledge-maps.staging-"),
    );
    assert.deepEqual(leftovers, []);
  });

  it("空间目录无清单时迁移清掉残留继续发布（不误判并发迁移）", async () => {
    // 复现 e2e multi-map-f06-zip flaky（2026-12-09）：上一个用例的滞后请求
    // 在 reset 后的空间目录下重建了无清单的脏目录（有 operations、无 catalog.json），
    // 本次迁移应清掉脏目录继续发布，而不是返回 migrated:false + 陈旧 completed 状态。
    await writeV15Legacy();
    const space = spaceOf();
    await fse.outputFile(path.join(space.spaceRoot, "operations", "junk.json"), "{}");

    const result = await migrateUserLayout({ dataRoot: TEST_DIR, userId: "default" });
    assert.equal(result.migrated, true);
    assert.equal(result.status?.status, "completed");
    assert.equal(await detectUserLayout(TEST_DIR, "default"), "v1");
    assert.equal(await fse.pathExists(space.catalogPath), true);
  });

  it("V14 升级到当前版本并补 link_target（无 Git 兜底）", async () => {
    const dir = legacyDir();
    await fse.outputJson(path.join(dir, "map.json"), {
      id: "root",
      label: "知识地图",
      _version: 14,
      children: [],
    });
    await fse.outputJson(path.join(dir, "nodes", "function", "node.json"), {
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
      _version: 14,
    });

    const result = await migrateUserLayout({
      dataRoot: TEST_DIR,
      userId: "default",
      gitMode: "none",
    });
    assert.equal(result.status?.status, "completed");
    assert.equal(result.status?.business_from_version, 14);

    const mapDir = spaceOf().mapDirOf(LEGACY_MAP_ID);
    const map = await fse.readJson(path.join(mapDir, "map.json"));
    assert.equal(map._version, CURRENT_DATA_VERSION);
    const node = await fse.readJson(path.join(mapDir, "nodes", "function", "node.json"));
    assert.equal(node._version, CURRENT_DATA_VERSION);
    assert.equal(node.link_target, null);
    assert.equal(await fse.pathExists(path.join(mapDir, ".git")), false);
  });

  it("V1 升级到当前版本，连续 migrator 链在暂存副本上执行", async () => {
    const dir = legacyDir();
    await fse.outputJson(path.join(dir, "map.json"), {
      id: "root",
      label: "知识地图",
      _version: 1,
      children: [{ id: "math", label: "数学", ref: "nodes/math/node.json" }],
    });
    await fse.outputJson(path.join(dir, "nodes", "math", "node.json"), {
      id: "math",
      label: "数学",
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
    });
    await fse.outputJson(path.join(dir, "config.json"), {
      llm: {
        protocol: "openai",
        provider: "deepseek",
        model: "deepseek-chat",
        base_url: "https://api.deepseek.com",
      },
    });

    const result = await migrateUserLayout({
      dataRoot: TEST_DIR,
      userId: "default",
      gitMode: "none",
    });
    assert.equal(result.status?.status, "completed");
    const mapDir = spaceOf().mapDirOf(LEGACY_MAP_ID);
    const map = await fse.readJson(path.join(mapDir, "map.json"));
    assert.equal(map._version, CURRENT_DATA_VERSION);
    const node = await fse.readJson(path.join(mapDir, "nodes", "math", "node.json"));
    assert.equal(node._version, CURRENT_DATA_VERSION);
    const config = await fse.readJson(path.join(spaceOf().settingsDir, "config.json"));
    assert.equal(config.active_llm, "default");
    assert.ok(config.llms.default);
  });

  it("未来版本：明确失败，旧布局保持可用，不产生清单", async () => {
    const dir = legacyDir();
    await fse.outputJson(path.join(dir, "map.json"), {
      id: "root",
      label: "知识地图",
      _version: 99,
      children: [],
    });
    const result = await migrateUserLayout({ dataRoot: TEST_DIR, userId: "default" });
    assert.equal(result.migrated, false);
    assert.equal(result.status?.status, "failed");
    assert.match(result.status?.error ?? "", /99/);

    assert.equal(await fse.pathExists(path.join(dir, "map.json")), true);
    assert.equal(await fse.pathExists(spaceOf().catalogPath), false);
    assert.equal(await detectUserLayout(TEST_DIR, "default"), "v0");
  });

  it("坏 JSON：失败状态留痕且不发布", async () => {
    const dir = legacyDir();
    await fse.ensureDir(dir);
    await fse.writeFile(path.join(dir, "map.json"), "{not-json");
    const result = await migrateUserLayout({ dataRoot: TEST_DIR, userId: "default" });
    assert.equal(result.status?.status, "failed");
    assert.match(result.status?.error ?? "", /无法解析/);
    assert.equal(await fse.readFile(path.join(dir, "map.json"), "utf-8"), "{not-json");
    assert.equal(await fse.pathExists(spaceOf().catalogPath), false);
  });

  it("历史 _migration_failed 标记随迁移上报，成功后副本清除", async () => {
    await writeV15Legacy();
    const mapPath = path.join(legacyDir(), "map.json");
    const map = await fse.readJson(mapPath);
    map._migration_failed = true;
    await fse.writeJson(mapPath, map);

    const result = await migrateUserLayout({ dataRoot: TEST_DIR, userId: "default" });
    assert.equal(result.status?.had_failure_flag, true);
    const stagedMap = await fse.readJson(
      path.join(spaceOf().mapDirOf(LEGACY_MAP_ID), "map.json"),
    );
    assert.equal(stagedMap._migration_failed, undefined);
    // 原目录的旧标记保留（原目录只读）
    const legacyMap = await fse.readJson(mapPath);
    assert.equal(legacyMap._migration_failed, true);
  });

  it("有 Git 时校验副本 HEAD 与原仓库一致（保留历史对象）", async (t) => {
    const installed = await simpleGit().version().then((v) => v.installed).catch(() => false);
    if (!installed) {
      t.skip("git 不可用");
      return;
    }
    await writeV15Legacy();
    const dir = legacyDir();
    const git = simpleGit(dir);
    await git.init();
    await git.addConfig("user.name", "Test");
    await git.addConfig("user.email", "test@example.com");
    await git.add("-A");
    await git.commit("legacy: initial");
    const head = (await git.revparse(["HEAD"])).trim();

    const result = await migrateUserLayout({ dataRoot: TEST_DIR, userId: "default" });
    assert.equal(result.status?.status, "completed");
    const stagedMapDir = spaceOf().mapDirOf(LEGACY_MAP_ID);
    const stagedGit = simpleGit(stagedMapDir);
    const stagedHead = (await stagedGit.revparse(["HEAD"])).trim();
    await stagedGit.raw(["merge-base", "--is-ancestor", head, stagedHead]);
    assert.equal((await git.revparse(["HEAD"])).trim(), head);
    const log = await stagedGit.log();
    assert.ok(log.all.some((c) => c.message.includes("legacy: initial")));
  });

  it("批量迁移只处理旧目录，单用户失败不影响其它用户", async () => {
    await writeV15Legacy("alice");
    await fse.outputJson(path.join(TEST_DIR, "bob", "map.json"), { _version: 99 });
    await fse.ensureDir(path.join(TEST_DIR, "curriculum"));
    await fse.ensureDir(path.join(TEST_DIR, "_knowledge-maps"));
    await fse.ensureDir(path.join(TEST_DIR, "not-a-user.dir"));

    const result = await migrateAllUserLayouts(TEST_DIR, { gitMode: "none" });
    assert.equal(result.statuses.length, 2);
    assert.equal(result.statuses.find((s) => s.user_id === "alice")?.status, "completed");
    assert.equal(result.statuses.find((s) => s.user_id === "bob")?.status, "failed");
    assert.deepEqual(
      result.skipped.map((s) => s.userId),
      ["not-a-user.dir"],
    );
    assert.equal(await detectUserLayout(TEST_DIR, "alice"), "v1");
    assert.equal(await detectUserLayout(TEST_DIR, "bob"), "v0");
  });

  it("upgradeAllMaps 只升级清单内地图（新布局启动用）", async () => {
    await writeV15Legacy();
    await migrateUserLayout({ dataRoot: TEST_DIR, userId: "default", gitMode: "none" });

    const results = await upgradeAllMaps(TEST_DIR, () => ({
      async ensureRepo() {},
      async autoCommit() {
        return { fullHash: "0".repeat(40) };
      },
      async resetToCommit() {},
    }));
    assert.equal(results.length, 1);
    assert.equal(results[0].mapId, LEGACY_MAP_ID);
    assert.equal(results[0].success, true);
    assert.equal(results[0].fromVersion, CURRENT_DATA_VERSION);
  });

  it("cleanupStaleStaging 清理所有暂存目录", async () => {
    await fse.ensureDir(path.join(TEST_DIR, "_knowledge-maps.staging-x-1"));
    await fse.ensureDir(path.join(TEST_DIR, "_knowledge-maps.staging-y-2"));
    await fse.ensureDir(path.join(TEST_DIR, "_knowledge-maps"));

    const removed = await cleanupStaleStaging(TEST_DIR);
    assert.equal(removed.length, 2);
    assert.equal(await fse.pathExists(path.join(TEST_DIR, "_knowledge-maps.staging-x-1")), false);
    assert.equal(await fse.pathExists(path.join(TEST_DIR, "_knowledge-maps")), true);
  });
});
