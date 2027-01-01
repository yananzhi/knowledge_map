import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { CURRENT_DATA_VERSION, KnowledgeNodeSchema, resolveNodeSchema } from "@knowledge-world/shared";
import { removeDirWithRetry } from "../../_test-utils.js";
import { GitStateService } from "../git-state-service.js";
import {
  readDataVersion,
  upgradeNodeDataToCurrent,
  upgradeSingleNodeData,
  upgradeUserData,
} from "../data-migrators.js";

const TEST_DIR = path.join(process.cwd(), "data-test", "v19-node-type-migration");

describe("V18 → V19 migration: page:exercise → page:quiz", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("pure: upgradeNodeDataToCurrent(V18) maps page:exercise to page:quiz and stamps the current version", () => {
    const migrated = upgradeNodeDataToCurrent({
      id: "math-exercise",
      label: "练习",
      node_type: "page:exercise",
      _version: 18,
    }, 18) as Record<string, unknown>;
    assert.equal(migrated.node_type, "page:quiz");
    assert.equal(migrated._version, CURRENT_DATA_VERSION);
    assert.equal(KnowledgeNodeSchema.safeParse(migrated).success, true);
  });

  it("pure: V20 changes only the version of a V19 node", () => {
    const node = { id: "intro", label: "讲解", node_type: "page:intro", _version: 19 };
    assert.deepEqual(upgradeNodeDataToCurrent(node, 19), { ...node, _version: CURRENT_DATA_VERSION });
    assert.equal(resolveNodeSchema(19), resolveNodeSchema(20));
  });

  it("pure: non-exercise node keeps node_type while upgrading", () => {
    const intro = upgradeNodeDataToCurrent({ id: "intro", label: "讲解", node_type: "page:intro", _version: 18 }, 18) as Record<string, unknown>;
    assert.equal(intro.node_type, "page:intro");
    assert.equal(intro._version, CURRENT_DATA_VERSION);
    const knowledge = upgradeNodeDataToCurrent({ id: "k", label: "概念", _version: 18 }, 18) as Record<string, unknown>;
    assert.equal(knowledge.node_type, undefined);
  });

  it("pure: V17 node chain reaches V19 and maps page:exercise", () => {
    const migrated = upgradeNodeDataToCurrent({ id: "x", label: "题", node_type: "page:exercise", _version: 17 }, 17) as Record<string, unknown>;
    assert.equal(migrated.node_type, "page:quiz");
    assert.equal(migrated._version, CURRENT_DATA_VERSION);
  });

  it("lazy safety net: upgradeSingleNodeData maps page:exercise without touching _version", () => {
    const raw = { id: "legacy", label: "旧题页", node_type: "page:exercise", _version: 18 };
    const next = upgradeSingleNodeData(raw);
    assert.equal(next.node_type, "page:quiz");
    assert.equal(next._version, 18);
  });

  it("historical schema: V17/V18 still parse page:exercise, current V19 rejects it", () => {
    const old = { id: "legacy", label: "旧题页", node_type: "page:exercise" };
    assert.equal(resolveNodeSchema(17).safeParse(old).success, true);
    assert.equal(resolveNodeSchema(18).safeParse(old).success, true);
    assert.equal(KnowledgeNodeSchema.safeParse(old).success, false);
  });

  it("eager: migrates active + _trash node.json, preserves HTML bytes and other fields, idempotent", async () => {
    const user = "v18user";
    const userDir = path.join(TEST_DIR, user);
    await fse.ensureDir(path.join(userDir, "nodes", "math"));
    await fse.ensureDir(path.join(userDir, "nodes", "math-exercise"));
    await fse.ensureDir(path.join(userDir, "nodes", "math-intro"));
    await fse.ensureDir(path.join(userDir, "nodes", "_trash", "old-exercise"));

    await fse.writeJson(path.join(userDir, "map.json"), {
      _version: 18, id: "root", label: "知识地图", children: ["math", "math-exercise", "math-intro"],
    }, { spaces: 2 });
    await fse.writeJson(path.join(userDir, "nodes", "math", "node.json"), {
      _version: 18, id: "math", label: "数学", children: ["math-exercise", "math-intro"], node_type: "knowledge",
    }, { spaces: 2 });
    await fse.writeJson(path.join(userDir, "nodes", "math-exercise", "node.json"), {
      _version: 18, id: "math-exercise", label: "数学练习", parent: "math", children: [],
      node_type: "page:exercise", html_files: ["math-exercise.html"], primary_html_file: "math-exercise.html",
    }, { spaces: 2 });
    const htmlBefore = "<html><body><div data-q-id=\"Q1\">题</div></body></html>";
    await fse.writeFile(path.join(userDir, "nodes", "math-exercise", "math-exercise.html"), htmlBefore, "utf8");
    await fse.writeJson(path.join(userDir, "nodes", "math-intro", "node.json"), {
      _version: 18, id: "math-intro", label: "数学介绍", parent: "math", children: [], node_type: "page:intro",
    }, { spaces: 2 });
    await fse.writeJson(path.join(userDir, "nodes", "_trash", "old-exercise", "node.json"), {
      _version: 18, id: "old-exercise", label: "旧练习", children: [], node_type: "page:exercise", deleted: true,
    }, { spaces: 2 });

    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo(user);
    assert.equal(await readDataVersion(user, TEST_DIR), 18);

    const result = await upgradeUserData(user, TEST_DIR, gitService);
    assert.equal(result.success, true, result.error);
    assert.equal(result.fromVersion, 18);
    assert.equal(result.toVersion, CURRENT_DATA_VERSION);

    const map = await fse.readJson(path.join(userDir, "map.json")) as Record<string, unknown>;
    assert.equal(map._version, CURRENT_DATA_VERSION);
    const math = await fse.readJson(path.join(userDir, "nodes", "math", "node.json")) as Record<string, unknown>;
    assert.equal(math._version, CURRENT_DATA_VERSION);
    assert.equal(math.node_type, "knowledge");
    const exercise = await fse.readJson(path.join(userDir, "nodes", "math-exercise", "node.json")) as Record<string, unknown>;
    assert.equal(exercise._version, CURRENT_DATA_VERSION);
    assert.equal(exercise.node_type, "page:quiz");
    assert.equal(exercise.primary_html_file, "math-exercise.html");
    const intro = await fse.readJson(path.join(userDir, "nodes", "math-intro", "node.json")) as Record<string, unknown>;
    assert.equal(intro.node_type, "page:intro");
    const trash = await fse.readJson(path.join(userDir, "nodes", "_trash", "old-exercise", "node.json")) as Record<string, unknown>;
    assert.equal(trash.node_type, "page:quiz");
    assert.equal(trash._version, CURRENT_DATA_VERSION);
    assert.equal(await fse.readFile(path.join(userDir, "nodes", "math-exercise", "math-exercise.html"), "utf8"), htmlBefore);

    const second = await upgradeUserData(user, TEST_DIR, gitService);
    assert.equal(second.success, true);
    assert.equal(second.fromVersion, CURRENT_DATA_VERSION);
  });
});
