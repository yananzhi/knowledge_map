import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { MapService } from "../services/map-service.js";
import { createAgentTools } from "./tools.js";
import { createMockModel } from "./mock-llm.js";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), "data-test-profile-trigger");

// Raw tool triggers in this file do not carry an Agent observation context;
// pin to compat so profile-trigger logic is tested independently.
const previousConcurrencyMode = process.env.KW_CONCURRENCY_MODE;
before(() => {
  process.env.KW_CONCURRENCY_MODE = "compat";
});
after(() => {
  if (previousConcurrencyMode === undefined) delete process.env.KW_CONCURRENCY_MODE;
  else process.env.KW_CONCURRENCY_MODE = previousConcurrencyMode;
});

describe("Profile trigger points", () => {
  let mapService: MapService;
  const userId = "testuser";

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    mapService = new MapService(TEST_DIR);
    await mapService.initUser(userId, [{ id: "math", label: "数学" }]);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  const profilePath = (): string => path.join(TEST_DIR, userId, "profile.json");

  async function waitForProfile(timeoutMs = 2000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await fse.pathExists(profilePath())) return true;
      await new Promise((r) => setTimeout(r, 25));
    }
    return false;
  }

  /** 轮询直到知识树同时包含所有期望节点名（fire-and-forget reconcile 内容就绪判断） */
  async function waitForProfileContent(names: string[], timeoutMs = 3000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await fse.pathExists(profilePath())) {
        const profile = readProfile();
        const allFound = names.every((n) =>
          profile.subjects.some((s) => findByName(s.knowledge_tree, n)),
        );
        if (allFound) return true;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    return false;
  }

  function readProfile(): { subjects: Array<{ name: string; knowledge_tree: unknown[] }> } {
    return fse.readJsonSync(profilePath()) as { subjects: Array<{ name: string; knowledge_tree: unknown[] }> };
  }

  function findByName(
    nodes: Array<{ name: string; children: unknown[] }>,
    name: string,
  ): { name: string } | null {
    for (const n of nodes) {
      if (n.name === name) return n;
      const hit = findByName(n.children as Array<{ name: string; children: unknown[] }>, name);
      if (hit) return hit;
    }
    return null;
  }

  describe("U3: update_status 触发 reconcile", () => {
    it("update_status 成功返回后 profile.json 生成且含该节点（await 语义）", async () => {
      await mapService.addNode(userId, "math", {
        id: "math-fraction", label: "分数", parent: "math", status: "unvisited",
        children: [], relations: [], level: "general", tags: [],
      });

      const tools = createAgentTools(userId, TEST_DIR);
      const result = await tools.update_status.execute({ node_id: "math-fraction", new_status: "mastered" });

      assert.equal(result.success, true);
      assert.equal(await waitForProfile(), true, "profile.json 应已生成");
      const profile = readProfile();
      const math = profile.subjects.find((s) => s.name === "数学");
      assert.ok(math, "数学学科存在");
      assert.ok(findByName(math.knowledge_tree, "分数"), "分数节点进入知识树");
    });
  });

  describe("U4: create_node 触发 reconcile", () => {
    it("create_node 成功返回后 profile 含新节点 label", async () => {
      const tools = createAgentTools(userId, TEST_DIR);
      const result = await tools.create_node.execute({
        node_id: "math-algebra",
        node_label: "代数",
        parent_id: "math",
      });

      assert.equal(result.success, true);
      assert.equal(await waitForProfile(), true, "profile.json 应已生成");
      const profile = readProfile();
      const math = profile.subjects.find((s) => s.name === "数学");
      assert.ok(findByName(math!.knowledge_tree, "代数"), "代数进入知识树");
    });
  });

  describe("U5: 失败隔离", () => {
    it("profile.json 损坏时 reconcile 不 throw、工具仍 success，且 profile 自愈重建（A3 失败隔离）", async () => {
      // 先正常跑一次 reconcile 生成 profile
      await mapService.addNode(userId, "math", {
        id: "math-fraction", label: "分数", parent: "math", status: "unvisited",
        children: [], relations: [], level: "general", tags: [],
      });
      const tools = createAgentTools(userId, TEST_DIR);
      await tools.update_status.execute({ node_id: "math-fraction", new_status: "mastered" });
      assert.equal(await waitForProfile(), true, "profile 首先生成");

      // 损坏 profile.json → 下次 reconcile 的 readProfileSafe 失败，doReconcile catch 返回 last-known-good/重建
      await fse.writeFile(profilePath(), "{ broken profile !!!", "utf-8");

      const tools2 = createAgentTools(userId, TEST_DIR);
      const result = await tools2.update_status.execute({ node_id: "math-fraction", new_status: "need_review" });

      assert.equal(result.success, true, "reconcile 失败不阻断工具返回");
      assert.equal(await waitForProfileContent(["分数"]), true, "profile 自愈重建（含分数节点）");
      const profile = readProfile();
      assert.ok(profile.subjects.some((s) => s.name === "数学"), "重建后学科仍在");
    });
  });

  describe("U6: 同一 turn 多写幂等", () => {
    it("连续 create_node 两次：profile 幂等（两节点都在）且无 tmp 残留", async () => {
      const tools = createAgentTools(userId, TEST_DIR);
      await tools.create_node.execute({ node_id: "math-algebra", node_label: "代数", parent_id: "math" });
      await tools.create_node.execute({ node_id: "math-geometry", node_label: "几何", parent_id: "math" });

      // 内容轮询：两次 fire-and-forget reconcile 都完成后，两个节点都应在树中（幂等：同输入不重复）
      assert.equal(await waitForProfileContent(["代数", "几何"]), true, "两次 reconcile 后两节点都进入知识树");
      const profile = readProfile();
      const math = profile.subjects.find((s) => s.name === "数学");
      assert.ok(findByName(math!.knowledge_tree, "代数"));
      assert.ok(findByName(math!.knowledge_tree, "几何"));
      assert.equal(await fse.pathExists(profilePath() + ".tmp"), false, "无 tmp 残留");
    });
  });

  describe("U1: evaluate_quiz_answers 触发 reconcile（await）", () => {
    it("考试评估成功返回后 profile 含评估概念", async () => {
      // 构造考试节点 + quiz HTML
      await mapService.addNode(userId, "math", {
        id: "math-fraction", label: "分数", parent: "math", status: "unvisited",
        children: [], relations: [], level: "general", tags: [],
      });
      await mapService.addNode(userId, "math", {
        id: "math-fraction-quiz", label: "分数测验", parent: "math", status: "unvisited",
        children: [], relations: [], level: "general", tags: [], node_type: "page:quiz",
      });
      const quizHtml = `
        <div class="question" data-q-id="Q1" data-concepts="通分">
          <h3>Q1</h3><label><input type="radio" name="Q1" value="A"> A</label>
        </div>`;
      const quizDir = path.join(TEST_DIR, userId, "nodes", "math-fraction-quiz");
      await fse.ensureDir(quizDir);
      await fse.writeFile(path.join(quizDir, "quiz.html"), quizHtml, "utf-8");

      const evalJson = JSON.stringify({
        score: 100,
        correct_ratio: "1/1",
        summary: "good",
        question_results: [
          { question_ref: "Q1", user_answer: "A", is_correct: true, correct_answer: "A", analysis: "ok", concepts: ["通分"], partial_score: 1 },
        ],
        weak_points: [],
        strong_points: [{ concept: "通分", description: "good", question_refs: ["Q1"] }],
        mastery_concepts: [
          { concept: "通分", status: "mastered", note: null, last_assessed_at: "2026-08-19T10:00:00.000Z", source_exam_node: "math-fraction-quiz" },
        ],
        mastery_text: "good",
      });
      const mockModel = createMockModel({ text: evalJson }) as unknown as LanguageModelV3;

      // B3：quiz 2 件已移出 BASE，经 `quiz` 槽位（生产 runN 同路径）取。
      const tools = createAgentTools(userId, TEST_DIR, undefined, undefined, undefined, mockModel, undefined, undefined, undefined, undefined, undefined, undefined, {
        batchJobDeps: { userId, dataDir: TEST_DIR, llmConfig: {} },
        toolGroups: ["quiz"],
        withActivateSkillTool: false,
      });
      const result = await tools.evaluate_quiz_answers.execute({
        node_id: "math-fraction-quiz",
        html_file: "quiz.html",
        user_answers: { Q1: "A" },
      });

      assert.equal(result.success, true);
      assert.equal(await waitForProfile(), true, "考试后 profile 应生成");
      const profile = readProfile();
      const math = profile.subjects.find((s) => s.name === "数学");
      assert.ok(findByName(math!.knowledge_tree, "通分"), "评估概念进入知识树");
    });
  });
});
