/**
 * primary-backfill.test.ts — V14 `primary_html_file` 存量回填（P0-b）。
 *
 * 设计：plan/tmp/2026-09-19-primary-binding-field-design.md §5 ② / §6 / §7（用例 #3/#4/#5/#9）。
 * 核心不变量：**迁移即冻结现状** —— 回填值 = 迁移前的派生显示页 ⇒ "迁移后显示页不变"。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { GitStateService } from "../git-state-service.js";
import { upgradeUserData } from "../data-migrators.js";
import { MapService } from "../map-service.js";
import { pickPrimaryHtmlFile } from "../map/html-files.js";
import {
  backfillPrimaryHtmlFileForNode,
  backfillPrimaryHtmlFileTree,
} from "../map/primary-backfill.js";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), "data-test-primary-backfill");
const USER = "backfill-user";

/** 造一个 v13 用户目录：map.json + 若干节点目录（含 node.json 与可选 html）。 */
async function seedV13User(
  userId: string,
  nodes: Record<string, { label?: string; html?: string[] }>,
): Promise<void> {
  const userDir = path.join(TEST_DIR, userId);
  await fse.outputJson(path.join(userDir, "map.json"), {
    id: "root",
    label: "知识地图",
    children: Object.keys(nodes).map((id) => ({ id, label: nodes[id].label ?? id, ref: `nodes/${id}/node.json` })),
    _version: 13,
  });
  for (const [nodeId, cfg] of Object.entries(nodes)) {
    const nodeDir = path.join(userDir, "nodes", nodeId);
    await fse.outputJson(path.join(nodeDir, "node.json"), {
      id: nodeId,
      label: cfg.label ?? nodeId,
      parent: "root",
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
      node_type: "knowledge",
      html_files: [...(cfg.html ?? [])],
      guidance: null,
      _version: 13, // 老版本：**没有** primary_html_file
    });
    for (const f of cfg.html ?? []) await fse.outputFile(path.join(nodeDir, f), `<h1>${f}</h1>`);
  }
}

async function readField(nodeId: string, userId = USER): Promise<unknown> {
  const node = await fse.readJson(path.join(TEST_DIR, userId, "nodes", nodeId, "node.json"));
  return (node as Record<string, unknown>).primary_html_file;
}

describe("primary_html_file 回填（单元）", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await seedV13User(USER, {
      multi: { html: ["aaa-extra.html", "multi.html"] },
      solo: { html: ["solo.html"] },
      empty: {},
      bound: { html: ["aaa.html", "bound.html"] },
    });
    await fse.outputJson(path.join(TEST_DIR, USER, "nodes", "bound", "node.json"), {
      id: "bound",
      label: "bound",
      parent: "root",
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
      node_type: "knowledge",
      html_files: ["aaa.html", "bound.html"],
      guidance: null,
      primary_html_file: "bound.html", // 已有绑定
      _version: 14,
    });
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("多文件节点：回填为派生显示页（规范名优先），且不选字母序第一", async () => {
    const outcome = await backfillPrimaryHtmlFileForNode(
      path.join(TEST_DIR, USER, "nodes", "multi"),
      "multi",
    );
    assert.equal(outcome.status, "backfilled");
    assert.equal(await readField("multi"), "multi.html");
  });

  it("单文件节点：也回填（把绑定在只有一个页面时先钉死，防旧 bug 复活）", async () => {
    const outcome = await backfillPrimaryHtmlFileForNode(
      path.join(TEST_DIR, USER, "nodes", "solo"),
      "solo",
    );
    assert.equal(outcome.status, "backfilled");
    assert.equal(await readField("solo"), "solo.html");
  });

  it("零页面节点：保持 null，不凭空造绑定", async () => {
    const outcome = await backfillPrimaryHtmlFileForNode(
      path.join(TEST_DIR, USER, "nodes", "empty"),
      "empty",
    );
    assert.equal(outcome.status, "skipped");
    assert.equal(await readField("empty"), undefined, "零页面节点不该被写字段");
  });

  it("已有绑定：不重算（幂等）", async () => {
    const outcome = await backfillPrimaryHtmlFileForNode(
      path.join(TEST_DIR, USER, "nodes", "bound"),
      "bound",
    );
    assert.equal(outcome.status, "skipped");
    assert.equal(await readField("bound"), "bound.html");
  });

  it("两次回填树：第二次零写入（node.json 字节不变）", async () => {
    const nodesDir = path.join(TEST_DIR, USER, "nodes");
    const first = await backfillPrimaryHtmlFileTree(nodesDir);
    // multi（多文件）+ solo（单文件）会被冻结；empty 零页面、bound 已绑定 ⇒ 跳过
    assert.equal(first, 2, `首次应回填 2 个（实际 ${first}）`);
    const snapshot = async (): Promise<Record<string, string>> => {
      const out: Record<string, string> = {};
      for (const id of ["multi", "solo", "empty", "bound"]) {
        out[id] = await fse.readFile(path.join(nodesDir, id, "node.json"), "utf-8");
      }
      return out;
    };
    const before = await snapshot();

    const second = await backfillPrimaryHtmlFileTree(nodesDir);

    assert.equal(second, 0, "第二次不应再写任何文件（幂等）");
    assert.deepEqual(await snapshot(), before, "node.json 必须逐字节不变");
  });
});

describe("V13 → V14 升级集成：迁移即冻结现状", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await seedV13User(USER, {
      "multi-node": { html: ["zzz-extra.html", "multi-node.html"] },
      "no-page": {},
    });
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("升级后：有页面节点冻结为迁移前的 html_file；零页面节点为 null；_version=CURRENT", async () => {
    const service = new MapService(TEST_DIR);
    // 迁移前：readFullMap 给出的显示页（= 派生结果）
    const beforeMulti = (await service.readFullMap(USER)).nodes["multi-node"].html_file;

    const git = new GitStateService(TEST_DIR);
    const result = await upgradeUserData(USER, TEST_DIR, git);
    assert.equal(result.success, true, `迁移应成功: ${JSON.stringify(result)}`);
    assert.equal(result.toVersion, CURRENT_DATA_VERSION);

    assert.equal(await readField("multi-node"), beforeMulti, "冻结值必须等于迁移前的显示页");
    assert.equal(await readField("no-page"), undefined, "零页面节点保持无绑定");

    const mapData = await fse.readJson(path.join(TEST_DIR, USER, "map.json"));
    assert.equal(mapData._version, CURRENT_DATA_VERSION);

    // 迁移前后"用户看到的页面"必须一致（本设计的核心不变量）
    const afterMulti = (await service.readFullMap(USER)).nodes["multi-node"].html_file;
    assert.equal(afterMulti, beforeMulti, "迁移后显示页不得改变");
  });

  it("二次升级：不重复写盘（已是 CURRENT_DATA_VERSION，直接短路）", async () => {
    const git = new GitStateService(TEST_DIR);
    const first = await upgradeUserData(USER, TEST_DIR, git);
    assert.equal(first.success, true);
    const firstBytes = await fse.readFile(
      path.join(TEST_DIR, USER, "nodes", "multi-node", "node.json"),
      "utf-8",
    );

    const second = await upgradeUserData(USER, TEST_DIR, git);

    assert.equal(second.success, true);
    assert.equal(second.fromVersion, CURRENT_DATA_VERSION);
    assert.equal(
      await fse.readFile(path.join(TEST_DIR, USER, "nodes", "multi-node", "node.json"), "utf-8"),
      firstBytes,
      "二次升级不得改动 node.json",
    );
  });

  it("回填值 = pickPrimaryHtmlFile 的结果（与读侧同一条规则）", async () => {
    const git = new GitStateService(TEST_DIR);
    await upgradeUserData(USER, TEST_DIR, git);
    const diskFiles = ["multi-node.html", "zzz-extra.html"];
    assert.equal(
      await readField("multi-node"),
      pickPrimaryHtmlFile(diskFiles, "multi-node"),
      "回填必须复用 pickPrimaryHtmlFile，不得另立规则",
    );
  });

  it("成功迁移后清除历史 `_migration_failed` 标记（含'已是最新版本'短路口）", async () => {
    const mapPath = path.join(TEST_DIR, USER, "map.json");
    const git = new GitStateService(TEST_DIR);

    // ① 数据仍是 v13 但带着上次失败的标记
    const dirty = await fse.readJson(mapPath);
    dirty._migration_failed = true;
    await fse.writeJson(mapPath, dirty, { spaces: 2 });

    const first = await upgradeUserData(USER, TEST_DIR, git);
    assert.equal(first.success, true);
    assert.equal(
      (await fse.readJson(mapPath))._migration_failed,
      undefined,
      "成功迁移后标记必须被清除（否则'迁移失败'语义残留误导）",
    );

    // ② 数据已是 CURRENT，再次置脏 → 走短路分支同样要清
    const dirtyAgain = await fse.readJson(mapPath);
    dirtyAgain._migration_failed = true;
    await fse.writeJson(mapPath, dirtyAgain, { spaces: 2 });

    const second = await upgradeUserData(USER, TEST_DIR, git);
    assert.equal(second.fromVersion, CURRENT_DATA_VERSION);
    assert.equal(
      (await fse.readJson(mapPath))._migration_failed,
      undefined,
      "短路口也要清除残留标记",
    );
  });
});
