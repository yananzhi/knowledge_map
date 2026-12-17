/**
 * html-archive-migration.test.ts — 归档迁移计划器（T-M1~T-M6）。
 *
 * 见 plan/tmp/2026-09-19-html-archive-design.md §6.1 的 T-M 表。
 * 这些用例锁的是"脚本会不会乱动数据"：默认不选任何节点、主页面一律不动、合并产物默认跳过、幂等。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { MapService, findHtmlFiles, findPrimaryHtmlFile } from "../map-service.js";
import {
  MERGED_PRODUCT_NODE_IDS,
  formatArchiveMigrationPlan,
  planArchiveMigration,
} from "../map/html-archive-migration.js";
import { parseArchiveScriptArgs } from "../../scripts/archive-orphan-pages.js";

const DATA_DIR = path.join(process.cwd(), "data-test-archive-migration");
const USER = "default";
const USER_DIR = path.join(DATA_DIR, USER);

async function seedNode(
  nodeId: string,
  files: string[],
  opts: { label?: string } = {},
): Promise<void> {
  const nodeDir = path.join(USER_DIR, "nodes", nodeId);
  await fse.ensureDir(nodeDir);
  await fse.outputJson(path.join(nodeDir, "node.json"), {
    id: nodeId,
    label: opts.label ?? nodeId,
    parent: "root",
    status: "unvisited",
    children: [],
    relations: [],
    level: "general",
    tags: [],
    node_type: "knowledge",
    html_files: [...files],
    _version: 13,
  });
  for (const f of files) await fse.outputFile(path.join(nodeDir, f), `<h1>${nodeId}/${f}</h1>`);
}

/** 目录递归清单（相对路径 → 内容）：用于"磁盘零变化 / 幂等"断言。 */
async function snapshot(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  async function walk(current: string, prefix: string): Promise<void> {
    for (const e of await fse.readdir(current, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(path.join(current, e.name), rel);
      else out[rel] = await fse.readFile(path.join(current, e.name), "utf-8");
    }
  }
  if (await fse.pathExists(dir)) await walk(dir, "");
  return out;
}

describe("archive 迁移计划器（T-M）", () => {
  beforeEach(async () => {
    await removeDirWithRetry(DATA_DIR);
    await fse.outputJson(path.join(USER_DIR, "map.json"), { id: "root", label: "知识地图", children: [] });
  });

  afterEach(async () => {
    await removeDirWithRetry(DATA_DIR);
  });

  it("T-M1: dry-run（只出计划）不移动文件、不改 node.json，并列出老 URL", async () => {
    await seedNode("general-learn-shortcut", ["general-learn-shortcut.html", "learn-shortcut.html"]);
    const before = await snapshot(DATA_DIR);

    const plan = await planArchiveMigration(DATA_DIR, { nodes: ["general-learn-shortcut"] });

    assert.equal(plan.entries.length, 1);
    assert.deepEqual(plan.entries[0].toArchive, ["learn-shortcut.html"]);
    assert.deepEqual(plan.entries[0].oldUrls, [
      `/api/pages/${USER}/general-learn-shortcut/learn-shortcut.html`,
    ]);
    assert.deepEqual(await snapshot(DATA_DIR), before, "计划阶段不得改动磁盘");
    assert.ok(formatArchiveMigrationPlan(plan).includes("老 URL 保持可用"));
  });

  it("T-M2: apply 只归档非主页面（主页面一律不动）", async () => {
    await seedNode("demo", ["aaa-extra.html", "bbb-extra.html", "demo.html"]);
    const plan = await planArchiveMigration(DATA_DIR, { nodes: ["demo"] });
    assert.deepEqual(plan.entries[0].toArchive.sort(), ["aaa-extra.html", "bbb-extra.html"]);

    const service = new MapService(DATA_DIR);
    await service.archiveHtmlFiles(USER, "demo", plan.entries[0].toArchive);

    const nodeDir = path.join(USER_DIR, "nodes", "demo");
    assert.deepEqual(await findHtmlFiles(nodeDir), ["demo.html"], "顶层只应剩主页面");
    assert.equal(await findPrimaryHtmlFile(nodeDir, "demo"), "demo.html");
    const archived = await fse.readdir(path.join(nodeDir, "archive"));
    assert.deepEqual(archived.sort(), ["aaa-extra.html", "bbb-extra.html"]);
  });

  it("T-M3: 幂等 —— 连续 apply 两次，第二次候选为空且目录内容不变", async () => {
    await seedNode("demo", ["demo.html", "old.html"]);
    const service = new MapService(DATA_DIR);
    const first = await planArchiveMigration(DATA_DIR, { nodes: ["demo"] });
    await service.archiveHtmlFiles(USER, "demo", first.entries[0].toArchive);
    const afterFirst = await snapshot(DATA_DIR);

    const second = await planArchiveMigration(DATA_DIR, { nodes: ["demo"] });
    assert.equal(second.entries.length, 0, "第二次不应再有候选");
    assert.deepEqual(await snapshot(DATA_DIR), afterFirst, "第二次执行必须零变化");
  });

  it("T-M4: 合并产物默认跳过；显式点名 + --include-merged 才进计划并带 WARN", async () => {
    for (const id of MERGED_PRODUCT_NODE_IDS) {
      await seedNode(id, [`${id}.html`, "second-page.html"]);
    }

    const allPlan = await planArchiveMigration(DATA_DIR, { all: true });
    assert.equal(allPlan.entries.length, 0, "即使 --all 也不得自动归档合并产物");
    assert.equal(
      allPlan.skipped.filter((s) => s.reason === "merged-product").length,
      MERGED_PRODUCT_NODE_IDS.length,
    );

    const named = await planArchiveMigration(DATA_DIR, { nodes: ["analogy-thinking"] });
    assert.equal(named.entries.length, 0, "只点名但未 includeMerged ⇒ 仍跳过");

    const forced = await planArchiveMigration(DATA_DIR, {
      nodes: ["analogy-thinking"],
      includeMerged: true,
    });
    assert.equal(forced.entries.length, 1);
    assert.ok(
      forced.entries[0].warnings.some((w) => w.includes("合并产物")),
      `应带合并产物警告: ${JSON.stringify(forced.entries[0].warnings)}`,
    );
  });

  it("T-M5: 未给 --nodes/--all 时计划为空并提示需要白名单", async () => {
    await seedNode("demo", ["demo.html", "old.html"]);

    const plan = await planArchiveMigration(DATA_DIR, {});

    assert.equal(plan.entries.length, 0);
    assert.equal(plan.needsTargetHint, true);
    assert.ok(formatArchiveMigrationPlan(plan).includes("未给 --nodes 或 --all"));
  });

  it("T-M6: 双点文件名节点的计划带「路由本就拒绝」警告", async () => {
    await seedNode("science-stevenson-replace-sun-intro", [
      "stevenson-replace-sun.html",
      "stevenson-replace-sun.html.html",
    ]);

    const plan = await planArchiveMigration(DATA_DIR, {
      nodes: ["science-stevenson-replace-sun-intro"],
    });

    assert.equal(plan.entries.length, 1);
    assert.ok(
      plan.entries[0].warnings.some((w) => w.includes("两个点") && w.includes("400")),
      `应带双点警告: ${JSON.stringify(plan.entries[0].warnings)}`,
    );
  });

  it("T-M7: argv 解析 —— 位置参数取数据目录，不把脚本路径或 --nodes 的值当成目录", () => {
    // 真实形态：process.argv = [node, <script>, ...rest]
    const a = parseArchiveScriptArgs([
      "node",
      "D:/repo/packages/backend/src/scripts/archive-orphan-pages.ts",
      "./data",
      "--apply",
      "--nodes",
      "general-learn-shortcut,math-cube-nets-threethree-demo",
    ]);
    assert.equal(a.dataDir, "./data", "不得把脚本路径或 --nodes 的值当数据目录");
    assert.equal(a.apply, true);
    assert.deepEqual(a.nodes, ["general-learn-shortcut", "math-cube-nets-threethree-demo"]);

    const b = parseArchiveScriptArgs(["node", "script.ts", "--nodes=x,y", "--data=/tmp/d", "--dry-run"]);
    assert.equal(b.dataDir, "/tmp/d");
    assert.deepEqual(b.nodes, ["x", "y"]);
    assert.equal(b.apply, false, "默认必须是 dry-run");
  });
});
