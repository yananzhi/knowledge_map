import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../../_test-utils.js";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";
import {
  upgradeUserData,
  upgradeNodeDataToCurrent,
} from "../data-migrators.js";
import { upgradeNodeV14toV15 } from "../migration/pure.js";
import { GitStateService } from "../git-state-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test", "map-link-migrate-test");

/** V14 用户目录：map + 真节点 + trash 内节点，均无 link_target 字段 */
async function createV14UserDir(userId: string): Promise<void> {
  const userDir = path.join(TEST_DIR, userId);
  await fse.ensureDir(userDir);
  await fse.writeJson(
    path.join(userDir, "map.json"),
    {
      _version: 14,
      id: "root",
      label: "知识地图",
      children: [{ id: "math", label: "数学", ref: "nodes/math/node.json" }],
    },
    { spaces: 2 },
  );
  const mathDir = path.join(userDir, "nodes", "math");
  await fse.ensureDir(mathDir);
  await fse.writeJson(
    path.join(mathDir, "node.json"),
    {
      _version: 14,
      id: "math",
      label: "数学",
      children: ["math-density"],
      status: "unvisited",
      relations: [],
      level: "general",
      tags: [],
      node_type: "knowledge",
      html_files: [],
      guidance: null,
      primary_html_file: null,
    },
    { spaces: 2 },
  );
  await fse.writeJson(path.join(mathDir, "mastery.json"), { _version: 14 }, { spaces: 2 });
  const trashDir = path.join(userDir, "nodes", "_trash", "old-topic");
  await fse.ensureDir(trashDir);
  await fse.writeJson(
    path.join(trashDir, "node.json"),
    {
      _version: 14,
      id: "old-topic",
      label: "旧话题",
      children: [],
      status: "unvisited",
      relations: [],
      level: "general",
      tags: [],
      node_type: "knowledge",
      html_files: [],
      guidance: null,
      primary_html_file: null,
    },
    { spaces: 2 },
  );
  await fse.writeJson(
    path.join(userDir, "nodes", "_trash.json"),
    { entries: [{ id: "old-topic", label: "旧话题", deleted_at: "2026-10-30T00:00:00.000Z" }] },
    { spaces: 2 },
  );
}

describe("upgradeUserData (eager V14→V15: link_target 补 null，含 _trash)", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("V14 升到 CURRENT：map/树上节点/trash 节点全盖戳，解析后 link_target 为 null", async () => {
    await createV14UserDir("v14user");
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("v14user");

    const result = await upgradeUserData("v14user", TEST_DIR, gitService);
    assert.equal(result.success, true);
    assert.equal(result.fromVersion, 14);
    assert.equal(result.toVersion, CURRENT_DATA_VERSION);

    const mapData = await fse.readJson(path.join(TEST_DIR, "v14user", "map.json"));
    assert.equal(mapData._version, CURRENT_DATA_VERSION);

    const mathNode = await fse.readJson(path.join(TEST_DIR, "v14user", "nodes", "math", "node.json"));
    assert.equal(mathNode._version, CURRENT_DATA_VERSION);
    assert.equal(mathNode.link_target, null);

    const trashNode = await fse.readJson(
      path.join(TEST_DIR, "v14user", "nodes", "_trash", "old-topic", "node.json"),
    );
    assert.equal(trashNode._version, CURRENT_DATA_VERSION);
    assert.equal(trashNode.link_target, null);
  });

  it("幂等：跑两次结果一致（第二次 no-op）", async () => {
    await createV14UserDir("v14idem");
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("v14idem");

    await upgradeUserData("v14idem", TEST_DIR, gitService);
    const math1 = await fse.readJson(path.join(TEST_DIR, "v14idem", "nodes", "math", "node.json"));

    const result2 = await upgradeUserData("v14idem", TEST_DIR, gitService);
    assert.equal(result2.success, true);
    assert.equal(result2.fromVersion, CURRENT_DATA_VERSION);

    const math2 = await fse.readJson(path.join(TEST_DIR, "v14idem", "nodes", "math", "node.json"));
    assert.deepEqual(math1, math2);
    assert.equal(math2._version, CURRENT_DATA_VERSION);
  });
});

describe("upgradeSingleNodeData 空串归一化（T1）", () => {
  it("link_target: '' → null（真节点，不静默丢性质）", async () => {
    const { upgradeSingleNodeData } = await import("../data-migrators.js");
    const out = upgradeSingleNodeData({ id: "x", link_target: "" });
    assert.equal(out.link_target, null);
  });
});

describe("upgradeNodeDataToCurrent V14→V15 (pure function)", () => {
  it("V14 node 无 link_target 字段：链不断裂，_version 盖到 CURRENT", () => {
    const v14Node = { id: "math", label: "数学", _version: 14, children: [] };
    const result = upgradeNodeDataToCurrent(v14Node as unknown as Record<string, unknown>, 14);
    assert.equal(result._version, CURRENT_DATA_VERSION);
    assert.equal(result.label, "数学");
  });

  it("upgradeNodeV14toV15 是 no-op passthrough（schema default 负责补 null）", () => {
    const raw = { id: "x", _version: 14 };
    assert.deepEqual(upgradeNodeV14toV15(raw), raw);
  });
});
