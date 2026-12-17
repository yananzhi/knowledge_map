/**
 * map-tools-combine-in-node.test.ts — B-2（2026-09-21）：combine_pages 形状② 节点内多页合一。
 *
 * 形状②：`node_id + html` ⇒ 写 `{node_id}.html`（规范名 ⇒ 显示页）+ 旧页归档进 `archive/`。
 * 与形状①（多节点合并）互斥：两种形状有且仅有一种通过。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { MapService } from "../../services/map-service.js";
import { makeMapTools } from "./map-tools.js";
import { ProfileService } from "../../services/profile-service.js";
import { LearningPlanService } from "../../services/learning-plan-service.js";
import { SkillsService } from "../../services/skills-service.js";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";
import { removeDirWithRetry } from "../../_test-utils.js";

const TEST_DIR = path.join(process.cwd(), `data-test-combine-in-node-${process.pid}-${Date.now()}`);
const USER = "u-combine-in";

async function seedTwoPageNode(): Promise<void> {
  const map = new MapService(TEST_DIR);
  await map.initUser(USER, [{ id: "science", label: "科学" }]);
  await map.addNode(USER, "science", {
    id: "money-management",
    label: "管钱",
    parent: "science",
    status: "unvisited",
    children: [],
    relations: [],
    level: "general",
    tags: [],
    node_type: "knowledge",
    html_files: [],
    _version: CURRENT_DATA_VERSION,
  });
  await map.addHtmlFile(USER, "money-management", "financial-literacy.html", "<h1>财商</h1>", { allowBindingChange: true });
  await map.addHtmlFile(USER, "money-management", "financial-management.html", "<h1>管钱能力</h1>", { allowBindingChange: true });
}

function tools() {
  const mapService = new MapService(TEST_DIR);
  const ctx = {
    userId: USER,
    dataDir: TEST_DIR,
    mapService,
    profileService: new ProfileService(mapService),
    learningPlanService: new LearningPlanService(mapService),
    skillsService: new SkillsService(TEST_DIR),
    llmConfig: undefined,
    introGenerationMode: undefined,
    introModelOverride: undefined,
    quizEvalModelOverride: undefined,
    reviewModelOverride: undefined,
    reviewAnimationMode: undefined,
    rawLog: undefined,
    abortSignal: undefined,
    selectedNodeId: undefined,
    parentTraceCtx: undefined,
    sessionId: undefined,
  };
  return makeMapTools(ctx as never);
}

describe("B-2 combine_pages 形状②：节点内多页合一", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await seedTwoPageNode();
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("两页合一：写规范名整合页 + 旧页归档 + 显示页为规范名", async () => {
    const out = await tools().combine_pages.execute({
      node_id: "money-management",
      html: "<h1>合一</h1><p>两页合成一页。</p>",
    });
    assert.equal(out.success, true, out.display);
    const map = new MapService(TEST_DIR);
    const node = await map.readNode(USER, "money-management");
    assert.deepEqual(node.html_files, ["money-management.html"]);
    const primary = await map.readFullMap(USER).then((m) => m.nodes["money-management"]?.html_file);
    assert.equal(primary, "money-management.html");
    assert.equal(await fse.pathExists(path.join(TEST_DIR, USER, "nodes", "money-management", "archive", "financial-literacy.html")), true);
    assert.equal(await fse.pathExists(path.join(TEST_DIR, USER, "nodes", "money-management", "archive", "financial-management.html")), true);
  });

  it("单页节点拒绝合页（不需要合页）", async () => {
    const map = new MapService(TEST_DIR);
    await map.addNode(USER, "science", {
      id: "single-page", label: "单页", parent: "science", status: "unvisited",
      children: [], relations: [], level: "general", tags: [],
      node_type: "knowledge", html_files: [], _version: CURRENT_DATA_VERSION,
    });
    await map.addHtmlFile(USER, "single-page", "single-page.html", "<h1>单</h1>");
    const out = await tools().combine_pages.execute({ node_id: "single-page", html: "<h1>x</h1>" });
    assert.equal(out.success, false);
    assert.ok(out.display.includes("不需要合页"));
  });

  it("两种形状互斥：同时传 node_ids + node_id 被拒绝", async () => {
    const out = await tools().combine_pages.execute({
      node_ids: ["a", "b"],
      merged_node_id: "m",
      merged_node_label: "M",
      node_id: "money-management",
      html: "<h1>x</h1>",
    });
    assert.equal(out.success, false);
    assert.ok(out.display.includes("二选一"));
  });

  it("两种形状互斥：只传 html（无形状字段）被拒绝", async () => {
    const out = await tools().combine_pages.execute({ html: "<h1>x</h1>" });
    assert.equal(out.success, false);
  });

  it("形状①回归：多节点合并仍可用（骨架未动）", async () => {
    const map = new MapService(TEST_DIR);
    await map.addNode(USER, "science", {
      id: "sib-a", label: "A", parent: "science", status: "unvisited",
      children: [], relations: [], level: "general", tags: [],
      node_type: "knowledge", html_files: [], _version: CURRENT_DATA_VERSION,
    });
    await map.addNode(USER, "science", {
      id: "sib-b", label: "B", parent: "science", status: "unvisited",
      children: [], relations: [], level: "general", tags: [],
      node_type: "knowledge", html_files: [], _version: CURRENT_DATA_VERSION,
    });
    const out = await tools().combine_pages.execute({
      node_ids: ["sib-a", "sib-b"],
      merged_node_id: "sib-merged",
      merged_node_label: "合",
      html: "<h1>合</h1>",
    });
    assert.equal(out.success, true, out.display);
    const merged = await map.readNode(USER, "sib-merged");
    assert.deepEqual(merged.html_files, ["sib-merged.html"]);
  });
});
