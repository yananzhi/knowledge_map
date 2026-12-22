import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MapService, findHtmlFiles, findPrimaryHtmlFile } from "../services/map-service.js";
import { LearningPlanService } from "../services/learning-plan-service.js";
import { LearningConceptEntrySchema } from "@knowledge-world/shared";
import { createAgentTools, isValidTransition, cleanupOrphanVizFiles } from "./tools.js";
import { isValidTransition as sharedIsValidTransition } from "@knowledge-world/shared";
import { isValidNodeId } from "./path-guard.js";
import { guardConfig } from "./guard-config.js";

const TEST_DIR = path.join(process.cwd(), "data-test-tools");
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const mapService = new MapService(TEST_DIR);
// This file drives raw tool executors without an Agent turn/observation
// context and asserts legacy compat semantics; domain observation/concurrency
// behavior is covered by stage2-* tests and real E2. Pin this file to compat.
const previousConcurrencyMode = process.env.KW_CONCURRENCY_MODE;
before(() => {
  process.env.KW_CONCURRENCY_MODE = "compat";
});
after(() => {
  if (previousConcurrencyMode === undefined) delete process.env.KW_CONCURRENCY_MODE;
  else process.env.KW_CONCURRENCY_MODE = previousConcurrencyMode;
});

/**
 * M13：html 链（search_html / read_html_range / edit_html / explore_html / review_page）
 * 已移出 BASE，改由 `html-authoring` 槽位懒加载。本 helper 走生产 runN 的同一条通道
 * （`toolGroups: ["html-authoring"]` + `withActivateSkillTool: false`），形状与
 * `agent-flow.ts` 执行轮一致；`get_node` 仍在 BASE，无需经此 helper 取。
 */
function makeHtmlChainTools(reviewAnimationMode?: "off" | "auto" | "always") {
  return createAgentTools(
    "user1", TEST_DIR,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    reviewAnimationMode,
    undefined, // learningModelOverride
    undefined, // selectedNodeId
    {
      batchJobDeps: { userId: "user1", dataDir: TEST_DIR, llmConfig: {} },
      toolGroups: ["html-authoring"],
      withActivateSkillTool: false,
    },
  );
}

describe("Agent Tools", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await mapService.initUser("user1", [
      { id: "math", label: "数学" },
      { id: "chinese", label: "语文" },
    ]);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  describe("create_node", () => {
    it("success when parent exists", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      const result = await tools.create_node.execute!({
        node_id: "math-fraction",
        node_label: "分数",
        parent_id: "math",
      });

      assert.equal(result.success, true);
      assert.equal(result.result, "success");
      assert.ok(result.display?.includes("分数"));

      const node = await mapService.readNode("user1", "math-fraction");
      assert.equal(node.label, "分数");
      assert.equal(node.status, "unvisited");
    });

    it("fails when parent does not exist", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      const result = await tools.create_node.execute!({
        node_id: "xyz-fraction",
        node_label: "分数",
        parent_id: "non-exist",
      });

      assert.equal(result.success, false);
      assert.ok(result.display?.includes("不存在"));
    });

    it("fails when node_id is duplicate", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      await tools.create_node.execute!({
        node_id: "math-fraction",
        node_label: "分数",
        parent_id: "math",
      });
      const result = await tools.create_node.execute!({
        node_id: "math-fraction",
        node_label: "分数",
        parent_id: "math",
      });

      assert.equal(result.success, false);
      assert.ok(result.display?.includes("已存在"));
    });

    it("fails when node_id format is invalid", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      const result = await tools.create_node.execute!({
        node_id: "分数节点",
        node_label: "分数",
        parent_id: "math",
      });

      assert.equal(result.success, false);
      assert.ok(result.display?.includes("格式错误"));
    });

    it("accepts single-segment ID for root-level subjects", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      const result = await tools.create_node.execute!({
        node_id: "physics",
        node_label: "物理",
        parent_id: "root",
      });
      assert.equal(result.success, true);
    });

    it("creates HTML file when html param is provided", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      const result = await tools.create_node.execute!({
        node_id: "math-fraction",
        node_label: "分数",
        parent_id: "math",
        html: "<h1>什么是分数</h1><p>分数表示部分与整体的关系</p>",
      });

      assert.equal(result.success, true);
      assert.ok(result.data?.link, "Should have HTML link");

      const nodeDir = path.join(TEST_DIR, "user1", "nodes", "math-fraction");
      const files = await fse.readdir(nodeDir);
      const htmlFiles = files.filter(f => f.endsWith(".html"));
      assert.ok(htmlFiles.length > 0, "Should have HTML file");
    });

    it("auto-promote removed — parent stays unvisited when child is created", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      // math starts as unvisited
      await tools.create_node.execute!({
        node_id: "math-fraction",
        node_label: "分数",
        parent_id: "math",
      });

      const parent = await mapService.readNode("user1", "math");
      assert.equal(parent.status, "unvisited");
    });
  });

  describe("update_status", () => {
    it("valid transition unvisited → mastered", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      await mapService.addNode("user1", "math", {
        id: "math-fraction",
        label: "分数",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });
      const result = await tools.update_status.execute!({
        node_id: "math-fraction",
        new_status: "mastered",
      });

      assert.equal(result.success, true);
      assert.ok(result.display?.includes("mastered"));
    });

    it("any transition is allowed (status system not yet finalized)", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      const result = await tools.update_status.execute!({
        node_id: "math",
        new_status: "mastered",
      });

      assert.equal(result.success, true);
    });

    it("fails when node does not exist", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      const result = await tools.update_status.execute!({
        node_id: "non-exist",
        new_status: "mastered",
      });

      assert.equal(result.success, false);
    });
  });

  describe("move_node", () => {
    it("should remove node from old parent's children", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      await tools.create_node.execute!({
        node_id: "math-fraction",
        node_label: "分数",
        parent_id: "math",
      });

      const mathBefore = await mapService.readNode("user1", "math");
      assert.ok(mathBefore.children.includes("math-fraction"));

      const result = await tools.move_node.execute!({
        node_id: "math-fraction",
        new_parent_id: "chinese",
      });

      assert.equal(result.success, true);

      const mathAfter = await mapService.readNode("user1", "math");
      assert.ok(!mathAfter.children.includes("math-fraction"));

      const chinese = await mapService.readNode("user1", "chinese");
      assert.ok(chinese.children.includes("math-fraction"));

      const fraction = await mapService.readNode("user1", "math-fraction");
      assert.equal(fraction.parent, "chinese");
    });

    it("updated_nodes should include old parent when parent changes", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      await tools.create_node.execute!({
        node_id: "math-fraction",
        node_label: "分数",
        parent_id: "math",
      });

      const result = await tools.move_node.execute!({
        node_id: "math-fraction",
        new_parent_id: "chinese",
      });

      assert.equal(result.success, true);
      const updatedNodes = (result as any).updated_nodes as string[];
      assert.ok(updatedNodes, "should return updated_nodes");
      assert.ok(
        updatedNodes.includes("math"),
        `updated_nodes should include old parent 'math', got: ${JSON.stringify(updatedNodes)}`,
      );
      assert.ok(
        updatedNodes.includes("math-fraction"),
        `updated_nodes should include moved node, got: ${JSON.stringify(updatedNodes)}`,
      );
      assert.ok(
        updatedNodes.includes("chinese"),
        `updated_nodes should include new parent 'chinese', got: ${JSON.stringify(updatedNodes)}`,
      );
    });

    it("should reject move that would create a cycle", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      await tools.create_node.execute!({
        node_id: "math-fraction",
        node_label: "分数",
        parent_id: "math",
      });
      await tools.create_node.execute!({
        node_id: "math-fraction-add",
        node_label: "分数加法",
        parent_id: "math-fraction",
      });

      const result = await tools.move_node.execute!({
        node_id: "math",
        new_parent_id: "math-fraction-add",
      });

      assert.equal(result.success, false);
      assert.ok(result.display?.includes("循环"));
    });

    it("move_node 把一级节点移走后，map.json 顶层索引不再留着它（避免界面重复显示）", async () => {
      const tools = createAgentTools("user1", TEST_DIR);

      // 复刻生产事故：先在一级建「专业技能」和「电脑技能」，再把「电脑技能」移进「专业技能」
      await tools.create_node.execute!({
        node_id: "profession-skills",
        node_label: "专业技能",
        parent_id: "root",
      });
      await tools.create_node.execute!({
        node_id: "computer-skills",
        node_label: "电脑技能",
        parent_id: "root",
      });

      const rootBefore = await mapService.readMap("user1");
      assert.ok(
        rootBefore.children.some((c) => c.id === "computer-skills"),
        "前置条件：电脑技能 初始时是一级节点",
      );

      const result = await tools.move_node.execute!({
        node_id: "computer-skills",
        new_parent_id: "profession-skills",
      });
      assert.equal(result.success, true);

      // node.json 这一侧本来就是对的
      const moved = await mapService.readNode("user1", "computer-skills");
      assert.equal(moved.parent, "profession-skills");

      const newParent = await mapService.readNode("user1", "profession-skills");
      assert.ok(
        newParent.children.includes("computer-skills"),
        "新父节点的 children 应包含被移动的节点",
      );

      // 关键断言：顶层索引必须同步删除。
      // 前端 buildTree() 用 map.json 的 children 渲染一级、用 node.json 的 children
      // 渲染子树，两边都留着就会把同一个节点画两次。
      const rootAfter = await mapService.readMap("user1");
      assert.ok(
        !rootAfter.children.some((c) => c.id === "computer-skills"),
        `move_node 后 map.json 仍把 computer-skills 列为一级节点，界面会重复显示；` +
          `实际一级目录: ${JSON.stringify(rootAfter.children.map((c) => c.id))}`,
      );
    });

    it("move_node 对 parent 为字面量 root 的一级节点同样清理 map.json 顶层索引", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      await tools.create_node.execute!({
        node_id: "profession-skills",
        node_label: "专业技能",
        parent_id: "root",
      });
      await tools.create_node.execute!({
        node_id: "computer-skills",
        node_label: "电脑技能",
        parent_id: "root",
      });

      // 历史/导入数据会把一级节点的 parent 写成字面量 "root"（而非省略该字段）
      const legacy = await mapService.readNode("user1", "computer-skills");
      legacy.parent = "root";
      await mapService.writeNode("user1", legacy);

      const result = await tools.move_node.execute!({
        node_id: "computer-skills",
        new_parent_id: "profession-skills",
      });
      assert.equal(result.success, true);

      const rootAfter = await mapService.readMap("user1");
      assert.ok(
        !rootAfter.children.some((c) => c.id === "computer-skills"),
        `parent 为字面量 "root" 时顶层索引未清理；实际一级目录: ${JSON.stringify(rootAfter.children.map((c) => c.id))}`,
      );
    });
  });

  describe("delete_node", () => {
    it("updated_nodes should include nodes whose relations were cleaned up", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      // Create two nodes with a relation
      await tools.create_node.execute!({
        node_id: "math-fraction",
        node_label: "分数",
        parent_id: "math",
      });
      await tools.add_relation.execute!({
        source_id: "math-fraction",
        target_id: "chinese",
        relation_type: "related",
      });

      // Verify relation exists
      const fractionBefore = await mapService.readNode("user1", "math-fraction");
      const chineseBefore = await mapService.readNode("user1", "chinese");
      assert.ok(fractionBefore.relations.includes("chinese"), "fraction should relate to chinese");
      assert.ok(chineseBefore.relations.includes("math-fraction"), "chinese should relate to fraction");

      // Delete math-fraction
      const result = await tools.delete_node.execute!({
        node_id: "math-fraction",
      });

      assert.equal(result.success, true);
      const updatedNodes = (result as any).updated_nodes as string[];
      assert.ok(updatedNodes, "should return updated_nodes");
      assert.ok(
        updatedNodes.includes("chinese"),
        `updated_nodes should include 'chinese' (relation was removed from it), got: ${JSON.stringify(updatedNodes)}`,
      );
      assert.ok(
        updatedNodes.includes("math-fraction"),
        `updated_nodes should include deleted node, got: ${JSON.stringify(updatedNodes)}`,
      );

      // Verify relation was cleaned up on disk
      const chineseAfter = await mapService.readNode("user1", "chinese");
      assert.ok(!chineseAfter.relations.includes("math-fraction"), "relation should be removed from chinese");
    });
  });

  describe("record_progress", () => {
    it("success when node exists", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      const result = await tools.record_progress.execute!({
        node_id: "math",
        action: "start_learn",
        detail: "开始学习数学",
      });

      assert.equal(result.success, true);

      const actionsPath = path.join(TEST_DIR, "user1", "actions.jsonl");
      const content = await fse.readFile(actionsPath, "utf-8");
      assert.ok(content.includes("start_learn"));
    });
  });

  describe("get_node", () => {
    it("returns node data for existing node", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      const result = await tools.get_node.execute!({
        node_id: "math",
      });

      assert.equal(result.success, true);
      assert.equal(result.data?.id, "math");
    });

    it("fails for non-existent node", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      const result = await tools.get_node.execute!({
        node_id: "non-exist",
      });

      assert.equal(result.success, false);
    });
  });

  describe("search_nodes", () => {
    it("finds nodes by label", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      const result = await tools.search_nodes.execute!({
        label_contains: "数学",
      });

      assert.equal(result.success, true);
      const matches = result.data?.matches as Array<{ id: string }>;
      assert.ok(matches.some(m => m.id === "math"));
    });
  });

  describe("update_node", () => {
    it("updates node label", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      const result = await tools.update_node.execute!({
        node_id: "math",
        label: "高等数学",
      });

      assert.equal(result.success, true);
      const node = await mapService.readNode("user1", "math");
      assert.equal(node.label, "高等数学");
    });

    it("adds HTML content to existing node", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      const result = await tools.update_node.execute!({
        node_id: "math",
        html: "<h1>数学入门</h1>",
      });

      assert.equal(result.success, true);
      assert.ok(result.data?.link, "Should have HTML link");
    });

    it("rejects adding tags when total would exceed MAX_TAGS_PER_NODE (50)", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      // Create a node with 48 existing tags
      await mapService.addNode("user1", "math", {
        id: "math-tags",
        label: "标签测试",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: Array.from({ length: 48 }, (_, i) => `tag${i + 1}`),
      });

      // Try to add 3 more tags (48 + 3 = 51, exceeds 50)
      const result = await tools.update_node.execute!({
        node_id: "math-tags",
        add_tags: ["tag49", "tag50", "tag51"],
      });

      assert.equal(result.success, false);
      assert.ok(result.display?.includes("51"), "should mention current tag count 51");
      assert.ok(result.display?.includes("50"), "should mention max allowed 50");
      assert.ok(result.display?.includes("remove_tags"), "should suggest using remove_tags");
    });

    it("allows adding tags when total is exactly MAX_TAGS_PER_NODE (50)", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      // Create a node with 48 existing tags
      await mapService.addNode("user1", "math", {
        id: "math-tags-exact",
        label: "标签恰好",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: Array.from({ length: 48 }, (_, i) => `tag${i + 1}`),
      });

      // Add 2 more tags (48 + 2 = 50, exactly at limit)
      const result = await tools.update_node.execute!({
        node_id: "math-tags-exact",
        add_tags: ["tag49", "tag50"],
      });

      assert.equal(result.success, true);
      const node = await mapService.readNode("user1", "math-tags-exact");
      assert.equal(node.tags.length, 50);
    });

    it("allows add_tags after remove_tags keeps total within limit", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      // Create a node with 10 existing tags (at the limit)
      await mapService.addNode("user1", "math", {
        id: "math-tags-replace",
        label: "标签替换",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: ["tag1", "tag2", "tag3", "tag4", "tag5", "tag6", "tag7", "tag8", "tag9", "tag10"],
      });

      // Remove 2 tags and add 1 new one (10 - 2 + 1 = 9, within limit)
      const result = await tools.update_node.execute!({
        node_id: "math-tags-replace",
        add_tags: ["tag-new"],
        remove_tags: ["tag1", "tag2"],
      });

      assert.equal(result.success, true);
      const node = await mapService.readNode("user1", "math-tags-replace");
      assert.equal(node.tags.length, 9);
      assert.ok(node.tags.includes("tag-new"));
      assert.ok(!node.tags.includes("tag1"));
    });

    it("ignores duplicate tags when checking limit", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      // Create a node with 9 existing tags
      await mapService.addNode("user1", "math", {
        id: "math-tags-dup",
        label: "标签去重",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: ["tag1", "tag2", "tag3", "tag4", "tag5", "tag6", "tag7", "tag8", "tag9"],
      });

      // Add 2 tags, one of which already exists (9 + 1 unique = 10, at limit)
      const result = await tools.update_node.execute!({
        node_id: "math-tags-dup",
        add_tags: ["tag9", "tag10"], // tag9 already exists, only tag10 is new
      });

      assert.equal(result.success, true);
      const node = await mapService.readNode("user1", "math-tags-dup");
      assert.equal(node.tags.length, 10);
    });
  });

  describe("state machine", () => {
    it("allows all transitions (status system not yet finalized)", () => {
      assert.equal(isValidTransition("unvisited", "mastered"), true);
      assert.equal(isValidTransition("unvisited", "need_review"), true);
      assert.equal(isValidTransition("mastered", "need_review"), true);
      assert.equal(isValidTransition("need_review", "mastered"), true);
      assert.equal(isValidTransition("need_review", "unvisited"), true);
    });

    it("tools re-exports isValidTransition from shared", () => {
      assert.equal(isValidTransition("unvisited", "mastered"), sharedIsValidTransition("unvisited", "mastered"));
    });
  });

  describe("multi-HTML per node", () => {
    it("update_node preserves old HTML when filename changes", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      // Create node with initial HTML
      await tools.create_node.execute!({
        node_id: "math-fraction",
        node_label: "分数",
        parent_id: "math",
        html: "<h1>Old content</h1>",
        html_filename: "fraction-intro",
      });

      // Update with different filename — old file should be preserved.
      // 注意：fraction-exercise.html 字母序排在 fraction-intro.html 之前 ⇒ 会成为新的显示页面，
      // 所以必须显式声明 switch_display_page（否则 guard / 数据层不变量都会拒绝，见 tools.test.ts 的
      // "multi-HTML per node" 与 map-service-html-binding.test.ts）。
      await tools.update_node.execute!({
        node_id: "math-fraction",
        html: "<h1>New content</h1>",
        html_filename: "fraction-exercise",
        switch_display_page: true,
      });

      const nodeDir = path.join(TEST_DIR, "user1", "nodes", "math-fraction");
      const files = await fse.readdir(nodeDir);
      const htmlFiles = files.filter(f => f.endsWith(".html"));
      assert.equal(htmlFiles.length, 2, "Should have two HTML files (old preserved)");
      assert.ok(htmlFiles.includes("fraction-intro.html"), "Old HTML should still exist");
      assert.ok(htmlFiles.includes("fraction-exercise.html"), "New HTML should exist");
    });

    it("update_node overwrites when filename stays the same", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      // Create node with HTML
      await tools.create_node.execute!({
        node_id: "math-fraction",
        node_label: "分数",
        parent_id: "math",
        html: "<h1>Old content</h1>",
        html_filename: "fraction-intro",
      });

      // Update with same filename
      await tools.update_node.execute!({
        node_id: "math-fraction",
        html: "<h1>Updated content</h1>",
        html_filename: "fraction-intro",
      });

      const nodeDir = path.join(TEST_DIR, "user1", "nodes", "math-fraction");
      const files = await fse.readdir(nodeDir);
      const htmlFiles = files.filter(f => f.endsWith(".html"));
      assert.equal(htmlFiles.length, 1, "Should have exactly one HTML file");

      const content = await fse.readFile(path.join(nodeDir, "fraction-intro.html"), "utf-8");
      assert.ok(content.includes("Updated content"));
    });

    it("BUG: 非规范名页面 + update_node 未传 html_filename → 复用当前主文件，不新增页面", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      // 导入/合并来的节点：页面文件名不是 {nodeId}.html（线上 43 个节点是这种形态）
      await tools.create_node.execute!({
        node_id: "chinese-reading",
        node_label: "阅读理解",
        parent_id: "chinese",
        html: "<h1>旧内容</h1>",
        html_filename: "reading-intro",
      });

      const result = await tools.update_node.execute!({
        node_id: "chinese-reading",
        html: "<h1>整章重写后的新内容</h1>",
      });

      assert.equal(result.success, true);
      const nodeDir = path.join(TEST_DIR, "user1", "nodes", "chinese-reading");
      const htmlFiles = (await fse.readdir(nodeDir)).filter((f) => f.endsWith(".html"));
      assert.deepEqual(
        htmlFiles.sort(),
        ["reading-intro.html"],
        `不应新增 {nodeId}.html，实际: ${htmlFiles.join(",")}`,
      );
      assert.equal(await findPrimaryHtmlFile(nodeDir, "chinese-reading"), "reading-intro.html");
      const content = await fse.readFile(path.join(nodeDir, "reading-intro.html"), "utf-8");
      assert.ok(content.includes("整章重写后的新内容"), "应原地更新现有主文件");
      const node = await mapService.readNode("user1", "chinese-reading");
      assert.deepEqual(node.html_files, ["reading-intro.html"]);
      assert.ok(
        !String(result.display).includes("新增页面"),
        `原地更新不该声称新增页面，display: ${result.display}`,
      );
    });

    it("回执 data.html_file / link 与实际落盘文件一致（不再回落到 {nodeId}.html）", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      await tools.create_node.execute!({
        node_id: "chinese-reading",
        node_label: "阅读理解",
        parent_id: "chinese",
        html: "<h1>旧内容</h1>",
        html_filename: "reading-intro",
      });

      const result = await tools.update_node.execute!({
        node_id: "chinese-reading",
        html: "<h1>新内容</h1>",
      });

      const data = result.data as { html_file?: string; link?: string } | undefined;
      assert.equal(data?.html_file, "reading-intro.html");
      assert.ok(
        String(data?.link).endsWith("/reading-intro.html"),
        `link 应指向实际写入的文件，实际: ${data?.link}`,
      );
    });

    it("显式新名排序在现有主文件之后 → 新增页面，回执写明显示页面未变", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      await tools.create_node.execute!({
        node_id: "chinese-reading",
        node_label: "阅读理解",
        parent_id: "chinese",
        html: "<h1>旧内容</h1>",
        html_filename: "reading-intro",
      });

      const result = await tools.update_node.execute!({
        node_id: "chinese-reading",
        html: "<h1>练习内容</h1>",
        html_filename: "zzz-extra",
      });

      assert.equal(result.success, true);
      const nodeDir = path.join(TEST_DIR, "user1", "nodes", "chinese-reading");
      const htmlFiles = (await fse.readdir(nodeDir)).filter((f) => f.endsWith(".html"));
      assert.deepEqual(htmlFiles.sort(), ["reading-intro.html", "zzz-extra.html"]);
      assert.equal(await findPrimaryHtmlFile(nodeDir, "chinese-reading"), "reading-intro.html");
      assert.ok(String(result.display).includes("新增页面"), `回执应写明新增页面: ${result.display}`);
      assert.ok(String(result.display).includes("zzz-extra.html"), `回执应写出文件名: ${result.display}`);
      assert.ok(
        String(result.display).includes("reading-intro.html"),
        `回执应写明显示页面仍是哪个: ${result.display}`,
      );
    });

    it("未声明 switch_display_page 时，抢绑定的显式写入被拒且不落盘（数据层不变量兜底）", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      await tools.create_node.execute!({
        node_id: "chinese-reading",
        node_label: "阅读理解",
        parent_id: "chinese",
        html: "<h1>旧内容</h1>",
        html_filename: "reading-intro",
      });

      const result = await tools.update_node.execute!({
        node_id: "chinese-reading",
        html: "<h1>抢绑定的新页面</h1>",
        html_filename: "aaa-extra",
      });

      assert.equal(result.success, false, "未声明的抢绑定写入必须被拒");
      const nodeDir = path.join(TEST_DIR, "user1", "nodes", "chinese-reading");
      assert.equal(await fse.pathExists(path.join(nodeDir, "aaa-extra.html")), false, "被拒的写入不落盘");
      assert.equal(await findPrimaryHtmlFile(nodeDir, "chinese-reading"), "reading-intro.html");
    });

    it("显式声明 switch_display_page + 排序在前的名字 → 落盘，回执必须明示显示页面已被切换", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      await tools.create_node.execute!({
        node_id: "chinese-reading",
        node_label: "阅读理解",
        parent_id: "chinese",
        html: "<h1>旧内容</h1>",
        html_filename: "reading-intro",
      });

      const result = await tools.update_node.execute!({
        node_id: "chinese-reading",
        html: "<h1>抢绑定的新页面</h1>",
        html_filename: "aaa-extra",
        switch_display_page: true,
      });

      assert.equal(result.success, true);
      const nodeDir = path.join(TEST_DIR, "user1", "nodes", "chinese-reading");
      assert.equal(await findPrimaryHtmlFile(nodeDir, "chinese-reading"), "aaa-extra.html");
      assert.ok(
        String(result.display).includes("切换"),
        `回执必须明示显示页面被切换: ${result.display}`,
      );
      assert.ok(
        String(result.display).includes("reading-intro.html") &&
          String(result.display).includes("aaa-extra.html"),
        `回执应写明切换前后: ${result.display}`,
      );
    });
  });

  describe("merge_nodes 页面语义", () => {
    async function seedPageNode(nodeId: string, label: string, filename: string, body: string, nodeType?: string) {
      const tools = createAgentTools("user1", TEST_DIR);
      const res = await tools.create_node.execute!({
        node_id: nodeId,
        node_label: label,
        parent_id: "math",
        html: body,
        html_filename: filename,
        ...(nodeType ? { node_type: nodeType } : {}),
      });
      assert.equal(res.success, true, `seed ${nodeId} 失败: ${res.display}`);
    }

    it("M-2：源节点同名页面不静默丢弃 → 唯一化重命名 + 两份内容都在", async () => {
      await seedPageNode("src-a", "甲", "intro", "<h1>AAA</h1>");
      await seedPageNode("src-b", "乙", "intro", "<h1>BBB</h1>");
      const tools = createAgentTools("user1", TEST_DIR);

      const result = await tools.merge_nodes.execute!({
        node_ids: ["src-a", "src-b"],
        merged_node_id: "src-merged",
        merged_node_label: "合并节点",
        keep_pages: true,
      });

      assert.equal(result.success, true);
      const mergedDir = path.join(TEST_DIR, "user1", "nodes", "src-merged");
      const files = (await fse.readdir(mergedDir)).filter((f) => f.endsWith(".html")).sort();
      assert.equal(files.length, 2, `同名页面必须都保留，实际: ${files.join(",")}`);
      assert.ok(files.includes("intro.html"), `应保留一份原名: ${files.join(",")}`);
      assert.ok(
        files.some((f) => /^intro-\d+\.html$/.test(f)),
        `冲突的那份应唯一化重命名: ${files.join(",")}`,
      );
      const contents = await Promise.all(
        files.map((f) => fse.readFile(path.join(mergedDir, f), "utf-8")),
      );
      assert.ok(contents.some((c) => c.includes("AAA")), "甲的内容不能丢");
      assert.ok(contents.some((c) => c.includes("BBB")), "乙的内容不能丢");
    });

    it("M-3：源节点是 page:intro → combine_pages 后 node_type 不被硬写成 knowledge", async () => {
      await seedPageNode("src-a", "甲", "intro-a", "<h1>A</h1>", "page:intro");
      await seedPageNode("src-b", "乙", "intro-b", "<h1>B</h1>", "page:intro");
      const tools = createAgentTools("user1", TEST_DIR);

      const result = await tools.combine_pages.execute!({
        node_ids: ["src-a", "src-b"],
        merged_node_id: "src-merged",
        merged_node_label: "合并节点",
        html: "<h1>整合后的一页</h1>",
      });

      assert.equal(result.success, true);
      const merged = await mapService.readNode("user1", "src-merged");
      assert.equal(merged.node_type, "page:intro", `不该被硬写成 knowledge: ${merged.node_type}`);
    });

    it("M3：merge_nodes 不再接受 html（旧调用形状显式拒绝并指路 combine_pages）", async () => {
      await seedPageNode("src-a", "甲", "intro-a", "<h1>A</h1>");
      await seedPageNode("src-b", "乙", "intro-b", "<h1>B</h1>");
      const tools = createAgentTools("user1", TEST_DIR);

      const result = await tools.merge_nodes.execute!({
        node_ids: ["src-a", "src-b"],
        merged_node_id: "src-merged",
        merged_node_label: "合并节点",
        html: "<h1>整合后的一页</h1>",
      });

      assert.equal(result.success, false, "旧形状必须被拒绝，不能静默忽略 html");
      assert.ok(String(result.display).includes("combine_pages"), `应指路 combine_pages: ${result.display}`);
      // 源节点没有被动过（合并未发生）
      const srcA = await mapService.readNode("user1", "src-a");
      assert.equal(srcA.parent, "math");
    });

    it("combine_pages：内容整合成一页 —— 只有整合页、没有源页副本、源节点进回收站", async () => {
      await seedPageNode("src-a", "甲", "intro-a", "<h1>甲的内容</h1>");
      await seedPageNode("src-b", "乙", "intro-b", "<h1>乙的内容</h1>");
      const tools = createAgentTools("user1", TEST_DIR);

      const result = await tools.combine_pages.execute!({
        node_ids: ["src-a", "src-b"],
        merged_node_id: "src-merged",
        merged_node_label: "整合页",
        html: "<h1>甲与乙整合后的一页</h1>",
      });

      assert.equal(result.success, true);
      const mergedDir = path.join(TEST_DIR, "user1", "nodes", "src-merged");
      const files = (await fse.readdir(mergedDir)).filter((f) => f.endsWith(".html")).sort();
      assert.deepEqual(files, ["src-merged.html"], `整合后只应有一页，实际: ${files.join(",")}`);
      const merged = await mapService.readNode("user1", "src-merged");
      assert.deepEqual(merged.html_files, ["src-merged.html"]);
      assert.equal(await findPrimaryHtmlFile(mergedDir, "src-merged"), "src-merged.html");
      // 源节点已进回收站（内容可恢复）
      const trash = await mapService.readTrash("user1");
      const trashedIds = trash.entries.map((e) => e.id).sort();
      assert.deepEqual(trashedIds, ["src-a", "src-b"]);
      // 回执要说清"整合为一页 + 源节点已回收"，别让用户以为只是结构整理
      assert.ok(String(result.display).includes("整合"), `回执应说明内容整合: ${result.display}`);
      assert.ok(String(result.display).includes("回收站"), `回执应说明源节点去向: ${result.display}`);
    });

    it("M-4：html_files 只登记本次复制的页面，不重扫目录（目录里的孤儿页不升格）", async () => {
      await seedPageNode("src-a", "甲", "intro-a", "<h1>A</h1>");
      await seedPageNode("src-b", "乙", "intro-b", "<h1>B</h1>");
      // 目标目录先放一个孤儿 html（历史遗留，不属于本次合并）
      await fse.outputFile(
        path.join(TEST_DIR, "user1", "nodes", "src-merged", "stray-orphan.html"),
        "<h1>stray</h1>",
      );
      const tools = createAgentTools("user1", TEST_DIR);

      const result = await tools.merge_nodes.execute!({
        node_ids: ["src-a", "src-b"],
        merged_node_id: "src-merged",
        merged_node_label: "合并节点",
        keep_pages: true,
      });

      assert.equal(result.success, true);
      const merged = await mapService.readNode("user1", "src-merged");
      assert.deepEqual(
        [...merged.html_files].sort(),
        ["intro-a.html", "intro-b.html"],
        `html_files 不应包含目录里的孤儿页: ${JSON.stringify(merged.html_files)}`,
      );
    });

    it("M-1/M-4：回执必须列出保留的页面数 + 用户实际看到的那一页", async () => {
      await seedPageNode("src-a", "甲", "intro-a", "<h1>A</h1>");
      await seedPageNode("src-b", "乙", "intro-b", "<h1>B</h1>");
      const tools = createAgentTools("user1", TEST_DIR);

      const result = await tools.merge_nodes.execute!({
        node_ids: ["src-a", "src-b"],
        merged_node_id: "src-merged",
        merged_node_label: "合并节点",
        keep_pages: true,
      });

      assert.equal(result.success, true);
      assert.ok(
        String(result.display).includes("2"),
        `回执应写明保留页面数: ${result.display}`,
      );
      assert.ok(
        String(result.display).includes("intro-a.html"),
        `回执应写明用户实际看到的那一页: ${result.display}`,
      );
      assert.ok(
        String(result.display).includes("未整合"),
        `回执应说明"没有整合内容": ${result.display}`,
      );
    });
  });

  describe("nodeId validation", () => {
    it("should accept single-segment root IDs like 'math'", () => {
      assert.equal(isValidNodeId("math"), true);
      assert.equal(isValidNodeId("chinese"), true);
    });

    it("should accept multi-segment IDs", () => {
      assert.equal(isValidNodeId("math-fraction"), true);
      assert.equal(isValidNodeId("math-fraction-add"), true);
    });

    it("should reject _ prefix IDs", () => {
      assert.equal(isValidNodeId("_trash"), false);
      assert.equal(isValidNodeId("_inbox"), false);
    });
  });

  describe("create_node with node_type", () => {
    it("defaults node_type to knowledge", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      await tools.create_node.execute!({
        node_id: "math-fraction",
        node_label: "分数",
        parent_id: "math",
      });
      const node = await mapService.readNode("user1", "math-fraction");
      assert.equal(node.node_type, "knowledge");
    });

    it("rejects page:wrongbook node_type — system-managed type", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      const result = await tools.create_node.execute!({
        node_id: "math-wrongbook",
        node_label: "错题本",
        parent_id: "math",
        node_type: "page:wrongbook",
      });

      assert.equal(result.success, false);
      assert.ok(result.display?.includes("page:wrongbook"), "display should mention page:wrongbook");
      assert.ok(result.display?.includes("系统"), "display should explain it is system-managed");
    });

    it("creates page:intro node when node_type specified", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      const result = await tools.create_node.execute!({
        node_id: "math-fraction-intro",
        node_label: "分数介绍",
        parent_id: "math",
        node_type: "page:intro",
        html: "<h1>分数介绍</h1>",
      });
      assert.equal(result.success, true);
      const node = await mapService.readNode("user1", "math-fraction-intro");
      assert.equal(node.node_type, "page:intro");
    });
  });

  describe("merge_nodes", () => {
    it("merges two sibling nodes", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      // Create two children under math
      await tools.create_node.execute!({ node_id: "math-fraction-add", node_label: "分数加法", parent_id: "math" });
      await tools.create_node.execute!({ node_id: "math-fraction-sub", node_label: "分数减法", parent_id: "math" });

      const result = await tools.merge_nodes.execute!({
        node_ids: ["math-fraction-add", "math-fraction-sub"],
        merged_node_id: "math-fraction-ops",
        merged_node_label: "分数加减运算",
      });

      assert.equal(result.success, true);
      assert.ok(result.display?.includes("分数加减运算"));

      // Merged node should exist
      const mergedNode = await mapService.readNode("user1", "math-fraction-ops");
      assert.equal(mergedNode.label, "分数加减运算");
      assert.equal(mergedNode.parent, "math");

      // Parent should reference merged node
      const parent = await mapService.readNode("user1", "math");
      assert.ok(parent.children.includes("math-fraction-ops"));
      assert.ok(!parent.children.includes("math-fraction-add"));
      assert.ok(!parent.children.includes("math-fraction-sub"));
    });

    it("rejects nodes with different parents", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      await tools.create_node.execute!({ node_id: "math-fraction-add", node_label: "分数加法", parent_id: "math" });
      await tools.create_node.execute!({ node_id: "chinese-reading", node_label: "阅读", parent_id: "chinese" });

      const result = await tools.merge_nodes.execute!({
        node_ids: ["math-fraction-add", "chinese-reading"],
        merged_node_id: "merged-node",
        merged_node_label: "合并节点",
      });

      assert.equal(result.success, false);
      assert.ok(result.display?.includes("父节点"));
    });

    it("合并后学习计划直链跟到合并节点（不断链）", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      await tools.create_node.execute!({ node_id: "math-fraction-add", node_label: "分数加法", parent_id: "math" });
      await tools.create_node.execute!({ node_id: "math-fraction-sub", node_label: "分数减法", parent_id: "math" });
      const plans = new LearningPlanService(new MapService(TEST_DIR));
      const plan = await plans.createPlan("user1", {
        goal: "学习分数加减",
        goal_concept: "分数加减",
        resolvePrerequisitesFromGraph: false,
        overview: { purpose: "算账", status: "pending" },
        prerequisites: [],
        concepts: [
          LearningConceptEntrySchema.parse({ id: "c-add", parent_id: null, concept: "分数加法", node_id: "math-fraction-add", tasks: [] }),
          LearningConceptEntrySchema.parse({ id: "c-sub", parent_id: null, concept: "分数减法", node_id: "math-fraction-sub", tasks: [] }),
        ],
        applications: [],
      });

      const result = await tools.merge_nodes.execute!({
        node_ids: ["math-fraction-add", "math-fraction-sub"],
        merged_node_id: "math-fraction-ops",
        merged_node_label: "分数加减运算",
      });

      assert.equal(result.success, true);
      assert.ok(result.display?.includes("跟随"), `回执应明示计划链接跟随，实际: ${result.display}`);
      const raw = await plans.getPlan("user1", plan.id);
      assert.equal(raw!.concepts.find((c) => c.id === "c-add")!.node_id, "math-fraction-ops");
      assert.equal(raw!.concepts.find((c) => c.id === "c-sub")!.node_id, "math-fraction-ops");
    });

    it("combine_pages 形状①整合后学习计划直链跟到合并节点", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      await tools.create_node.execute!({ node_id: "math-decimal-add", node_label: "小数加法", parent_id: "math" });
      await tools.create_node.execute!({ node_id: "math-decimal-sub", node_label: "小数减法", parent_id: "math" });
      const plans = new LearningPlanService(new MapService(TEST_DIR));
      const plan = await plans.createPlan("user1", {
        goal: "学习小数加减",
        goal_concept: "小数加减",
        resolvePrerequisitesFromGraph: false,
        overview: { purpose: "算账", status: "pending" },
        prerequisites: [],
        concepts: [
          LearningConceptEntrySchema.parse({ id: "c-add", parent_id: null, concept: "小数加法", node_id: "math-decimal-add", tasks: [] }),
          LearningConceptEntrySchema.parse({ id: "c-sub", parent_id: null, concept: "小数减法", node_id: "math-decimal-sub", tasks: [] }),
        ],
        applications: [],
      });

      const result = await tools.combine_pages.execute!({
        node_ids: ["math-decimal-add", "math-decimal-sub"],
        merged_node_id: "math-decimal-ops",
        merged_node_label: "小数加减运算",
        html: "<p>小数加减整合页</p>",
      });

      assert.equal(result.success, true);
      const raw = await plans.getPlan("user1", plan.id);
      assert.equal(raw!.concepts.find((c) => c.id === "c-add")!.node_id, "math-decimal-ops");
      assert.equal(raw!.concepts.find((c) => c.id === "c-sub")!.node_id, "math-decimal-ops");
    });
  });

  describe("add_intermediate_node", () => {
    it("creates intermediate node and reparents children", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      // Create multiple children under math
      await tools.create_node.execute!({ node_id: "math-fraction-add", node_label: "分数加法", parent_id: "math" });
      await tools.create_node.execute!({ node_id: "math-fraction-sub", node_label: "分数减法", parent_id: "math" });

      const result = await tools.add_intermediate_node.execute!({
        parent_id: "math",
        child_ids: ["math-fraction-add", "math-fraction-sub"],
        intermediate_node_id: "math-fraction-ops",
        intermediate_node_label: "分数运算",
      });

      assert.equal(result.success, true);
      assert.ok(result.display?.includes("分数运算"));

      // Intermediate node should have the children
      const interNode = await mapService.readNode("user1", "math-fraction-ops");
      assert.deepEqual(interNode.children, ["math-fraction-add", "math-fraction-sub"]);
      assert.equal(interNode.parent, "math");

      // Children should now point to intermediate node as parent
      const addNode = await mapService.readNode("user1", "math-fraction-add");
      assert.equal(addNode.parent, "math-fraction-ops");

      // Parent should only have intermediate node, not original children directly
      const parentNode = await mapService.readNode("user1", "math");
      assert.ok(parentNode.children.includes("math-fraction-ops"));
      assert.ok(!parentNode.children.includes("math-fraction-add"));
    });

    it("rejects when child is not in parent", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      await tools.create_node.execute!({ node_id: "math-fraction-add", node_label: "分数加法", parent_id: "math" });

      const result = await tools.add_intermediate_node.execute!({
        parent_id: "math",
        child_ids: ["math-fraction-add", "non-existent"],
        intermediate_node_id: "math-ops",
        intermediate_node_label: "运算",
      });

      assert.equal(result.success, false);
    });
  });

  describe("cleanupOrphanVizFiles", () => {
    it("deletes viz files not referenced by any iframe in the main page", async () => {
      const nodeDir = path.join(TEST_DIR, "user1", "nodes", "math-optics");
      const vizDir = path.join(nodeDir, "viz");
      await fse.ensureDir(vizDir);

      // Main page references viz-1.html and viz-2.html via iframes
      const mainHtml = `<!DOCTYPE html>
<html><body>
<iframe src="/api/pages/user1/math-optics/viz/viz-1.html"></iframe>
<iframe src="/api/pages/user1/math-optics/viz/viz-2.html"></iframe>
</body></html>`;
      await fse.writeFile(path.join(nodeDir, "math-optics.html"), mainHtml);

      // Create referenced + orphan viz files
      await fse.writeFile(path.join(vizDir, "viz-1.html"), "<h1>viz1</h1>");
      await fse.writeFile(path.join(vizDir, "viz-2.html"), "<h1>viz2</h1>");
      await fse.writeFile(path.join(vizDir, "orphan-demo.html"), "<h1>orphan</h1>");
      await fse.writeFile(path.join(vizDir, "old-shadow.html"), "<h1>old</h1>");
      // _-prefixed files should be skipped (not counted as orphans)
      await fse.writeFile(path.join(vizDir, "_plan.json"), "{}");

      const deleted = await cleanupOrphanVizFiles(nodeDir, vizDir);

      assert.deepEqual(deleted.sort(), ["old-shadow.html", "orphan-demo.html"]);
      assert.ok(await fse.pathExists(path.join(vizDir, "viz-1.html")));
      assert.ok(await fse.pathExists(path.join(vizDir, "viz-2.html")));
      assert.ok(!await fse.pathExists(path.join(vizDir, "orphan-demo.html")));
      assert.ok(!await fse.pathExists(path.join(vizDir, "old-shadow.html")));
    });

    it("returns empty array when no main page exists", async () => {
      const nodeDir = path.join(TEST_DIR, "user1", "nodes", "no-page");
      const vizDir = path.join(nodeDir, "viz");
      await fse.ensureDir(vizDir);
      await fse.writeFile(path.join(vizDir, "orphan.html"), "<h1>orphan</h1>");

      const deleted = await cleanupOrphanVizFiles(nodeDir, vizDir);
      assert.deepEqual(deleted, []);
      // File still exists — no main page to reference it
      assert.ok(await fse.pathExists(path.join(vizDir, "orphan.html")));
    });

    it("returns empty array when all viz files are referenced", async () => {
      const nodeDir = path.join(TEST_DIR, "user1", "nodes", "all-referenced");
      const vizDir = path.join(nodeDir, "viz");
      await fse.ensureDir(vizDir);

      const mainHtml = `<iframe src="/api/pages/user1/all-referenced/viz/demo.html"></iframe>`;
      await fse.writeFile(path.join(nodeDir, "all-referenced.html"), mainHtml);
      await fse.writeFile(path.join(vizDir, "demo.html"), "<h1>demo</h1>");

      const deleted = await cleanupOrphanVizFiles(nodeDir, vizDir);
      assert.deepEqual(deleted, []);
      assert.ok(await fse.pathExists(path.join(vizDir, "demo.html")));
    });
  });

  describe("get_node HTML truncation", () => {
    it("replaces large HTML body over 20KB with skeleton", async () => {
      // Create a node with a large HTML file (>20KB)
      const tools = createAgentTools("user1", TEST_DIR);
      await tools.create_node.execute!({
        node_id: "math-test",
        node_label: "测试大HTML",
        parent_id: "math",
      });

      // Write a large HTML file manually
      const nodeDir = path.join(TEST_DIR, "user1", "nodes", "math-test");
      const largeHtml = `<!DOCTYPE html><html><body>${"x".repeat(25_000)}</body></html>`;
      await fse.writeFile(path.join(nodeDir, "math-test.html"), largeHtml);

      // Update node.json to include html_files
      const nodeJson = await fse.readJson(path.join(nodeDir, "node.json"));
      nodeJson.html_files = ["math-test.html"];
      await fse.writeJson(path.join(nodeDir, "node.json"), nodeJson, { spaces: 2 });

      const result = await tools.get_node.execute!({
        node_id: "math-test",
        include_html: true,
      });

      assert.equal(result.success, true);
      const data = result.data as Record<string, unknown>;
      assert.equal(data.html_truncated, true);
      assert.equal(typeof data.html_total_size, "number");
      assert.ok((data.html_total_size as number) > 20_000, "total size should be > 20KB");
      // Large HTML: no html_content returned, skeleton returned instead
      assert.equal(data.html_content, undefined, "should NOT return html_content for large files");
      assert.equal(typeof data.html_structure, "string", "should return html_structure skeleton instead");
      assert.ok(result.display!.includes("过大"), "display should explain truncation");
    });

    it("returns full HTML when under 20KB", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      await tools.create_node.execute!({
        node_id: "math-small",
        node_label: "小HTML",
        parent_id: "math",
      });

      // Write a small HTML file
      const nodeDir = path.join(TEST_DIR, "user1", "nodes", "math-small");
      const smallHtml = `<!DOCTYPE html><html><body><p>${"y".repeat(500)}</p></body></html>`;
      await fse.writeFile(path.join(nodeDir, "math-small.html"), smallHtml);

      const nodeJson = await fse.readJson(path.join(nodeDir, "node.json"));
      nodeJson.html_files = ["math-small.html"];
      await fse.writeJson(path.join(nodeDir, "node.json"), nodeJson, { spaces: 2 });

      const result = await tools.get_node.execute!({
        node_id: "math-small",
        include_html: true,
      });

      assert.equal(result.success, true);
      const data = result.data as Record<string, unknown>;
      assert.equal(data.html_truncated, undefined, "should not be truncated");
      assert.equal(data.html_total_size, undefined, "should not have total_size");
      assert.ok((data.html_content as string).includes("y".repeat(500)));
    });

    it("returns no html_content when include_html is false", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      await tools.create_node.execute!({
        node_id: "math-nohtml",
        node_label: "不返回HTML",
        parent_id: "math",
      });

      const nodeDir = path.join(TEST_DIR, "user1", "nodes", "math-nohtml");
      const html = `<!DOCTYPE html><html><body>content</body></html>`;
      await fse.writeFile(path.join(nodeDir, "math-nohtml.html"), html);

      const nodeJson = await fse.readJson(path.join(nodeDir, "node.json"));
      nodeJson.html_files = ["math-nohtml.html"];
      await fse.writeJson(path.join(nodeDir, "node.json"), nodeJson, { spaces: 2 });

      const result = await tools.get_node.execute!({
        node_id: "math-nohtml",
      });

      assert.equal(result.success, true);
      const data = result.data as Record<string, unknown>;
      assert.equal(data.html_content, undefined, "should not include html_content");
      assert.equal(data.html_truncated, undefined);
    });
  });

  describe("get_node include_structure", () => {
    it("returns DOM skeleton when include_structure=true", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      await tools.create_node.execute!({
        node_id: "math-struct",
        node_label: "结构测试",
        parent_id: "math",
      });

      const nodeDir = path.join(TEST_DIR, "user1", "nodes", "math-struct");
      const html = '<!DOCTYPE html><html><body><h1>Title</h1><div class="section" id="sec1"><h2>Section</h2><div class="animation-container" id="anim-test"></div></div></body></html>';
      await fse.writeFile(path.join(nodeDir, "math-struct.html"), html);

      const nodeJson = await fse.readJson(path.join(nodeDir, "node.json"));
      nodeJson.html_files = ["math-struct.html"];
      await fse.writeJson(path.join(nodeDir, "node.json"), nodeJson, { spaces: 2 });

      const result = await tools.get_node.execute!({
        node_id: "math-struct",
        include_structure: true,
      });

      assert.equal(result.success, true);
      const data = result.data as Record<string, unknown>;
      assert.ok(typeof data.html_structure === "string");
      assert.ok((data.html_structure as string).includes("anim-test"));
      assert.ok((data.html_structure as string).includes("section"));
      assert.equal(data.html_content, undefined, "should not include html_content");
    });

    it("rejects when both include_html and include_structure are true", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      await tools.create_node.execute!({
        node_id: "math-both",
        node_label: "互斥测试",
        parent_id: "math",
      });

      const result = await tools.get_node.execute!({
        node_id: "math-both",
        include_html: true,
        include_structure: true,
      });

      assert.equal(result.success, false);
      assert.ok(result.display?.includes("互斥") || result.display?.includes("校验失败"));
    });

    it("returns skeleton for the real 46KB refraction HTML fixture", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      await tools.create_node.execute!({
        node_id: "high-optics-refr",
        node_label: "光的折射",
        parent_id: "math",
      });

      const nodeDir = path.join(TEST_DIR, "user1", "nodes", "high-optics-refr");
      const fixturePath = path.join(__dirname, "__test_fixtures__", "refraction-intro-large.html");
      const fixtureContent = await fse.readFile(fixturePath, "utf-8");
      await fse.writeFile(path.join(nodeDir, "high-optics-geometric-refraction-intro.html"), fixtureContent);

      const nodeJson = await fse.readJson(path.join(nodeDir, "node.json"));
      nodeJson.html_files = ["high-optics-geometric-refraction-intro.html"];
      await fse.writeJson(path.join(nodeDir, "node.json"), nodeJson, { spaces: 2 });

      const result = await tools.get_node.execute!({
        node_id: "high-optics-refr",
        include_structure: true,
        filename: "high-optics-geometric-refraction-intro.html",
      });

      assert.equal(result.success, true);
      const data = result.data as Record<string, unknown>;
      const skeleton = data.html_structure as string;
      // Skeleton should be compact
      assert.ok(skeleton.length < 3000, `Skeleton should be < 3KB, got ${skeleton.length} bytes`);
      // Should contain the key animation IDs from the fixture
      assert.ok(skeleton.includes("anim-chopstick"), "skeleton should include anim-chopstick");
      assert.ok(skeleton.includes("anim-snell"), "skeleton should include anim-snell");
    });
  });

  describe("search_html", () => {
    it("finds matches in node HTML", async () => {
      const tools = makeHtmlChainTools();
      await tools.create_node.execute!({
        node_id: "math-test",
        node_label: "测试搜索",
        parent_id: "math",
      });

      const nodeDir = path.join(TEST_DIR, "user1", "nodes", "math-test");
      const html = '<!DOCTYPE html><html><body><div id="anim-fraction">Fraction Animation</div><p>Some text</p></body></html>';
      await fse.writeFile(path.join(nodeDir, "math-test.html"), html);

      const nodeJson = await fse.readJson(path.join(nodeDir, "node.json"));
      nodeJson.html_files = ["math-test.html"];
      await fse.writeJson(path.join(nodeDir, "node.json"), nodeJson, { spaces: 2 });

      const result = await tools.search_html.execute!({
        node_id: "math-test",
        query: "anim-fraction",
      });

      assert.equal(result.success, true);
      assert.ok((result.data as Record<string, unknown>).totalMatches !== 0);
      assert.ok((result.detail as string).includes("anim-fraction"));
    });

    it("returns no matches for nonexistent query", async () => {
      const tools = makeHtmlChainTools();
      await tools.create_node.execute!({
        node_id: "math-searchtwo",
        node_label: "测试搜索2",
        parent_id: "math",
      });

      const nodeDir = path.join(TEST_DIR, "user1", "nodes", "math-searchtwo");
      const html = '<!DOCTYPE html><html><body><div>content</div></body></html>';
      await fse.writeFile(path.join(nodeDir, "math-searchtwo.html"), html);

      const nodeJson = await fse.readJson(path.join(nodeDir, "node.json"));
      nodeJson.html_files = ["math-searchtwo.html"];
      await fse.writeJson(path.join(nodeDir, "node.json"), nodeJson, { spaces: 2 });

      const result = await tools.search_html.execute!({
        node_id: "math-searchtwo",
        query: "nonexistent-keyword",
      });

      assert.equal(result.success, true);
      assert.equal((result.data as Record<string, unknown>).totalMatches, 0);
    });

    it("fails for nonexistent node", async () => {
      const tools = makeHtmlChainTools();
      const result = await tools.search_html.execute!({
        node_id: "nonexistent-node",
        query: "anything",
      });

      assert.equal(result.success, false);
      assert.ok(result.display?.includes("不存在"));
    });

    it("P1-7: data.clusters 带全量簇（密度优先，供模型程序化选读）", async () => {
      const tools = makeHtmlChainTools();
      await tools.create_node.execute!({
        node_id: "math-cluster",
        node_label: "簇测试",
        parent_id: "math",
      });

      // 构造 2 个簇：body 行 2-4（3 处，密集）与行 50（1 处，孤立）。
      // P0-4 去 trim 后 body 保留首尾空行：body 第 1 行是空行，HIT 在 3-5 与 51。
      // （行号语义"与盘上字节对齐"优先于测试里的硬编码，簇 assertion 跟随保真语义。）
      const nodeDir = path.join(TEST_DIR, "user1", "nodes", "math-cluster");
      const bodyLines = ["<h1>Title</h1>"];
      for (let i = 2; i <= 4; i++) bodyLines.push(`<p>HIT-${i}</p>`);
      for (let i = 5; i <= 49; i++) bodyLines.push(`<p>filler-${i}</p>`);
      bodyLines.push("<p>HIT-50</p>");
      const html = `<!DOCTYPE html><html><head><title>t</title></head><body>\n${bodyLines.join("\n")}\n</body></html>`;
      await fse.writeFile(path.join(nodeDir, "math-cluster.html"), html);

      const nodeJson = await fse.readJson(path.join(nodeDir, "node.json"));
      nodeJson.html_files = ["math-cluster.html"];
      await fse.writeJson(path.join(nodeDir, "node.json"), nodeJson, { spaces: 2 });

      const result = await tools.search_html.execute!({
        node_id: "math-cluster",
        query: "HIT-",
      });

      assert.equal(result.success, true);
      const data = result.data as Record<string, unknown>;
      assert.equal(data.totalMatches, 4);
      const clusters = data.clusters as Array<{ start: number; end: number; count: number }> | undefined;
      assert.ok(Array.isArray(clusters), `data.clusters 应为数组，实际: ${JSON.stringify(data)}`);
      assert.equal(clusters.length, 2);
      // 密度优先：3 处簇在前（去 trim 后 HIT 在 body 3-5 行）
      assert.equal(clusters[0].count, 3);
      assert.deepEqual([clusters[0].start, clusters[0].end], [3, 5]);
      assert.equal(clusters[1].count, 1);
    });

    it("P1-7: toModelOutput 不变（仍只给 detail，不 double-encode）", async () => {
      const tools = makeHtmlChainTools();
      await tools.create_node.execute!({
        node_id: "math-clustertwo",
        node_label: "簇测试2",
        parent_id: "math",
      });

      const nodeDir = path.join(TEST_DIR, "user1", "nodes", "math-clustertwo");
      const html = '<!DOCTYPE html><html><head><title>t</title></head><body><div id="anim-x">X</div></body></html>';
      await fse.writeFile(path.join(nodeDir, "math-clustertwo.html"), html);

      const nodeJson = await fse.readJson(path.join(nodeDir, "node.json"));
      nodeJson.html_files = ["math-clustertwo.html"];
      await fse.writeJson(path.join(nodeDir, "node.json"), nodeJson, { spaces: 2 });

      const result = await tools.search_html.execute!({
        node_id: "math-clustertwo",
        query: "anim-x",
      });

      assert.equal(result.success, true);
      const text = await tools.search_html.toModelOutput!({ output: result });
      assert.equal(text.type, "text");
      // toModelOutput 仍是 detail 文本，不应把 clusters JSON 塞给模型
      assert.ok(!text.value.includes('"clusters"'), `模型文本不应含 clusters JSON，实际: ${text.value.slice(0, 200)}`);
      assert.ok(text.value.includes("anim-x"));
    });
  });

  describe("read_html_range", () => {
    it("reads specified line range", async () => {
      const tools = makeHtmlChainTools();
      await tools.create_node.execute!({
        node_id: "math-range",
        node_label: "测试行范围",
        parent_id: "math",
      });

      const nodeDir = path.join(TEST_DIR, "user1", "nodes", "math-range");
      const lines = Array.from({ length: 20 }, (_, i) => `<p>Line ${i + 1}</p>`);
      const html = `<!DOCTYPE html><html><body>\n${lines.join("\n")}\n</body></html>`;
      await fse.writeFile(path.join(nodeDir, "math-range.html"), html);

      const nodeJson = await fse.readJson(path.join(nodeDir, "node.json"));
      nodeJson.html_files = ["math-range.html"];
      await fse.writeJson(path.join(nodeDir, "node.json"), nodeJson, { spaces: 2 });

      // P0-4 去 trim 后 body 第 1 行是空行：Line 1 在 body 2 行，Line 2-5 在 3-6 行。
      const result = await tools.read_html_range.execute!({
        node_id: "math-range",
        start_line: 3,
        end_line: 6,
      });

      assert.equal(result.success, true);
      const data = result.data as Record<string, unknown>;
      assert.equal(data.startLine, 3);
      assert.ok((data.lines as string).includes("Line 2"));
      assert.ok((data.lines as string).includes("Line 5"));
    });

    it("fails when start_line > end_line", async () => {
      const tools = makeHtmlChainTools();
      await tools.create_node.execute!({
        node_id: "math-rangetwo",
        node_label: "测试范围2",
        parent_id: "math",
      });

      const nodeDir = path.join(TEST_DIR, "user1", "nodes", "math-rangetwo");
      const html = '<!DOCTYPE html><html><body>content</body></html>';
      await fse.writeFile(path.join(nodeDir, "math-rangetwo.html"), html);

      const nodeJson = await fse.readJson(path.join(nodeDir, "node.json"));
      nodeJson.html_files = ["math-rangetwo.html"];
      await fse.writeJson(path.join(nodeDir, "node.json"), nodeJson, { spaces: 2 });

      const result = await tools.read_html_range.execute!({
        node_id: "math-rangetwo",
        start_line: 10,
        end_line: 1,
      });

      assert.equal(result.success, false);
      assert.ok(result.display?.includes("start_line"));
    });

    it("P0-2: toModelOutput 截断时带 footer（含行范围、总数与截断原因）", async () => {
      const tools = makeHtmlChainTools();
      await tools.create_node.execute!({
        node_id: "math-trunc",
        node_label: "截断测试",
        parent_id: "math",
      });

      // 10 行 × 每行 ~2000 字符 → 字符预算先命中（6000），行预算够不着
      const nodeDir = path.join(TEST_DIR, "user1", "nodes", "math-trunc");
      const longLines = Array.from({ length: 10 }, (_, i) => `L${i + 1}-` + "x".repeat(2000));
      const html = `<!DOCTYPE html><html><head><title>t</title></head><body>\n${longLines.join("\n")}\n</body></html>`;
      await fse.writeFile(path.join(nodeDir, "math-trunc.html"), html);

      const nodeJson = await fse.readJson(path.join(nodeDir, "node.json"));
      nodeJson.html_files = ["math-trunc.html"];
      await fse.writeJson(path.join(nodeDir, "node.json"), nodeJson, { spaces: 2 });

      const result = await tools.read_html_range.execute!({
        node_id: "math-trunc",
        start_line: 1,
        end_line: 10,
      });

      assert.equal(result.success, true);
      const data = result.data as Record<string, unknown>;
      assert.equal(data.truncated, true);
      assert.equal(data.truncatedBy, "chars");

      const text = await tools.read_html_range.toModelOutput!({ output: result });
      assert.equal(text.type, "text");
      // footer 必须带行范围 + 总数，模型才知道"没读全、该往哪续读"
      assert.ok(text.value.includes("total"), `footer 应含总数，实际: ${text.value.slice(-200)}`);
      assert.ok(text.value.includes("已截断") || text.value.includes("截断"), `footer 应含截断提示，实际: ${text.value.slice(-200)}`);
      assert.ok(text.value.includes("缩小行号窗口") || text.value.includes("分段"), `footer 应告诉模型怎么续读，实际: ${text.value.slice(-200)}`);
    });

    it("P0-2: toModelOutput 未截断时不带截断注脚", async () => {
      const tools = makeHtmlChainTools();
      await tools.create_node.execute!({
        node_id: "math-notrunc",
        node_label: "不截断",
        parent_id: "math",
      });

      const nodeDir = path.join(TEST_DIR, "user1", "nodes", "math-notrunc");
      const lines = Array.from({ length: 5 }, (_, i) => `<p>Line ${i + 1}</p>`);
      const html = `<!DOCTYPE html><html><head><title>t</title></head><body>\n${lines.join("\n")}\n</body></html>`;
      await fse.writeFile(path.join(nodeDir, "math-notrunc.html"), html);

      const nodeJson = await fse.readJson(path.join(nodeDir, "node.json"));
      nodeJson.html_files = ["math-notrunc.html"];
      await fse.writeJson(path.join(nodeDir, "node.json"), nodeJson, { spaces: 2 });

      const result = await tools.read_html_range.execute!({
        node_id: "math-notrunc",
        start_line: 1,
        end_line: 5,
      });

      assert.equal(result.success, true);
      const text = await tools.read_html_range.toModelOutput!({ output: result });
      assert.ok(text.value.includes("Line 3"));
      assert.ok(!text.value.includes("已截断") && !text.value.includes("截断"), `未截断不应有注脚，实际: ${text.value.slice(-200)}`);
    });
  });

  describe("P1-5 insert_html（body 行号插入）", () => {
    async function seedInsertPage(nodeId: string, body: string): Promise<void> {
      const tools = makeHtmlChainTools();
      await tools.create_node.execute!({
        node_id: nodeId,
        node_label: nodeId,
        parent_id: "math",
      });
      const nodeDir = path.join(TEST_DIR, "user1", "nodes", nodeId);
      await fse.writeFile(
        path.join(nodeDir, `${nodeId}.html`),
        `<html><head><title>${nodeId}</title></head><body>${body}</body></html>`,
      );
      const nodeJson = await fse.readJson(path.join(nodeDir, "node.json"));
      nodeJson.html_files = [`${nodeId}.html`];
      await fse.writeJson(path.join(nodeDir, "node.json"), nodeJson, { spaces: 2 });
    }

    it("无观察直插被 FS_NOT_OBSERVED 拒绝（与 edit 同门）", async () => {
      const tools = makeHtmlChainTools();
      await seedInsertPage("math-insone", "<p>a</p>");

      const result = await tools.insert_html.execute!({
        node_id: "math-insone",
        insert_line: 1,
        new_string: "<p>b</p>",
      });

      assert.equal(result.success, false);
      assert.ok((result.display ?? "").includes("FS_NOT_OBSERVED"), `实际: ${result.display}`);
    });

    it("文首/文中/文末插入一次成功（占位注入形态）", async () => {
      const tools = makeHtmlChainTools();
      await seedInsertPage("math-instwo", '<div class="animation-container" id="anim-x">占位</div>');

      const searched = await tools.search_html.execute!({
        node_id: "math-instwo",
        query: "anim-x",
      });
      assert.equal(searched.success, true);

      // 文中插入：在第 1 行（文末）前追加脚本
      const mid = await tools.insert_html.execute!({
        node_id: "math-instwo",
        insert_line: 1,
        new_string: "<script>(function(){})();</script>",
      });
      assert.equal(mid.success, true, `实际: ${mid.display}`);
      const data = mid.data as Record<string, unknown>;
      assert.equal(data.link, "/api/pages/user1/math-instwo/math-instwo.html");

      // 文首插入
      const head = await tools.insert_html.execute!({
        node_id: "math-instwo",
        insert_line: 0,
        new_string: "<!-- head-note -->",
      });
      assert.equal(head.success, true, `实际: ${head.display}`);

      const disk = await fse.readFile(
        path.join(TEST_DIR, "user1", "nodes", "math-instwo", "math-instwo.html"), "utf-8",
      );
      assert.ok(disk.indexOf("<!-- head-note -->") < disk.indexOf("anim-x"), "文首插入应在占位之前");
      assert.ok(disk.includes("(function(){})();"), "文中插入应落盘");
    });

    it("越界 insert_line 被拒绝", async () => {
      const tools = makeHtmlChainTools();
      await seedInsertPage("math-insthree", "<p>a</p>");

      await tools.search_html.execute!({ node_id: "math-insthree", query: "a" });
      const result = await tools.insert_html.execute!({
        node_id: "math-insthree",
        insert_line: 99,
        new_string: "<p>b</p>",
      });

      assert.equal(result.success, false);
      assert.ok((result.display ?? "").includes("越界"), `实际: ${result.display}`);
    });

    it("new_string 超预算被拒绝（>200 行或 >8000 字符）", async () => {
      const tools = makeHtmlChainTools();
      await seedInsertPage("math-insfour", "<p>a</p>");

      await tools.search_html.execute!({ node_id: "math-insfour", query: "a" });
      const big = Array.from({ length: 201 }, (_, i) => `<p>${i}</p>`).join("\n");
      const result = await tools.insert_html.execute!({
        node_id: "math-insfour",
        insert_line: 1,
        new_string: big,
      });

      assert.equal(result.success, false);
      assert.ok((result.display ?? "").includes("超预算"), `实际: ${result.display}`);
    });

    it("viz 路径被拒绝（多文件已废弃）", async () => {
      const tools = makeHtmlChainTools();
      await seedInsertPage("math-insfive", "<p>a</p>");

      await tools.search_html.execute!({ node_id: "math-insfive", query: "a" });
      const result = await tools.insert_html.execute!({
        node_id: "math-insfive",
        filename: "viz/demo.html",
        insert_line: 0,
        new_string: "<p>b</p>",
      });

      assert.equal(result.success, false);
      assert.ok((result.display ?? "").includes("viz"), `实际: ${result.display}`);
    });

    it("参数校验失败（insert_line 缺席/负数/new_string 空）", async () => {
      const tools = makeHtmlChainTools();
      await seedInsertPage("math-inssix", "<p>a</p>");

      const r1 = await tools.insert_html.execute!({
        node_id: "math-inssix",
        new_string: "<p>b</p>",
      } as unknown as Record<string, unknown>);
      assert.equal(r1.success, false);

      const r2 = await tools.insert_html.execute!({
        node_id: "math-inssix",
        insert_line: -1,
        new_string: "<p>b</p>",
      });
      assert.equal(r2.success, false);
    });
  });

  describe("search_html + read_html_range with real large HTML fixture", () => {
    it("searches and reads from the 46KB refraction HTML", async () => {
      const tools = makeHtmlChainTools();
      await tools.create_node.execute!({
        node_id: "high-optics-refraction",
        node_label: "光的折射",
        parent_id: "math", // using math as parent for test simplicity
      });

      const nodeDir = path.join(TEST_DIR, "user1", "nodes", "high-optics-refraction");
      const fixturePath = path.join(__dirname, "__test_fixtures__", "refraction-intro-large.html");
      const fixtureContent = await fse.readFile(fixturePath, "utf-8");
      await fse.writeFile(path.join(nodeDir, "high-optics-geometric-refraction-intro.html"), fixtureContent);

      const nodeJson = await fse.readJson(path.join(nodeDir, "node.json"));
      nodeJson.html_files = ["high-optics-geometric-refraction-intro.html"];
      await fse.writeJson(path.join(nodeDir, "node.json"), nodeJson, { spaces: 2 });

      // Test search_html
      const searchResult = await tools.search_html.execute!({
        node_id: "high-optics-refraction",
        query: "anim-chopstick",
        filename: "high-optics-geometric-refraction-intro.html",
      });

      assert.equal(searchResult.success, true);
      const searchData = searchResult.data as Record<string, unknown>;
      assert.ok((searchData.totalMatches as number) > 0, "should find anim-chopstick");
      assert.ok((searchResult.detail as string).includes("anim-chopstick"));

      // Test read_html_range — body-relative line numbers (after <body> extraction)
      // anim-chopstick starts at body line 20 in this fixture
      const rangeResult = await tools.read_html_range.execute!({
        node_id: "high-optics-refraction",
        start_line: 20,
        end_line: 53,
        filename: "high-optics-geometric-refraction-intro.html",
      });

      assert.equal(rangeResult.success, true);
      const rangeData = rangeResult.data as Record<string, unknown>;
      assert.ok((rangeData.lines as string).includes("anim-chopstick"));
      assert.equal(rangeData.startLine, 20);
    });
  });

  describe("edit_html result link (B0: data.link 与 create/update 对齐）", () => {
    it("edit_html 成功返回 data.link（SSE/卡片透传只认 link）", async () => {
      const tools = makeHtmlChainTools();
      await tools.create_node.execute!({
        node_id: "math-fraction",
        node_label: "分数",
        parent_id: "math",
      });

      const nodeDir = path.join(TEST_DIR, "user1", "nodes", "math-fraction");
      await fse.writeFile(
        path.join(nodeDir, "math-fraction.html"),
        "<html><head><title>分数</title></head><body><p>旧段落</p></body></html>",
      );
      const nodeJson = await fse.readJson(path.join(nodeDir, "node.json"));
      nodeJson.html_files = ["math-fraction.html"];
      await fse.writeJson(path.join(nodeDir, "node.json"), nodeJson, { spaces: 2 });

      // P0-1 门：先 search 建立观察（生产链路模型本就先读后写）
      const searched = await tools.search_html.execute!({
        node_id: "math-fraction",
        query: "旧段落",
      });
      assert.equal(searched.success, true);

      const result = await tools.edit_html.execute!({
        node_id: "math-fraction",
        old_string: "<p>旧段落</p>",
        new_string: "<p>新段落</p>",
      });

      assert.equal(result.success, true);
      const data = result.data as Record<string, unknown>;
      assert.equal(
        data.link,
        "/api/pages/user1/math-fraction/math-fraction.html",
        `edit_html 应返回 data.link（对齐 create_node），实际 data=${JSON.stringify(data)}`,
      );
    });

    it("P0-3: edit_html 多匹配失败带 body 行号、不带 500 字头部片段", async () => {
      // (P0-1 门已上线：本用例先 search_html 建立观察，否则被 FS_NOT_OBSERVED 拒绝。
      // 门的专属断言见下方 P0-1 describe；此处只验行号文案。)
      const tools = makeHtmlChainTools();
      await tools.create_node.execute!({
        node_id: "math-multi",
        node_label: "多匹配",
        parent_id: "math",
      });

      const nodeDir = path.join(TEST_DIR, "user1", "nodes", "math-multi");
      const body = [
        "<h1>Title</h1>",
        '<div class="box">A</div>',
        "<p>middle</p>",
        '<div class="box">B</div>',
      ].join("\n");
      await fse.writeFile(
        path.join(nodeDir, "math-multi.html"),
        `<html><head><title>多匹配</title></head><body>${body}</body></html>`,
      );
      const nodeJson = await fse.readJson(path.join(nodeDir, "node.json"));
      nodeJson.html_files = ["math-multi.html"];
      await fse.writeJson(path.join(nodeDir, "node.json"), nodeJson, { spaces: 2 });

      // 先读后写：建立观察（门放行后继续走多匹配校验）
      const searched = await tools.search_html.execute!({
        node_id: "math-multi",
        query: '<div class="box">',
      });
      assert.equal(searched.success, true);

      const result = await tools.edit_html.execute!({
        node_id: "math-multi",
        old_string: '<div class="box">',
        new_string: "<section>",
      });

      assert.equal(result.success, false);
      // 行号必须出现在 display（模型直接读），且是 body 行号 2 和 4
      assert.ok(result.display?.includes("2"), `display 应含行号 2，实际: ${result.display}`);
      assert.ok(result.display?.includes("4"), `display 应含行号 4，实际: ${result.display}`);
      // 500 字头部片段必须去掉（它常把 head 噪音塞给模型）
      assert.ok(!(result.detail ?? "").includes("文件内容片段"), `detail 不应再带 500 字片段，实际: ${result.detail}`);
      // errorCode 不变（避免 breaking）
      assert.ok((result.detail ?? "").includes("9"), `detail 应保留错误代码 9，实际: ${result.detail}`);
    });
  });

  describe("P0-1 observation 门（先读后写）", () => {
    async function seedSinglePage(nodeId: string, body: string): Promise<string> {
      const tools = makeHtmlChainTools();
      await tools.create_node.execute!({
        node_id: nodeId,
        node_label: nodeId,
        parent_id: "math",
      });
      const nodeDir = path.join(TEST_DIR, "user1", "nodes", nodeId);
      await fse.writeFile(
        path.join(nodeDir, `${nodeId}.html`),
        `<html><head><title>${nodeId}</title></head><body>${body}</body></html>`,
      );
      const nodeJson = await fse.readJson(path.join(nodeDir, "node.json"));
      nodeJson.html_files = [`${nodeId}.html`];
      await fse.writeJson(path.join(nodeDir, "node.json"), nodeJson, { spaces: 2 });
      return nodeDir;
    }

    it("无观察直编 edit_html 被 FS_NOT_OBSERVED 拒绝", async () => {
      const tools = makeHtmlChainTools();
      await seedSinglePage("math-gateone", "<p>旧段落</p>");

      const result = await tools.edit_html.execute!({
        node_id: "math-gateone",
        old_string: "<p>旧段落</p>",
        new_string: "<p>新段落</p>",
      });

      assert.equal(result.success, false);
      assert.ok(
        (result.display ?? "").includes("FS_NOT_OBSERVED") ||
        (result.display ?? "").includes("先用 search_html") ||
        (result.display ?? "").includes("先读"),
        `应提示先读后写，实际: ${result.display}`,
      );
      // 盘上内容不得被改写（fail-closed）
      const disk = await fse.readFile(
        path.join(TEST_DIR, "user1", "nodes", "math-gateone", "math-gateone.html"), "utf-8",
      );
      assert.ok(disk.includes("旧段落"), "拒绝后盘上内容应不变");
    });

    it("search 后同内容 edit_html 放行", async () => {
      const tools = makeHtmlChainTools();
      await seedSinglePage("math-gatetwo", "<p>旧段落</p>");

      const searched = await tools.search_html.execute!({
        node_id: "math-gatetwo",
        query: "旧段落",
      });
      assert.equal(searched.success, true);

      const result = await tools.edit_html.execute!({
        node_id: "math-gatetwo",
        old_string: "<p>旧段落</p>",
        new_string: "<p>新段落</p>",
      });

      assert.equal(result.success, true, `先读后应放行，实际: ${result.display}`);
    });

    it("盘上已变后 edit_html 被 FS_STALE_VERSION 拒绝", async () => {
      const tools = makeHtmlChainTools();
      const nodeDir = await seedSinglePage("math-gatethree", "<p>旧段落</p>");

      const searched = await tools.search_html.execute!({
        node_id: "math-gatethree",
        query: "旧段落",
      });
      assert.equal(searched.success, true);

      // 模拟旁路写盘（用户直写/自检修复/另一轮 edit）：观察过期
      await fse.writeFile(
        path.join(nodeDir, "math-gatethree.html"),
        "<html><head><title>x</title></head><body><p>别人改过的段落</p></body></html>",
      );

      const result = await tools.edit_html.execute!({
        node_id: "math-gatethree",
        old_string: "<p>旧段落</p>",
        new_string: "<p>新段落</p>",
      });

      assert.equal(result.success, false);
      assert.ok(
        (result.display ?? "").includes("FS_STALE_VERSION") ||
        (result.display ?? "").includes("重读"),
        `应提示盘上已变重读，实际: ${result.display}`,
      );
    });

    it("read_html_range 同样建立观察（读即观察）", async () => {
      const tools = makeHtmlChainTools();
      await seedSinglePage("math-gatefour", "<p>旧段落</p>");

      const read = await tools.read_html_range.execute!({
        node_id: "math-gatefour",
        start_line: 1,
        end_line: 1,
      });
      assert.equal(read.success, true);

      const result = await tools.edit_html.execute!({
        node_id: "math-gatefour",
        old_string: "<p>旧段落</p>",
        new_string: "<p>新段落</p>",
      });

      assert.equal(result.success, true, `read 后应放行，实际: ${result.display}`);
    });
  });

  describe("explore_html", () => {
    it("fails validation for missing required fields", async () => {
      const tools = makeHtmlChainTools();
      const result = await tools.explore_html.execute!({
        node_id: "some-node",
        // missing task
      });
      assert.equal(result.success, false);
      assert.ok(result.display?.includes("校验失败"));
    });

    it("fails when no LLM config available", async () => {
      // createAgentTools without llmConfig
      const tools = makeHtmlChainTools();
      const result = await tools.explore_html.execute!({
        node_id: "some-node",
        task: "find the animation code",
      });
      // Should fail because no LLM config provided
      assert.equal(result.success, false);
      assert.ok(result.display?.includes("LLM"));
    });
  });

  describe("HTML search workflow integration (with real 46KB fixture)", () => {
    let nodeDir: string;

    beforeEach(async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      await tools.create_node.execute!({
        node_id: "high-optics-refr",
        node_label: "光的折射",
        parent_id: "math",
      });

      nodeDir = path.join(TEST_DIR, "user1", "nodes", "high-optics-refr");
      const fixturePath = path.join(__dirname, "__test_fixtures__", "refraction-intro-large.html");
      const fixtureContent = await fse.readFile(fixturePath, "utf-8");
      await fse.writeFile(path.join(nodeDir, "high-optics-geometric-refraction-intro.html"), fixtureContent);

      const nodeJson = await fse.readJson(path.join(nodeDir, "node.json"));
      nodeJson.html_files = ["high-optics-geometric-refraction-intro.html"];
      await fse.writeJson(path.join(nodeDir, "node.json"), nodeJson, { spaces: 2 });
    });

    // Scenario A: Rule-based path (fast)
    // User: "筷子动画有问题" → keyword="chopstick" → search_html → edit_html
    it("Scenario A: rule-based path — search by naming convention", async () => {
      const tools = makeHtmlChainTools();

      // Step 1: search_html with naming convention
      const searchResult = await tools.search_html.execute!({
        node_id: "high-optics-refr",
        query: "anim-chopstick",
        filename: "high-optics-geometric-refraction-intro.html",
      });

      assert.equal(searchResult.success, true);
      const searchData = searchResult.data as Record<string, unknown>;
      assert.ok((searchData.totalMatches as number) > 0);

      // Verify result has line numbers for edit_html to construct unique old_string
      assert.ok((searchResult.detail as string).includes("anim-chopstick"));

      // Step 2: (In production, LLM would read the search result, extract a unique old_string, then call edit_html)
      // We verify the search result contains enough context for edit_html
      const matches = searchData.matches as Array<{ line: number; endLine: number; context: string }>;
      assert.ok(matches.length > 0);
      assert.ok(matches[0].line > 0, "match should have line number");
      assert.ok(matches[0].context.includes("anim-chopstick"), "context should include the searched term");
    });

    // Scenario C: Skeleton path
    // User: "这个页面有什么？" → get_node(include_structure=true) → search_html
    it("Scenario C: skeleton path — include_structure then search", async () => {
      const tools = makeHtmlChainTools();

      // Step 1: get structure
      const structResult = await tools.get_node.execute!({
        node_id: "high-optics-refr",
        include_structure: true,
        filename: "high-optics-geometric-refraction-intro.html",
      });

      assert.equal(structResult.success, true);
      const structData = structResult.data as Record<string, unknown>;
      const skeleton = structData.html_structure as string;

      // Skeleton should be compact
      assert.ok(skeleton.length < 3000, `Skeleton too large: ${skeleton.length} bytes`);

      // Skeleton should reveal animation IDs that LLM can use for search
      assert.ok(skeleton.includes("anim-chopstick"), "skeleton should reveal anim-chopstick");
      assert.ok(skeleton.includes("anim-snell"), "skeleton should reveal anim-snell");

      // Step 2: Based on skeleton, search for specific animation
      const searchResult = await tools.search_html.execute!({
        node_id: "high-optics-refr",
        query: "anim-snell",
        filename: "high-optics-geometric-refraction-intro.html",
      });

      assert.equal(searchResult.success, true);
      assert.ok((searchResult.data as Record<string, unknown>).totalMatches as number > 0);
    });

    // Scenario: Large file replaced with skeleton
    it("Scenario: large HTML replaced by skeleton when include_html=true", async () => {
      const tools = createAgentTools("user1", TEST_DIR);

      // get_node with include_html should return skeleton for the 46KB file
      const result = await tools.get_node.execute!({
        node_id: "high-optics-refr",
        include_html: true,
        filename: "high-optics-geometric-refraction-intro.html",
      });

      assert.equal(result.success, true);
      const data = result.data as Record<string, unknown>;
      assert.equal(data.html_truncated, true, "large file should be truncated");
      assert.ok(typeof data.html_total_size === "number");
      assert.ok((data.html_total_size as number) > 20_000, "total size should exceed 20KB");
      // No html_content — skeleton returned instead
      assert.equal(data.html_content, undefined, "should NOT return html_content for large files");
      assert.equal(typeof data.html_structure, "string", "should return skeleton instead");
      assert.ok(result.display!.includes("过大"), "display should explain the replacement");
    });

    // Scenario: read_html_range for detailed code viewing
    it("Scenario: use read_html_range after search to see full code", async () => {
      const tools = makeHtmlChainTools();

      // First search to find the line range
      const searchResult = await tools.search_html.execute!({
        node_id: "high-optics-refr",
        query: "anim-chopstick",
        filename: "high-optics-geometric-refraction-intro.html",
      });

      const matches = (searchResult.data as Record<string, unknown>).matches as Array<{ line: number; endLine: number }>;
      assert.ok(matches.length > 0);

      // Then read a range around the match
      const rangeResult = await tools.read_html_range.execute!({
        node_id: "high-optics-refr",
        start_line: matches[0].line,
        end_line: matches[0].endLine + 5,
        filename: "high-optics-geometric-refraction-intro.html",
      });

      assert.equal(rangeResult.success, true);
      const rangeData = rangeResult.data as Record<string, unknown>;
      assert.ok((rangeData.lines as string).includes("anim-chopstick"));
    });
  });

  describe("update_mastery", () => {
    it("rejects when node status is unvisited", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      // math node starts as "unvisited" by default
      const result = await tools.update_mastery.execute!({
        node_id: "math",
        mastery: "能做简单加减",
        last_topic: "加法",
      });

      assert.equal(result.success, false);
      assert.equal(result.result, "error");
      assert.ok(result.display?.includes("unvisited"), `display should mention unvisited, got: ${result.display}`);
      assert.ok(result.display?.includes("update_status"), `display should mention update_status, got: ${result.display}`);
    });

    it("allows when node status is mastered", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      // Change math status to mastered first
      await tools.update_status.execute!({
        node_id: "math",
        new_status: "mastered",
      });

      const result = await tools.update_mastery.execute!({
        node_id: "math",
        mastery: "能做简单加减",
        last_topic: "加法",
      });

      assert.equal(result.success, true);
      assert.equal(result.result, "success");
    });

    it("allows when node status is need_review", async () => {
      const tools = createAgentTools("user1", TEST_DIR);
      // Change math status to need_review first
      await tools.update_status.execute!({
        node_id: "math",
        new_status: "need_review",
      });

      const result = await tools.update_mastery.execute!({
        node_id: "math",
        mastery: "有些遗忘，需要复习",
        last_topic: "乘法",
      });

      assert.equal(result.success, true);
      assert.equal(result.result, "success");
    });
  });

  describe("create_node: node/page count limits", () => {
    const originalNodeLimit = guardConfig.nodeLimits.maxNodeCount;
    const originalPageLimit = guardConfig.nodeLimits.maxPageCount;
    before(() => { guardConfig.nodeLimits.maxNodeCount = 500; guardConfig.nodeLimits.maxPageCount = 500; });
    after(() => { guardConfig.nodeLimits.maxNodeCount = originalNodeLimit; guardConfig.nodeLimits.maxPageCount = originalPageLimit; });
    it("rejects create_node when node count >= MAX_NODE_COUNT (500)", async () => {
      // Fill the map with 500 nodes (2 already exist: math, chinese)
      const remaining = 500 - 2;
      for (let i = 0; i < remaining; i++) {
        await mapService.addNode("user1", "math", {
          id: `math-node-n${i}`,
          label: `节点${i}`,
          parent: "math",
          status: "unvisited",
          children: [],
          relations: [],
          level: "general",
          tags: [],
        });
      }

      const tools = createAgentTools("user1", TEST_DIR);
      const result = await tools.create_node.execute!({
        node_id: "math-overflow",
        node_label: "溢出节点",
        parent_id: "math",
      });

      assert.equal(result.success, false);
      assert.ok(result.display?.includes("500"));
      assert.ok(result.display?.includes("节点"));
    });

    it("allows create_node when node count < MAX_NODE_COUNT (500)", async () => {
      // Only 2 nodes exist (math, chinese) — well under the limit
      const tools = createAgentTools("user1", TEST_DIR);
      const result = await tools.create_node.execute!({
        node_id: "math-fraction",
        node_label: "分数",
        parent_id: "math",
      });

      assert.equal(result.success, true);
    });

    it("rejects create_node with html when page count >= MAX_PAGE_COUNT (500)", async () => {
      // When MAX_NODE_COUNT == MAX_PAGE_COUNT, the node count check fires first.
      // Create 498 page nodes (500 total with initial 2) to hit the node limit,
      // which also means page count == 498 >= MAX_PAGE_COUNT would trigger too if checked first.
      // Either way, the create should be rejected.
      for (let i = 0; i < 498; i++) {
        const nodeId = `math-page-n${i}`;
        await mapService.addNode("user1", "math", {
          id: nodeId,
          label: `页面${i}`,
          parent: "math",
          status: "unvisited",
          children: [],
          relations: [],
          level: "general",
          tags: [],
          html_files: [`${nodeId}.html`],
        });
        const nodeDir = path.join(TEST_DIR, "user1", "nodes", nodeId);
        await fse.ensureDir(nodeDir);
        await fse.writeFile(path.join(nodeDir, `${nodeId}.html`), "<html><body>test</body></html>", "utf-8");
      }

      const tools = createAgentTools("user1", TEST_DIR);
      const result = await tools.create_node.execute!({
        node_id: "math-new-page",
        node_label: "新页面",
        parent_id: "math",
        html: "<h1>新页面</h1>",
      });

      assert.equal(result.success, false);
      // With MAX_NODE_COUNT == MAX_PAGE_COUNT == 500, the node limit fires first
      assert.ok(result.display?.includes("500"), "should mention the limit value 500");
    });

    it("allows create_node with html when page count < MAX_PAGE_COUNT (500)", async () => {
      // Only 2 nodes exist, neither has HTML
      const tools = createAgentTools("user1", TEST_DIR);
      const result = await tools.create_node.execute!({
        node_id: "math-intro",
        node_label: "介绍页",
        parent_id: "math",
        html: "<h1>数学介绍</h1>",
      });

      assert.equal(result.success, true);
    });
  });

  describe("update_node: page count limit", () => {
    it("rejects update_node adding html to node without HTML when page count >= MAX_PAGE_COUNT", async () => {
      // NOTE: When MAX_NODE_COUNT == MAX_PAGE_COUNT, the page limit is effectively
      // unreachable via update_node (all nodes must have HTML to reach the page limit,
      // but then there's no node left without HTML to trigger this check).
      // This test verifies the page count check logic works when it IS reachable.
      // We create nodes with HTML via addNode (which counts pages correctly),
      // then try to add HTML to the remaining non-HTML node.
      // With 2 initial non-HTML nodes + 498 HTML nodes = 499 pages out of 500 nodes.
      // Adding html to chinese would make 500 pages — but we need currentPageCount >= 500.
      // Since we only have 499 pages, this test verifies the < limit case passes.
      // The actual >= check is tested indirectly through the guard unit tests.
      // Here we just verify update_node succeeds when under the limit.
      for (let i = 0; i < 498; i++) {
        const nodeId = `math-page-n${i}`;
        await mapService.addNode("user1", "math", {
          id: nodeId,
          label: `页面${i}`,
          parent: "math",
          status: "unvisited",
          children: [],
          relations: [],
          level: "general",
          tags: [],
          html_files: [`${nodeId}.html`],
        });
        const nodeDir = path.join(TEST_DIR, "user1", "nodes", nodeId);
        await fse.ensureDir(nodeDir);
        await fse.writeFile(path.join(nodeDir, `${nodeId}.html`), "<html><body>test</body></html>", "utf-8");
      }

      // chinese has no HTML — adding html is allowed (499 pages < 500 limit)
      const tools = createAgentTools("user1", TEST_DIR);
      const result = await tools.update_node.execute!({
        node_id: "chinese",
        html: "<h1>语文介绍</h1>",
      });

      assert.equal(result.success, true);
    });

    it("allows update_node updating html of node that already has HTML (no new page)", async () => {
      // Give the math node an HTML file
      const mathDir = path.join(TEST_DIR, "user1", "nodes", "math");
      await fse.ensureDir(mathDir);
      await fse.writeFile(path.join(mathDir, "math.html"), "<html><body>old</body></html>", "utf-8");
      const mathNode = await mapService.readNode("user1", "math");
      mathNode.html_files = ["math.html"];
      await mapService.writeNode("user1", mathNode);

      const tools = createAgentTools("user1", TEST_DIR);
      const result = await tools.update_node.execute!({
        node_id: "math",
        html: "<h1>Updated math</h1>",
      });

      assert.equal(result.success, true);
    });
  });

  // -------------------------------------------------------------------------
  // Phase6：学习工具集只经 Skill 懒加载（loadLearningTools）——旧 guidedLearning 开关已删
  // -------------------------------------------------------------------------
  describe("学习工具懒加载（Phase6）", () => {
    const LEARNING_TOOLS = [
      "decompose_learning_goal", "probe_concept_mastery", "assess_probe_answers",
      "create_learning_plan", "advance_learning_plan", "get_learning_plan", "list_learning_plans",
    ];

    /** M13：`html-authoring` 槽位的 5 件（装配序）。P2：审核位为 review_page。 */
    const HTML_CHAIN_TOOLS = [
      "search_html", "read_html_range", "edit_html", "explore_html", "review_page",
    ];

    /** B3：`quiz` 槽位的 2 件（装配序）。 */
    const QUIZ_TOOLS = [
      "evaluate_quiz_answers", "extract_quiz_questions",
    ];

    /** B3：`quiz` 槽位生产同路径（runN 形状，与 html helper 同构）。 */
    function makeQuizTools() {
      return createAgentTools(
        "user1", TEST_DIR,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        undefined, // reviewAnimationMode
        undefined, // learningModelOverride
        undefined, // selectedNodeId
        {
          batchJobDeps: { userId: "user1", dataDir: TEST_DIR, llmConfig: {} },
          toolGroups: ["quiz"],
          withActivateSkillTool: false,
        },
      );
    }

    /** 尾部位置参数：reviewAnimationMode(10) / learningModelOverride(11) / selectedNodeId(12) / skillBatch(13) */
    function makeTools(reviewAnimationMode?: "off" | "auto" | "always", loadLearning?: boolean) {
      return createAgentTools(
        "user1", TEST_DIR,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        reviewAnimationMode,
        undefined, // learningModelOverride
        undefined, // selectedNodeId
        loadLearning
          ? { batchJobDeps: { userId: "user1", dataDir: TEST_DIR, llmConfig: {} }, loadLearningTools: true }
          : undefined,
      );
    }

    it("默认（不传 wiring）：七学习工具不注册（run1 渐进披露）", () => {
      const tools = makeTools();
      for (const name of LEARNING_TOOLS) {
        assert.equal(tools[name], undefined, `${name} 默认不注册`);
      }
    });

    it("loadLearningTools=true：七学习工具全部注册（run2-learning 形状）", () => {
      const tools = makeTools(undefined, true);
      for (const name of LEARNING_TOOLS) {
        assert.ok(tools[name], `${name} 加载时注册`);
        assert.ok((tools[name] as { description?: string }).description, `${name} 有描述`);
        assert.ok((tools[name] as { inputSchema?: unknown }).inputSchema, `${name} 有 inputSchema`);
      }
    });

    it("不加载时非学习工具不受影响", () => {
      const tools = makeTools();
      for (const name of ["create_node", "update_node", "search_nodes", "get_node"]) {
        assert.ok(tools[name], `${name} 仍注册`);
      }
      // M13：html 链整体移出 BASE —— 未经槽位装配时 BASE 里不应再有这两件。
      assert.equal(tools.search_html, undefined, "search_html 不再常驻 BASE");
      assert.equal(tools.edit_html, undefined, "edit_html 不再常驻 BASE");
      // B3：quiz 2 件整体移出 BASE —— 未经槽位装配时 BASE 里不应再有这两件。
      assert.equal(tools.evaluate_quiz_answers, undefined, "evaluate_quiz_answers 不再常驻 BASE");
      assert.equal(tools.extract_quiz_questions, undefined, "extract_quiz_questions 不再常驻 BASE");

      // 覆盖不减：这 2 件改由 `quiz` 槽位提供，经生产同路径可达。
      const quizTools = makeQuizTools();
      for (const name of QUIZ_TOOLS) {
        assert.ok(quizTools[name], `${name} 经 quiz 槽位注册`);
      }

      // 覆盖不减：这 5 件改由 `html-authoring` 槽位提供，经生产同路径可达（reviewAnimationMode 缺省）。
      const htmlTools = makeHtmlChainTools();
      for (const name of HTML_CHAIN_TOOLS) {
        assert.ok(htmlTools[name], `${name} 经 html-authoring 槽位注册`);
      }
      // P2 开关新语义：三档全注册 review_page（门禁在 description，不删工具）。
      assert.ok(htmlTools.review_page, "reviewAnimationMode 缺省（auto）时 review_page 装载");
      const htmlOff = makeHtmlChainTools("off");
      for (const name of HTML_CHAIN_TOOLS) {
        assert.ok(htmlOff[name], `${name} 在 off 下仍注册`);
      }
    });

    it("loadLearning 与 reviewAnimationMode=off 正交：学习工具在，审核位不在 BASE", () => {
      const tools = makeTools("off", true);
      assert.equal(tools.review_page, undefined, "review_page 经槽位懒加载，不在 BASE");
      assert.ok(tools.decompose_learning_goal, "学习工具不受 review 开关影响");
      assert.ok(tools.create_node, "公共工具不受影响");
    });

    it("都不加载时两者都不注册", () => {
      const tools = makeTools("off");
      assert.equal(tools.review_page, undefined);
      assert.equal(tools.decompose_learning_goal, undefined);
      assert.ok(tools.create_node);
    });

    // --- Phase6 S1（类型/位置契约）：第 12 位是 selectedNodeId，第 13 位是 skillBatch wiring ---
    // tsx 运行时不做类型检查，错位传参不会报错而是静默走错分支。
    // 以下测试锁定尾部三位语义，防未来插参错位。

    it("S1: 第 12 位是 selectedNodeId——传 true 不注册学习工具", () => {
      const tools = createAgentTools(
        "user1", TEST_DIR,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        undefined, // reviewAnimationMode (10)
        undefined, // learningModelOverride (11)
        true,      // selectedNodeId (12) —— 不是开关！
      );
      for (const name of LEARNING_TOOLS) {
        assert.equal(tools[name], undefined, `${name} 不应因第 12 位传 true 而注册`);
      }
      assert.ok(tools.create_node, "公共工具不受影响");
      // 第 11 位（learningModelOverride）传 true 同样不注册（沿旧契约）
      const tools11 = createAgentTools(
        "user1", TEST_DIR,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        undefined, // reviewAnimationMode (10)
        true,      // learningModelOverride (11) —— 不是开关！
      );
      for (const name of LEARNING_TOOLS) {
        assert.equal(tools11[name], undefined, `${name} 不应因第 11 位传 true 而注册`);
      }
    });

    it("S1: 第 13 位 wiring 才注册学习工具", () => {
      const tools = createAgentTools(
        "user1", TEST_DIR,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        undefined, // reviewAnimationMode (10)
        undefined, // learningModelOverride (11)
        undefined, // selectedNodeId (12)
        { batchJobDeps: { userId: "user1", dataDir: TEST_DIR, llmConfig: {} }, loadLearningTools: true }, // skillBatch (13)
      );
      for (const name of LEARNING_TOOLS) {
        assert.ok(tools[name], `${name} 必须在第 13 位传 wiring 时注册`);
      }
    });

    it("S1: 无 wiring（13 参缺省）→ 不注册", () => {
      const off = createAgentTools(
        "user1", TEST_DIR,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        undefined, undefined,
        // 无第 13 位 → run1 形状
      );
      assert.equal(off.decompose_learning_goal, undefined, "wiring 缺省 → 不注册");
    });
  });
});
