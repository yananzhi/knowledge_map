import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { MapService } from "../services/map-service.js";
import { LearningPlanService } from "../services/learning-plan-service.js";
import { buildAgentContext, buildSystemPrompt, readRecentActions, refreshAgentContext, BASE_SYSTEM_PROMPT, SIMPLE_INTRO_PROMPT, SINGLE_FILE_INTRO_PROMPT } from "./context.js";
import type { AgentContext } from "./context.js";
// M13：CSS 类清单已搬进 html-authoring 的 instructions（断言随之改指新宿主）。
import { HTML_AUTHORING_SKILL } from "./skills/html-authoring/definition.js";
import { QUIZ_SKILL } from "./skills/quiz/definition.js";
// T11（甲方案）：条件段已搬进 html-authoring 的 runNSystemVariants（断言改指 runN 求值）。
import { HTML_AUTHORING_RUNN_VARIANTS, resolveRunNVariants } from "./skills/html-authoring/variants.js";

const TEST_DIR = path.join(process.cwd(), "data-test-context");
const mapService = new MapService(TEST_DIR);

describe("AgentContext", () => {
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

  describe("buildAgentContext", () => {
    it("selected_node is null when no selectedNodeId", async () => {
      const ctx = await buildAgentContext("user1", TEST_DIR);
      assert.equal(ctx.selected_node, null);
    });

    it("selected_node is null when selectedNodeId does not exist", async () => {
      const ctx = await buildAgentContext("user1", TEST_DIR, "non-exist");
      assert.equal(ctx.selected_node, null);
    });

    it("selected_node returns node detail when exists", async () => {
      await mapService.addNode("user1", "math", {
        id: "math-fraction",
        label: "分数",
        parent: "math",
        status: "unvisited",
        children: ["math-fraction-add"],
        relations: [],
        level: "general",
        tags: [],
        pages: [],
      });
      await mapService.addNode("user1", "math-fraction", {
        id: "math-fraction-add",
        label: "分数加法",
        parent: "math-fraction",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
        pages: [],
      });

      const ctx = await buildAgentContext("user1", TEST_DIR, "math-fraction");
      assert.ok(ctx.selected_node);
      assert.equal(ctx.selected_node!.id, "math-fraction");
      assert.equal(ctx.selected_node!.label, "分数");
      assert.equal(ctx.selected_node!.status, "unvisited");
      assert.deepEqual(ctx.selected_node!.children, ["math-fraction-add"]);
    });

    it("map_summary computes correct subject counts", async () => {
      // Add children to math
      await mapService.addNode("user1", "math", {
        id: "math-fraction",
        label: "分数",
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
        pages: [],
      });
      await mapService.addNode("user1", "math", {
        id: "math-addition",
        label: "加法",
        parent: "math",
        status: "mastered",
        children: [],
        relations: [],
        level: "general",
        tags: [],
        pages: [],
      });

      const ctx = await buildAgentContext("user1", TEST_DIR);
      assert.equal(ctx.map_summary.subjects.length, 2);

      const mathSubject = ctx.map_summary.subjects.find((s) => s.id === "math");
      assert.ok(mathSubject);
      assert.equal(mathSubject!.total_children, 2);
      assert.equal(mathSubject!.status_count.unvisited, 1);
      assert.equal(mathSubject!.status_count.mastered, 1);
    });

    it("recent_actions is empty when no actions.jsonl exists", async () => {
      const ctx = await buildAgentContext("user1", TEST_DIR);
      assert.deepEqual(ctx.recent_actions, []);
    });

    it("recent_actions is populated from actions.jsonl", async () => {
      const actionsDir = path.join(TEST_DIR, "user1");
      await fse.ensureDir(actionsDir);
      const actionsPath = path.join(actionsDir, "actions.jsonl");
      const records = [
        { ts: "2025-01-01T10:00:00.000Z", node_id: "math", action: "start_learn", detail: "开始学习数学" },
        { ts: "2025-01-01T10:05:00.000Z", node_id: "math", action: "quiz_result", detail: "测验得分80", score: 80 },
      ];
      await fse.writeFile(actionsPath, records.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf-8");

      const ctx = await buildAgentContext("user1", TEST_DIR);
      assert.equal(ctx.recent_actions.length, 2);
      assert.equal(ctx.recent_actions[0]!.action, "start_learn");
      assert.equal(ctx.recent_actions[0]!.detail, "开始学习数学");
      assert.equal(ctx.recent_actions[0]!.ts, "2025-01-01T10:00:00.000Z");
      assert.equal(ctx.recent_actions[1]!.action, "quiz_result");
      assert.equal(ctx.recent_actions[1]!.detail, "测验得分80");
    });
  });

  describe("readRecentActions", () => {
    const ACTIONS_TEST_DIR = path.join(process.cwd(), "data-test-context-actions");

    beforeEach(async () => {
      await fse.remove(ACTIONS_TEST_DIR);
    });

    afterEach(async () => {
      await fse.remove(ACTIONS_TEST_DIR);
    });

    it("returns empty array when actions.jsonl does not exist", async () => {
      const result = await readRecentActions("user1", ACTIONS_TEST_DIR);
      assert.deepEqual(result, []);
    });

    it("returns empty array when user directory does not exist", async () => {
      const result = await readRecentActions("nonexistent", ACTIONS_TEST_DIR);
      assert.deepEqual(result, []);
    });

    it("parses valid action records", async () => {
      const actionsDir = path.join(ACTIONS_TEST_DIR, "user1");
      await fse.ensureDir(actionsDir);
      const actionsPath = path.join(actionsDir, "actions.jsonl");
      const records = [
        { ts: "2025-01-01T10:00:00.000Z", node_id: "math", action: "start_learn", detail: "开始学习" },
        { ts: "2025-01-01T10:05:00.000Z", node_id: "math", action: "quiz_result", detail: "得分90", score: 90 },
        { ts: "2025-01-01T11:00:00.000Z", node_id: "chinese", action: "review", detail: "复习语文" },
      ];
      await fse.writeFile(actionsPath, records.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf-8");

      const result = await readRecentActions("user1", ACTIONS_TEST_DIR);
      assert.equal(result.length, 3);
      assert.equal(result[0]!.action, "start_learn");
      assert.equal(result[0]!.detail, "开始学习");
      assert.equal(result[1]!.action, "quiz_result");
      assert.equal(result[2]!.action, "review");
    });

    it("returns last N actions when limit is specified", async () => {
      const actionsDir = path.join(ACTIONS_TEST_DIR, "user1");
      await fse.ensureDir(actionsDir);
      const actionsPath = path.join(actionsDir, "actions.jsonl");
      const records = Array.from({ length: 15 }, (_, i) => ({
        ts: `2025-01-01T${String(10 + i).padStart(2, "0")}:00:00.000Z`,
        node_id: "math",
        action: "start_learn",
        detail: `action ${i + 1}`,
      }));
      await fse.writeFile(actionsPath, records.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf-8");

      const result = await readRecentActions("user1", ACTIONS_TEST_DIR, 5);
      assert.equal(result.length, 5);
      assert.equal(result[0]!.detail, "action 11");
      assert.equal(result[4]!.detail, "action 15");
    });

    it("skips malformed lines (not valid JSON)", async () => {
      const actionsDir = path.join(ACTIONS_TEST_DIR, "user1");
      await fse.ensureDir(actionsDir);
      const actionsPath = path.join(actionsDir, "actions.jsonl");
      const lines = [
        "this is not json",
        JSON.stringify({ ts: "2025-01-01T10:00:00.000Z", node_id: "math", action: "start_learn", detail: "valid" }),
        "{broken json",
        JSON.stringify({ ts: "2025-01-01T11:00:00.000Z", node_id: "chinese", action: "review", detail: "also valid" }),
      ];
      await fse.writeFile(actionsPath, lines.join("\n") + "\n", "utf-8");

      const result = await readRecentActions("user1", ACTIONS_TEST_DIR);
      assert.equal(result.length, 2);
      assert.equal(result[0]!.action, "start_learn");
      assert.equal(result[1]!.action, "review");
    });

    it("skips lines missing required fields (action or ts)", async () => {
      const actionsDir = path.join(ACTIONS_TEST_DIR, "user1");
      await fse.ensureDir(actionsDir);
      const actionsPath = path.join(actionsDir, "actions.jsonl");
      const lines = [
        JSON.stringify({ node_id: "math", detail: "missing action and ts" }),
        JSON.stringify({ ts: "2025-01-01T10:00:00.000Z", node_id: "math", detail: "missing action" }),
        JSON.stringify({ action: "start_learn", node_id: "math", detail: "missing ts" }),
        JSON.stringify({ ts: "2025-01-01T10:00:00.000Z", node_id: "math", action: "start_learn", detail: "valid" }),
      ];
      await fse.writeFile(actionsPath, lines.join("\n") + "\n", "utf-8");

      const result = await readRecentActions("user1", ACTIONS_TEST_DIR);
      assert.equal(result.length, 1);
      assert.equal(result[0]!.action, "start_learn");
    });

    it("uses empty string for detail when detail is missing or not a string", async () => {
      const actionsDir = path.join(ACTIONS_TEST_DIR, "user1");
      await fse.ensureDir(actionsDir);
      const actionsPath = path.join(actionsDir, "actions.jsonl");
      const lines = [
        JSON.stringify({ ts: "2025-01-01T10:00:00.000Z", action: "start_learn" }),
        JSON.stringify({ ts: "2025-01-01T11:00:00.000Z", action: "review", detail: 123 }),
      ];
      await fse.writeFile(actionsPath, lines.join("\n") + "\n", "utf-8");

      const result = await readRecentActions("user1", ACTIONS_TEST_DIR);
      assert.equal(result.length, 2);
      assert.equal(result[0]!.detail, "");
      assert.equal(result[1]!.detail, "");
    });

    it("handles empty file", async () => {
      const actionsDir = path.join(ACTIONS_TEST_DIR, "user1");
      await fse.ensureDir(actionsDir);
      const actionsPath = path.join(actionsDir, "actions.jsonl");
      await fse.writeFile(actionsPath, "", "utf-8");

      const result = await readRecentActions("user1", ACTIONS_TEST_DIR);
      assert.deepEqual(result, []);
    });
  });

  describe("buildSystemPrompt", () => {
    it("contains '未选中任何节点' when no selected node", () => {
      const ctx: ReturnType<typeof buildSystemPrompt extends (c: infer C) => any ? (c: C) => any : never> = undefined as any;
      const prompt = buildSystemPrompt({
        selected_node: null,
        recent_actions: [],
        map_summary: { subjects: [] },
      });
      assert.ok(prompt.includes("未选中任何节点"));
    });

    it("contains node info when selected node exists", () => {
      const prompt = buildSystemPrompt({
        selected_node: { id: "math-fraction", label: "分数", status: "unvisited", children: [] },
        recent_actions: [],
        map_summary: { subjects: [] },
      });
      assert.ok(prompt.includes("分数"));
      assert.ok(prompt.includes("math-fraction"));
      assert.ok(prompt.includes("unvisited"));
    });

    it("contains map summary per subject", () => {
      const prompt = buildSystemPrompt({
        selected_node: null,
        recent_actions: [],
        map_summary: {
          subjects: [
            { id: "math", label: "数学", total_children: 3, status_count: { unvisited: 1, mastered: 2, need_review: 0 } },
          ],
        },
      });
      assert.ok(prompt.includes("数学"));
      assert.ok(prompt.includes("3个子节点"));
    });

    it("omits student profile in MVP (no profile section)", () => {
      const prompt = buildSystemPrompt({
        selected_node: null,
        recent_actions: [],
        map_summary: { subjects: [] },
      });
      assert.ok(!prompt.includes("学生画像"));
    });

    it("includes BASE_SYSTEM_PROMPT", () => {
      const prompt = buildSystemPrompt({
        selected_node: null,
        recent_actions: [],
        map_summary: { subjects: [] },
      });
      // buildSystemPrompt replaces {{PAGE_GEN_ITEM1}}/{{PAGE_GEN_ITEM5}}
      // placeholders with style-specific text, so the final prompt no longer
      // startsWith() the raw BASE_SYSTEM_PROMPT. Assert on a stable leading
      // fragment + that placeholders are gone.
      assert.ok(prompt.includes("你是一个面向小学生的AI学习伙伴"), "should include BASE_SYSTEM_PROMPT opening");
      assert.ok(!prompt.includes("{{PAGE_GEN_ITEM"), "placeholders should be replaced in the final prompt");
    });

    describe("ask_user mandate", () => {
      const emptyCtx = {
        selected_node: null,
        recent_actions: [],
        map_summary: { subjects: [] },
      };

      it("appends hard rule: must call ask_user, must not list options in text", () => {
        const prompt = buildSystemPrompt(emptyCtx);
        assert.ok(prompt.includes("### ask_user"), "should contain ask_user section");
        assert.ok(prompt.includes("必须") && prompt.includes("ask_user"), "should mandate ask_user");
        assert.ok(
          prompt.includes("在正文里列选项让人打字回复"),
          "should forbid plain-text option questions",
        );
      });

      it("parent_id rules require ask_user for cross-subject questions", () => {
        const prompt = buildSystemPrompt(emptyCtx);
        assert.ok(
          prompt.includes("调用 ask_user 问用户想归到哪个学科"),
          "cross-subject branch should mandate ask_user",
        );
        assert.ok(
          prompt.includes("反问时必须用 ask_user"),
          "follow-up rule should mandate ask_user",
        );
      });
    });

    // T11（甲方案）：条件段已搬进 html-authoring 的 runNSystemVariants —— run1 只剩激活协议，
    // 本组断言改指 runN 求值（缺省 simple），并反向锁定 run1 不再含条件段。
    it("runN 缺省 env 含 SIMPLE 不含 SINGLE（T11 前 buildSystemPrompt 缺省行为）", () => {
      const runN = resolveRunNVariants(HTML_AUTHORING_RUNN_VARIANTS, {});
      assert.ok(runN.includes("单步生成模式"), "default env should include SIMPLE_INTRO_PROMPT");
      assert.ok(!runN.includes("单文件介绍页生成模式"), "default env should NOT include SINGLE_FILE_INTRO_PROMPT");
      const run1 = buildSystemPrompt({
        selected_node: null,
        recent_actions: [],
        map_summary: { subjects: [] },
      });
      assert.ok(!run1.includes("单步生成模式"), "T11：run1 不再含 SIMPLE（搬进 runN）");
      assert.ok(!run1.includes("单文件介绍页生成模式"), "T11：run1 不再含 SINGLE（搬进 runN）");
    });

    it("runN simple 含 SIMPLE（含占位符禁令）不含 SINGLE", () => {
      const runN = resolveRunNVariants(HTML_AUTHORING_RUNN_VARIANTS, { introGenerationMode: "simple" });
      assert.ok(runN.includes("单步生成模式"), "simple mode should include SIMPLE_INTRO_PROMPT");
      assert.ok(runN.includes("禁止"), "simple mode should mention .animation-container prohibition");
      assert.ok(!runN.includes("单文件介绍页生成模式"), "simple mode should NOT include SINGLE_FILE_INTRO_PROMPT");
    });

    it("runN single-file 含 SINGLE 不含 SIMPLE", () => {
      const runN = resolveRunNVariants(HTML_AUTHORING_RUNN_VARIANTS, { introGenerationMode: "single-file" });
      assert.ok(runN.includes("单文件介绍页生成模式"), "single-file mode should include SINGLE_FILE_INTRO_PROMPT");
      assert.ok(!runN.includes("单步生成模式"), "single-file mode should NOT include SIMPLE_INTRO_PROMPT");
    });

    describe("pageGenerationStyle（T11：占位符随 runN variant 求值）", () => {
      it("defaults to diagram style (static 示意图) when style is omitted", () => {
        const runN = resolveRunNVariants(HTML_AUTHORING_RUNN_VARIANTS, {});
        assert.ok(runN.includes("用 SVG 或 CSS 绘制示意图"), "default should use diagram item1");
        assert.ok(runN.includes("内容简洁易懂"), "diagram should use concise item5");
        assert.ok(!runN.includes("3倍以上"), "must NEVER require 3x content (diagram)");
        // diagram item1 must not be swapped for the animation variant — check the
        // animation item1's distinctive "动画可能有 bug" feedback clause is absent.
        // (SIMPLE_INTRO_PROMPT elsewhere mentions 互动可视化 as a content-requirement
        // list item, so we cannot assert the bare word is gone.)
        assert.ok(!runN.includes("动画可能有 bug"), "diagram default must not use animation item1");
      });

      it("uses diagram style explicitly", () => {
        const runN = resolveRunNVariants(HTML_AUTHORING_RUNN_VARIANTS, { introGenerationMode: "simple", reviewAnimationMode: "off", pageGenerationStyle: "diagram" });
        assert.ok(runN.includes("用 SVG 或 CSS 绘制示意图"));
        assert.ok(!runN.includes("3倍以上"), "must NEVER require 3x content (diagram)");
      });

      it("uses animation style (互动可视化) and still drops 3x requirement", () => {
        const runN = resolveRunNVariants(HTML_AUTHORING_RUNN_VARIANTS, { introGenerationMode: "simple", reviewAnimationMode: "off", pageGenerationStyle: "animation" });
        assert.ok(runN.includes("互动可视化"), "animation should use interactive item1");
        assert.ok(runN.includes("互动元素"), "animation item5 should mention 互动元素");
        assert.ok(!runN.includes("3倍以上"), "must NEVER require 3x content (animation)");
        assert.ok(!runN.includes("用 SVG 或 CSS 绘制示意图"), "animation must not use diagram item1");
      });
    });
  });

  describe("BASE_SYSTEM_PROMPT: quiz two-step flow", () => {
    // B3：考试规范段已整段搬进 `quiz` 的 instructions ⇒ 断言随之改指新宿主，
    // 并**反向锁定 BASE 不再常驻**（与 M13 的 .evaluate-btn 测试同构）。
    it("mentions data-answer attribute（B3：现由 quiz Skill 承载）", () => {
      assert.ok(QUIZ_SKILL.instructions.includes("data-answer"), "should mention data-answer in quiz content spec");
      assert.ok(!BASE_SYSTEM_PROMPT.includes("data-answer"), "B3：BASE 不再常驻考试规范（已搬进 Skill，随 quiz 激活才可见）");
    });

    it("mentions checkAnswers() as the submit button action", () => {
      assert.ok(BASE_SYSTEM_PROMPT.includes("checkAnswers()"), "should mention checkAnswers() in quiz content spec");
    });

    it("mentions evaluateAnswers() as the evaluate button action（B3：现由 quiz Skill 承载）", () => {
      assert.ok(QUIZ_SKILL.instructions.includes("evaluateAnswers()"), "should mention evaluateAnswers() in quiz content spec");
      assert.ok(!BASE_SYSTEM_PROMPT.includes("evaluateAnswers()"), "B3：BASE 不再常驻考试规范");
    });

    it("no longer mentions submitAnswers(getAnswers()) as the single submit button", () => {
      assert.ok(!BASE_SYSTEM_PROMPT.includes('submitAnswers(getAnswers())'), "should not reference old single-button submitAnswers(getAnswers())");
    });

    it("mentions .evaluate-btn CSS class（M13：CSS 类清单已搬进 html-authoring Skill）", () => {
      // M13 前这条断言读 BASE；CSS 类清单（### 主页面模板提供的 CSS 类）已整段搬进
      // `html-authoring` 的 instructions ⇒ 断言随之改指新宿主，并**反向锁定 BASE 不再常驻**。
      assert.ok(
        HTML_AUTHORING_SKILL.instructions.includes(".evaluate-btn"),
        "should list .evaluate-btn in CSS class inventory（现由 html-authoring 承载）",
      );
      assert.ok(
        !BASE_SYSTEM_PROMPT.includes(".evaluate-btn"),
        "M13：BASE 不再常驻 CSS 类清单（已搬进 Skill，随 html-authoring 激活才可见）",
      );
    });

    it("mentions data-explanation attribute（B3：现由 quiz Skill 承载）", () => {
      assert.ok(QUIZ_SKILL.instructions.includes("data-explanation"), "should mention data-explanation in quiz content spec");
      assert.ok(!BASE_SYSTEM_PROMPT.includes("data-explanation"), "B3：BASE 不再常驻考试规范");
    });

    it("mentions quiz state persistence + clear button (localStorage)（B3：现由 quiz Skill 承载）", () => {
      assert.ok(QUIZ_SKILL.instructions.includes("clearQuizState()"), "should tell LLM the clear-state button hook exists");
      assert.ok(QUIZ_SKILL.instructions.includes("localStorage"), "should mention answer state is persisted in localStorage");
      assert.ok(QUIZ_SKILL.instructions.includes("清除答题记录"), "should tell LLM to include a clear-answers button");
      assert.ok(!BASE_SYSTEM_PROMPT.includes("clearQuizState()"), "B3：BASE 不再常驻考试规范");
    });
  });

  describe("profile_summary injection (U13)", () => {
    it("buildAgentContext 注入 profile_summary（L1：student + 学科统计）", async () => {
      // 构造 profile.json（模拟 reconcile 产物）：数学 → 分数
      const userDir = path.join(TEST_DIR, "user1");
      await fse.ensureDir(userDir);
      await fse.writeJson(path.join(userDir, "profile.json"), {
        _version: 1,
        student: { level: "primary", grade: "五年级" },
        subjects: [
          {
            name: "数学",
            stats: { node_count: 2, learned_count: 1, weak_count: 0, quizzes: 0 },
            knowledge_tree: [
              {
                name: "分数", mastery: "mastered", overridden: false, note: null,
                last_assessed_at: "2026-08-10T09:00:00.000Z", evidence: [],
                override: null, source: "map", children: [],
              },
            ],
          },
        ],
        reconcile_at: "2026-08-19T09:00:00.000Z",
        updated_at: "2026-08-19T09:00:00.000Z",
      });

      const ctx = await buildAgentContext("user1", TEST_DIR);
      assert.ok(ctx.profile_summary, "profile_summary 存在");
      assert.equal(ctx.profile_summary!.student.level, "primary");
      assert.equal(ctx.profile_summary!.student.grade, "五年级");
      const math = ctx.profile_summary!.subjects.find((s) => s.name === "数学");
      assert.ok(math, "数学学科存在");
      assert.equal(math!.stats.node_count, 2);
    });

    it("profile.json 缺失 → 不抛错且 profile_summary 自动种子生成（B2 先有树后有画像）", async () => {
      const ctx = await buildAgentContext("user1", TEST_DIR);
      assert.ok(ctx.profile_summary, "profile_summary 非空（reconcile 自动生成）");
      assert.ok(ctx.profile_summary!.subjects.some((s) => s.name === "数学"), "学科来自 map reconcile");
    });

    it("profile.json 损坏 → 不抛错且 profile_summary 重建（失败降级 C2）", async () => {
      const userDir = path.join(TEST_DIR, "user1");
      await fse.ensureDir(userDir);
      await fse.writeFile(path.join(userDir, "profile.json"), "{ broken profile !!!", "utf-8");

      const ctx = await buildAgentContext("user1", TEST_DIR);
      assert.ok(ctx.profile_summary, "profile_summary 非空（损坏时重建）");
    });

    it("buildSystemPrompt 渲染学生画像段", async () => {
      const ctx = {
        selected_node: null,
        recent_actions: [],
        map_summary: { subjects: [] },
        plans_summary: [],
        profile_summary: {
          student: { level: "primary" as const, grade: "五年级" },
          subjects: [{ name: "数学", stats: { node_count: 2, learned_count: 1, weak_count: 0, quizzes: 0 } }],
        },
      };
      const prompt = buildSystemPrompt(ctx);
      assert.ok(prompt.includes("学生画像"), "渲染学生画像段");
      assert.ok(prompt.includes("五年级"), "渲染年级");
      assert.ok(prompt.includes("数学"), "渲染学科名");
    });
  });
});

// ---------------------------------------------------------------------------
// 学习计划上下文注入（增量 5，09 §10.2 / 03 §2.1-2.2）
// ---------------------------------------------------------------------------
describe("AgentContext 学习计划注入（增量 5）", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await mapService.initUser("user1", [{ id: "math", label: "数学" }]);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("BASE_SYSTEM_PROMPT 不含学习请求处理准则区块（快速路径形态）", () => {
    // Phase6：旧开关已删，BASE 恒为 Skill 路基底，不指导学习工具（懒加载走 Skill）。
    assert.ok(!BASE_SYSTEM_PROMPT.includes("学习请求处理准则"), "BASE 不含区块标题");
    assert.ok(!BASE_SYSTEM_PROMPT.includes("decompose_learning_goal"), "BASE 不指导拆解工具");
    assert.ok(!BASE_SYSTEM_PROMPT.includes("assess_probe_answers"), "BASE 不指导问卷判定");
  });

  it("buildAgentContext：无 plan → plans_summary 空数组", async () => {
    const ctx = await buildAgentContext("user1", TEST_DIR);
    assert.deepEqual(ctx.plans_summary, []);
    const prompt = buildSystemPrompt(ctx);
    assert.ok(!prompt.includes("当前学习计划"), "无 plan 不渲染区块");
  });

  it("buildAgentContext：C3 懒加载——盘上有 plan 也不读，plans_summary 恒 []（续学走 list/get 工具现读）", async () => {
    const planService = new LearningPlanService(mapService);
    await planService.createPlan("user1", {
      goal: "学习勾股定理",
      goal_concept: "勾股定理",
      overview: { purpose: "测旗杆高度", status: "pending" },
      prerequisites: [],
      concepts: [
        {
          id: "勾股定理",
          parent_id: null,
          concept: "勾股定理",
          depends_on: [],
          is_prerequisite: false,
          tasks: [],
        },
      ],
      applications: [],
    });
    const ctx = await buildAgentContext("user1", TEST_DIR);
    assert.deepEqual(ctx.plans_summary, [], "turn 起点不读盘，省 1 次 listPlans IO");
    const prompt = buildSystemPrompt(ctx);
    assert.ok(!prompt.includes("**当前学习计划**"), "无常驻 plans 段头部（准则正文提及的不算）");
  });
});

// ---------------------------------------------------------------------------
// REVIEW: 增量 5 怀疑评审（隔离上下文 TDD 确认，每条对应一类怀疑点）
// ---------------------------------------------------------------------------
describe("REVIEW: 学习计划注入怀疑点确认", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await mapService.initUser("user1", [{ id: "math", label: "数学" }]);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  /** 构造单个概念的最小骨架（与增量 5 既有用例同形） */
  const singleConceptPlan = (goal: string) => ({
    goal,
    goal_concept: goal,
    overview: { purpose: `学${goal}`, status: "pending" as const },
    prerequisites: [],
    concepts: [
      {
        id: goal,
        parent_id: null,
        concept: goal,
        depends_on: [],
        is_prerequisite: false,
        tasks: [],
      },
    ],
    applications: [],
  });

  // 边界①：plans 文件损坏 → buildAgentContext 不抛错、plans_summary 空占位
  it("REVIEW-边界: learning-plan.json 损坏 → 不抛错且 plans_summary 空占位", async () => {
    const userDir = path.join(TEST_DIR, "user1");
    await fse.ensureDir(userDir);
    await fse.writeFile(path.join(userDir, "learning-plan.json"), "{ broken plans !!!", "utf-8");

    const ctx = await buildAgentContext("user1", TEST_DIR);
    assert.deepEqual(ctx.plans_summary, [], "损坏文件降级为空数组，不阻塞 agent 启动");
    const prompt = buildSystemPrompt(ctx);
    assert.ok(!prompt.includes("当前学习计划"), "无有效 plan 不渲染区块");
  });

  // 边界②：巨多 plan → turn 起点仍不读不渲染（C3 懒加载；截断逻辑已随渲染块删除）
  it("REVIEW-边界: 7 个进行中 plan → build 不读盘、prompt 无 plans 段", async () => {
    const planService = new LearningPlanService(mapService);
    for (let i = 1; i <= 7; i++) {
      await planService.createPlan("user1", singleConceptPlan(`学习主题${i}`));
    }
    const ctx = await buildAgentContext("user1", TEST_DIR);
    assert.deepEqual(ctx.plans_summary, [], "turn 起点恒 []，与盘上数量无关");
    const prompt = buildSystemPrompt(ctx);
    assert.ok(!prompt.includes("**当前学习计划**"), "无常驻段头部");
    assert.ok(!prompt.includes("学习主题1"), "计划目标不进 prompt（按需 list/get）");
  });

  // 异常路径：refreshAgentContext 不再重读 plans（C3 懒加载；工具走 service 现读）
  it("REVIEW-异常: 学习写工具后 plans 摘要沿用旧值（不重读）", async () => {
    const planService = new LearningPlanService(mapService);
    const plan = await planService.createPlan("user1", singleConceptPlan("学习勾股定理"));
    const ctx0 = await buildAgentContext("user1", TEST_DIR);
    assert.deepEqual(ctx0.plans_summary, [], "起点恒 []");

    // 磁盘上推进（start: probing → active）——refresh 不再跟进，沿用旧值
    await planService.advancePlan("user1", plan.id, { type: "start" });
    const emptyDirty = new Set<string>();
    const refreshed = await refreshAgentContext(ctx0, "user1", TEST_DIR, "advance_learning_plan", undefined, emptyDirty);
    assert.deepEqual(refreshed.plans_summary, [], "写工具后仍 []（现读走 service，不走上下文）");

    // 纯读工具同样沿用
    const untouched = await refreshAgentContext(ctx0, "user1", TEST_DIR, "search_nodes", undefined, emptyDirty);
    assert.deepEqual(untouched.plans_summary, [], "纯读工具同样 []");
  });

  // 类型安全：测试/旧调用方手写 ctx 漏 plans_summary 字段 → 运行时防御不抛错
  it("REVIEW-类型: 缺 plans_summary 字段的 ctx → buildSystemPrompt 运行时防御不抛错", () => {
    // tsconfig 排除 *.test.ts，但历史测试字面量与潜在外部调用方可能漏传新必填字段；
    // buildSystemPrompt 内部 ?? [] 兜底必须保证不炸（与 profile_summary 同一防御约定）
    const staleCtx = {
      selected_node: null,
      recent_actions: [],
      map_summary: { subjects: [] },
    } as unknown as AgentContext;
    const prompt = buildSystemPrompt(staleCtx);
    assert.ok(!prompt.includes("当前学习计划"), "缺字段时不渲染计划区块且不抛错");
  });

  // 状态/语义（C3 退役）：常驻渲染段删除后，手写 plans 不再进 prompt（续学走工具现读）
  it("REVIEW-语义: C3 起手写 plans 也不渲染（常驻段已删）", () => {
    const summary = (id: string, goal: string, next: { phase: "concept"; ref: string } | null) => ({
      id,
      goal,
      goal_concept: goal,
      status: "active" as const,
      created_at: "2026-08-22T00:00:00.000Z",
      updated_at: "2026-08-22T00:00:00.000Z",
      progress: { done_concepts: 1, total_concepts: 2 },
      next,
    });
    const ctx: AgentContext = {
      selected_node: null,
      recent_actions: [],
      map_summary: { subjects: [] },
      profile_summary: null,
      plans_summary: [summary("p1", "学分数", { phase: "concept", ref: "通分" }), summary("p2", "学小数", null)],
    };
    const prompt = buildSystemPrompt(ctx);
    assert.ok(!prompt.includes("【通分】"), "ref 不再渲染进 prompt");
    assert.ok(!prompt.includes("概念 1/2"), "概念进度不再渲染进 prompt");
    assert.ok(!prompt.includes("**当前学习计划**"), "无常驻段头部");
  });
});

// ---------------------------------------------------------------------------
// Phase6：旧 guidedLearning 开关已删——恒 Skill 路基底（学习装配走 run2 懒加载）
// ---------------------------------------------------------------------------
describe("buildSystemPrompt Skill 路基底（Phase6）", () => {
  const emptyCtx: AgentContext = {
    selected_node: null,
    recent_actions: [],
    map_summary: { subjects: [] },
    profile_summary: null,
    plans_summary: [],
  };

  it("默认基底：无准则区块、无 plans 段、工具规范仍在", () => {
    const prompt = buildSystemPrompt(emptyCtx);
    assert.ok(!prompt.includes("学习请求处理准则"), "不注入准则区块");
    assert.ok(!prompt.includes("decompose_learning_goal"), "不指导引导式工具");
    assert.ok(!prompt.includes("当前学习计划"), "不注入 plans 上下文（全量控制）");
    assert.ok(prompt.includes("## 工具使用规范"), "工具规范仍在");
  });

  it("single-file + animation 组合不冲突（回归，T11：条件段走 runN）", () => {
    const runN = resolveRunNVariants(HTML_AUTHORING_RUNN_VARIANTS, { introGenerationMode: "single-file", reviewAnimationMode: "always", pageGenerationStyle: "animation" });
    assert.ok(runN.includes("单文件介绍页生成模式"), "single-file 提示词在");
    assert.ok(runN.includes("互动可视化"), "animation item1 在");
    assert.ok(!runN.includes("{{PAGE_GEN_ITEM"), "占位符已替换");
    assert.ok(runN.includes("自动审核模式已启用"), "review always 段在");
  });
});
