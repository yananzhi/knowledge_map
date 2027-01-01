/**
 * learning-tools 七工具装配测试（增量 4，docs/profile/09 §10.1 / 03-Agent设计 §1）
 *
 * mock 模型经 createAgentTools 第 11 参 learningModelOverride 注入；
 * ProfileService/LearningPlanService 由 createAgentTools 内部创建（同 dataDir 文件互通）。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "../services/map-service.js";
import { ProfileService } from "../services/profile-service.js";
import { LearningPlanService } from "../services/learning-plan-service.js";
import { createAgentTools } from "./tools.js";
import { createMockModel } from "./mock-llm.js";
import { generateProbeQuestions } from "./learning-probe.js";
import { makeLearningTools } from "./tools/learning-tools.js";
import type { LLMConfig } from "../services/llm/llm.js";

const TEST_DIR = path.join(process.cwd(), "data-test-learning-tools");
const USER = "user1";
const NOW = "2026-08-23T12:00:00.000Z";

const LEARNING_TOOL_NAMES = [
  "decompose_learning_goal",
  "probe_concept_mastery",
  "assess_probe_answers",
  "create_learning_plan",
  "advance_learning_plan",
  "get_learning_plan",
  "list_learning_plans",
];

function makeTools(learningModel?: unknown): ReturnType<typeof createAgentTools> {
  return createAgentTools(
    USER, TEST_DIR,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    learningModel,
    undefined, // selectedNodeId
    // Phase6：旧 guidedLearning 整组装配已删；直接工具测试经 loadLearningTools 懒加载
    { batchJobDeps: { userId: USER, dataDir: TEST_DIR, llmConfig: {} }, loadLearningTools: true },
  );
}

const VALID_DECOMPOSE = JSON.stringify({
  goal_scope: "suitable",
  narrowing_suggestions: [],
  overview: { purpose: "测旗杆高度" },
  prerequisites: [{ concept: "角度" }, { concept: "直角三角形" }],
  concepts: [
    { concept: "角度", parent_id: null, depends_on: [] },
    { concept: "直角三角形", parent_id: null, depends_on: ["角度"] },
    { concept: "勾股定理", parent_id: null, depends_on: ["直角三角形"] },
  ],
  applications: [{ title: "实际测量", involves: ["勾股定理"] }],
});

const PROBE_QUESTIONS = JSON.stringify({
  questions: [
    { id: "q1", concept: "直角三角形", type: "choice", question: "一个角是90°的三角形叫什么三角形？", options: ["锐角三角形", "直角三角形", "钝角三角形", "我不会（还没学过）"], answer: "直角三角形" },
  ],
});

const ASSESS_VERDICTS = JSON.stringify({
  verdicts: [
    { concept: "直角三角形", signal: "weak", note: "答成等腰三角形" },
  ],
});

describe("learning-tools（增量 4 装配）", () => {
  let mapService: MapService;
  let profileService: ProfileService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    mapService = new MapService(TEST_DIR);
    await mapService.initUser(USER, [{ id: "math", label: "数学" }]);
    profileService = new ProfileService(mapService, { nowFn: () => NOW });
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  /** 预置画像：角度 mastered（probe 证据）、通分 weak（probe 证据）、年级四年级 */
  async function primeProfile(): Promise<void> {
    await profileService.patchStudent(USER, { grade: "四年级" });
    await profileService.recordProbeEvidence(USER, {
      subject: "数学",
      entries: [
        { concept: "角度", signal: "mastered" },
        { concept: "通分", signal: "weak" },
      ],
      at: NOW,
    });
  }

  it("A1 七个 learning 工具全部装配", () => {
    const tools = makeTools();
    for (const name of LEARNING_TOOL_NAMES) {
      assert.ok(tools[name], `缺少工具 ${name}`);
      assert.equal(typeof tools[name].execute, "function");
    }
  });

  describe("B decompose_learning_goal", () => {
    it("B1 suitable 输出透传（goal_scope/骨架）且 readOnly", async () => {
      const tools = makeTools(createMockModel({ text: VALID_DECOMPOSE }));
      const r = await tools.decompose_learning_goal.execute!({ goal: "学习勾股定理" });
      assert.equal(r.success, true);
      assert.equal((r.data as Record<string, unknown>).goal_scope, "suitable");
      const concepts = (r.data as Record<string, unknown>).concepts as unknown[];
      assert.equal(concepts.length, 3);
      assert.equal(tools.decompose_learning_goal.readOnly, true);
    });

    it("B2 knownConcepts 注入（mastered 概念进 prompt，weak 不进）", async () => {
      await primeProfile();
      let captured = "";
      const model = createMockModel({
        text: VALID_DECOMPOSE,
        onCallOptions: (opts) => { captured = JSON.stringify(opts); },
      });
      const tools = makeTools(model);
      await tools.decompose_learning_goal.execute!({ goal: "学习勾股定理" });
      assert.ok(captured.includes("角度"), "mastered 概念应注入 prompt");
      assert.ok(!captured.includes("通分"), "weak 概念不应作为已知掌握注入");
    });

    it("B3 studentLevel 注入（user 权威年级）", async () => {
      await primeProfile();
      let captured = "";
      const model = createMockModel({
        text: VALID_DECOMPOSE,
        onCallOptions: (opts) => { captured = JSON.stringify(opts); },
      });
      const tools = makeTools(model);
      await tools.decompose_learning_goal.execute!({ goal: "学习勾股定理" });
      assert.ok(captured.includes("四年级"), "学生年级应注入 prompt");
    });

    it("B4 too_broad 输出透传", async () => {
      const tooBroad = JSON.stringify({
        goal_scope: "too_broad",
        narrowing_suggestions: ["分数四则运算", "三角形"],
        overview: { purpose: "" },
        prerequisites: [], concepts: [], applications: [],
      });
      const tools = makeTools(createMockModel({ text: tooBroad }));
      const r = await tools.decompose_learning_goal.execute!({ goal: "学数学" });
      assert.equal(r.success, true);
      assert.equal((r.data as Record<string, unknown>).goal_scope, "too_broad");
      const sugg = (r.data as Record<string, unknown>).narrowing_suggestions as string[];
      assert.equal(sugg.length, 2);
    });

    it("B5 无 llmConfig 且无 modelOverride → success:false", async () => {
      const tools = makeTools(undefined);
      const r = await tools.decompose_learning_goal.execute!({ goal: "学习勾股定理" });
      assert.equal(r.success, false);
    });
  });

  describe("C probe_concept_mastery", () => {
    it("C1 画像无记录的概念 → 出题且只测未知概念", async () => {
      await primeProfile();
      const tools = makeTools(createMockModel({ text: PROBE_QUESTIONS }));
      const r = await tools.probe_concept_mastery.execute!({
        concepts: ["角度", "通分", "直角三角形"],
      });
      assert.equal(r.success, true);
      const data = r.data as Record<string, unknown>;
      const questions = data.questions as Array<{ concept: string }>;
      assert.equal(questions.length, 1);
      assert.equal(questions[0].concept, "直角三角形");
    });

    it("C2 已知概念分流：mastered→pass、weak→gap", async () => {
      await primeProfile();
      const tools = makeTools(createMockModel({ text: PROBE_QUESTIONS }));
      const r = await tools.probe_concept_mastery.execute!({
        concepts: ["角度", "通分", "直角三角形"],
      });
      const data = r.data as Record<string, unknown>;
      const known = data.known as Array<{ concept: string; mastery: string; treatment: string }>;
      const byConcept = new Map(known.map((k) => [k.concept, k]));
      assert.equal(byConcept.get("角度")?.treatment, "pass");
      assert.equal(byConcept.get("通分")?.treatment, "gap");
    });

    it("C3 全部已知 → 不出题不调 LLM", async () => {
      await primeProfile();
      let called = false;
      const model = createMockModel({ text: PROBE_QUESTIONS, onCallOptions: () => { called = true; } });
      const tools = makeTools(model);
      const r = await tools.probe_concept_mastery.execute!({ concepts: ["角度", "通分"] });
      assert.equal(r.success, true);
      const data = r.data as Record<string, unknown>;
      assert.deepEqual(data.questions, []);
      assert.equal(called, false, "无需出题不应调 LLM");
    });

    it("C4 plan_id：匹配的 prerequisite 置 active（已发卷标记）", async () => {
      const tools = makeTools(createMockModel({ text: PROBE_QUESTIONS }));
      const created = await tools.create_learning_plan.execute!({
        goal: "学习勾股定理",
        overview: { purpose: "测旗杆" },
        prerequisites: [{ id: "直角三角形", concept: "直角三角形" }],
        concepts: [
          { id: "直角三角形", parent_id: null, depends_on: [] },
          { id: "勾股定理", parent_id: null, depends_on: ["直角三角形"] },
        ],
      });
      const planId = (created.data as Record<string, unknown>).plan_id as string;
      await tools.probe_concept_mastery.execute!({ concepts: ["直角三角形"], plan_id: planId });
      const plan = await new LearningPlanService(mapService).getPlan(USER, planId);
      assert.equal(plan!.prerequisites.find((p) => p.concept === "直角三角形")!.status, "active");
    });

    it("C5 LLM 出题失败 → fallback 标记（Agent 降级聊天提问）", async () => {
      const tools = makeTools(createMockModel({ text: "抱歉我无法出题" }));
      const r = await tools.probe_concept_mastery.execute!({ concepts: ["直角三角形"] });
      assert.equal(r.success, true, "出题失败不是工具错误");
      const data = r.data as Record<string, unknown>;
      assert.equal(data.fallback, true);
    });

    it("C6 空 concepts → success:false", async () => {
      const tools = makeTools(createMockModel({ text: PROBE_QUESTIONS }));
      const r = await tools.probe_concept_mastery.execute!({ concepts: [] });
      assert.equal(r.success, false);
    });

    it("probe 摸底卷 parent 跟随 selectedNodeId 学科（science 不挂 math 下）", async () => {
      await mapService.addNode(USER, "root", { id: "science", label: "科学" });
      const photoProbe = JSON.stringify({
        questions: [
          { id: "q1", concept: "光合作用", type: "choice", question: "植物制造养分的过程叫什么？", options: ["呼吸作用", "光合作用", "蒸腾作用", "我不会（还没学过）"], answer: "光合作用" },
        ],
      });
      const tools = createAgentTools(
        USER, TEST_DIR,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        createMockModel({ text: photoProbe }),
        "science", // selectedNodeId：用户当前在科学节点
        { batchJobDeps: { userId: USER, dataDir: TEST_DIR, llmConfig: {} }, loadLearningTools: true },
      );
      const r = await tools.probe_concept_mastery.execute!({ concepts: ["光合作用"] });
      assert.equal(r.success, true);
      const quizId = (r.data as Record<string, unknown>).quiz_node_id as string;
      assert.ok(quizId?.startsWith("science-probe-"), `quiz id 应以 science-probe- 开头，实际 ${quizId}`);
      const node = await mapService.readNode(USER, quizId);
      assert.equal(node.parent, "science");
    });

    it("probe 无 selectedNodeId 时保持旧行为（math 优先兜底）", async () => {
      const tools = makeTools(createMockModel({ text: PROBE_QUESTIONS }));
      const r = await tools.probe_concept_mastery.execute!({ concepts: ["直角三角形"] });
      assert.equal(r.success, true);
      const quizId = (r.data as Record<string, unknown>).quiz_node_id as string;
      assert.ok(quizId?.startsWith("math-probe-"), `默认应保持 math-probe- 前缀，实际 ${quizId}`);
      const node = await mapService.readNode(USER, quizId);
      assert.equal(node.parent, "math");
    });
  });

  describe("D assess_probe_answers", () => {
    it("D1 判定落盘 profile + 返回 per_concept/gap，且 mapDirty", async () => {
      const tools = makeTools(createMockModel({ text: ASSESS_VERDICTS }));
      const r = await tools.assess_probe_answers.execute!({
        subject: "数学",
        submissions: [{ concept: "直角三角形", question: "一个角是90°的三角形叫什么？", user_answer: "等腰三角形" }],
      });
      assert.equal(r.success, true);
      const data = r.data as Record<string, unknown>;
      const gap = data.gap as string[];
      assert.deepEqual(gap, ["直角三角形"]);
      assert.equal(tools.assess_probe_answers.mapDirty, true);
      // profile.json 已带 probe 证据
      const profile = await new ProfileService(mapService, { nowFn: () => NOW })
        .getProfile(USER, { depth: 3, scope: { subject: "数学", topic: "直角三角形" } });
      const raw = await fse.readJson(path.join(TEST_DIR, USER, "profile.json"));
      assert.ok(JSON.stringify(raw).includes('"probe"'), "probe 证据已落盘");
      void profile;
    });

    it("D2 plan_id：mastered 判定 → prerequisite done", async () => {
      const tools = makeTools(createMockModel({
        text: JSON.stringify({ verdicts: [{ concept: "直角三角形", signal: "mastered", note: "答对" }] }),
      }));
      const created = await tools.create_learning_plan.execute!({
        goal: "学习勾股定理",
        overview: { purpose: "测旗杆" },
        prerequisites: [{ id: "直角三角形", concept: "直角三角形" }],
        concepts: [{ id: "勾股定理", parent_id: null, depends_on: [] }],
      });
      const planId = (created.data as Record<string, unknown>).plan_id as string;
      await tools.assess_probe_answers.execute!({
        subject: "数学",
        submissions: [{ concept: "直角三角形", user_answer: "直角三角形" }],
        plan_id: planId,
      });
      const plan = await new LearningPlanService(mapService).getPlan(USER, planId);
      assert.equal(plan!.prerequisites.find((p) => p.concept === "直角三角形")!.status, "done");
    });

    it("D3 LLM 判定失败 → success:false 且不写 profile", async () => {
      const tools = makeTools(createMockModel({ text: "无法判定" }));
      const r = await tools.assess_probe_answers.execute!({
        subject: "数学",
        submissions: [{ concept: "直角三角形", user_answer: "不知道" }],
      });
      assert.equal(r.success, false);
      assert.equal(await fse.pathExists(path.join(TEST_DIR, USER, "profile.json")), false, "不写档案");
    });

    it("D4 缺 subject → success:false", async () => {
      const tools = makeTools(createMockModel({ text: ASSESS_VERDICTS }));
      const r = await tools.assess_probe_answers.execute!({
        submissions: [{ concept: "直角三角形", user_answer: "x" }],
      });
      assert.equal(r.success, false);
    });
  });

  describe("E create_learning_plan", () => {
    it("多个并列物理知识点不能把其中一个错当成整体计划主题", async () => {
      const plans = new LearningPlanService(mapService);
      const tools = makeLearningTools({ userId: USER, dataDir: TEST_DIR, mapService, learningPlanService: plans,
        getSkillSnapshot: () => ({ version: 1, always: "", inherited: [{ name: "physics-station-teaching", instructions: "" }], manifest: [], manifestVersion: "test" }) });
      const result = await tools.create_learning_plan.execute({ goal: "系统学习力的概念与重力", goal_concept: "力的概念", reuse: false,
        concepts: [{ id: "force", name: "力的概念" }, { id: "gravity", name: "重力" }] });
      assert.equal(result.success, false);
      assert.match(result.display ?? "", /共同主题/);
    });
    it("模型用 name 提供概念名时保留中文名称与英文 ID", async () => {
      const tools = makeTools();
      const result = await tools.create_learning_plan.execute({
        goal: "系统学习力学", goal_concept: "力学", reuse: false,
        concepts: [{ id: "force-concept", name: "力的概念", tasks: [{ task_type: "intro", target_concept: "力的概念" }] }],
        prerequisites: [{ id: "mass", name: "质量" }],
      });
      assert.equal(result.success, true);
      const planId = String(result.data?.plan_id);
      const plan = await new LearningPlanService(mapService).getPlan(USER, planId);
      assert.equal(plan?.concepts[0].concept, "力的概念");
      assert.equal(plan?.concepts[0].id, "force-concept");
    });
    it("E1 完整骨架 → probing + next overview + 落盘", async () => {
      const tools = makeTools();
      const r = await tools.create_learning_plan.execute!({
        goal: "学习勾股定理",
        overview: { purpose: "测旗杆高度" },
        prerequisites: [{ id: "角度", concept: "角度" }],
        concepts: [
          { id: "角度", parent_id: null, depends_on: [] },
          { id: "勾股定理", parent_id: null, depends_on: ["角度"] },
        ],
        applications: [{ id: "app-1", title: "实际测量", involves: ["勾股定理"] }],
      });
      assert.equal(r.success, true);
      const data = r.data as Record<string, unknown>;
      assert.equal(data.status, "probing");
      assert.deepEqual(data.next, { phase: "overview" });
      assert.ok(await fse.pathExists(path.join(TEST_DIR, USER, "learning-plan.json")));
    });

    it("E2 同 goal 复用（工具层透传）", async () => {
      const tools = makeTools();
      const first = await tools.create_learning_plan.execute!({ goal: "学习勾股定理" });
      const second = await tools.create_learning_plan.execute!({ goal: "学习勾股定理" });
      const d1 = first.data as Record<string, unknown>;
      const d2 = second.data as Record<string, unknown>;
      assert.equal(d2.plan_id, d1.plan_id);
    });

    it("E3 无骨架仅 goal → 单概念默认三任务 [intro,exercise,quiz]", async () => {
      const tools = makeTools();
      const r = await tools.create_learning_plan.execute!({ goal: "学习勾股定理" });
      assert.equal(r.success, true);
      const planId = (r.data as Record<string, unknown>).plan_id as string;
      const plan = await new LearningPlanService(mapService).getPlan(USER, planId);
      assert.equal(plan!.concepts.length, 1);
      assert.deepEqual(plan!.concepts[0].tasks.map((t) => t.task_type), ["intro", "exercise", "quiz"]);
    });

    it("E4 创建成功 display 带归拢+回填提示（新计划页面挂父节点下、建页回填 node_id）", async () => {
      const tools = makeTools();
      const r = await tools.create_learning_plan.execute!({ goal: "学习勾股定理" });
      assert.equal(r.success, true);
      assert.ok(r.display?.includes("node_id"), `display 应提示回填 node_id，实际: ${r.display}`);
      assert.ok(r.display?.includes("父节点"), `display 应提示父节点归拢，实际: ${r.display}`);
    });

    it("E5 复用成功 display 同样带归拢+回填提示", async () => {
      const tools = makeTools();
      await tools.create_learning_plan.execute!({ goal: "学习勾股定理" });
      const second = await tools.create_learning_plan.execute!({ goal: "学习勾股定理" });
      assert.equal(second.success, true);
      assert.ok(second.display?.includes("node_id"), `复用 display 应提示回填 node_id，实际: ${second.display}`);
    });

    it("E5b 归拢提示区分核心/前置（核心挂 goal 父节点、前置可放别处）", async () => {
      const tools = makeTools();
      const r = await tools.create_learning_plan.execute!({ goal: "学习勾股定理" });
      assert.equal(r.success, true);
      // 核心页归拢到 goal_concept 父节点
      assert.ok(r.display?.includes("goal_concept"), `display 应提 goal_concept 父节点，实际: ${r.display}`);
      assert.ok(
        r.display?.includes("核心") || r.display?.includes("任务"),
        `display 应明确核心概念/任务归拢，实际: ${r.display}`,
      );
      // 前置允许按分类放别处，不必强挂本计划父节点
      assert.ok(r.display?.includes("前置"), `display 应提及前置归置例外，实际: ${r.display}`);
      assert.ok(
        r.display?.includes("不必") || r.display?.includes("其它") || r.display?.includes("其他"),
        `display 应说明前置不必挂本计划父节点下，实际: ${r.display}`,
      );
    });

    it("E6 applications 缺 id（仅 title+involves，LLM 常见形态）→ 归一补 id 后创建成功", async () => {
      const tools = makeTools();
      const r = await tools.create_learning_plan.execute!({
        goal: "学习四边形",
        overview: { purpose: "认识四边形" },
        prerequisites: [{ id: "线段", concept: "线段" }],
        concepts: [
          { id: "线段", parent_id: null, concept: "线段", depends_on: [] },
          { id: "角", parent_id: null, concept: "角", depends_on: ["线段"] },
        ],
        applications: [
          { title: "四边形拼接", involves: ["线段", "角"] },
          { title: "四边形测量", involves: ["角"] },
        ],
      });
      assert.equal(r.success, true, `缺 id 的 applications 应被归一补 id，实际: ${r.display}`);
      const planId = (r.data as Record<string, unknown>).plan_id as string;
      const plan = await new LearningPlanService(mapService).getPlan(USER, planId);
      assert.equal(plan!.applications.length, 2);
      assert.deepEqual(plan!.applications.map((a) => a.id), ["app-1", "app-2"]);
      assert.deepEqual(plan!.applications.map((a) => a.title), ["四边形拼接", "四边形测量"]);
    });

    it("E7 混合显式 id + 缺 id → 自动编号跳过已占用，同批次无重复 id", async () => {
      const tools = makeTools();
      const r = await tools.create_learning_plan.execute!({
        goal: "学习四边形",
        concepts: [
          { id: "线段", parent_id: null, concept: "线段", depends_on: [] },
          { id: "角", parent_id: null, concept: "角", depends_on: ["线段"] },
        ],
        applications: [
          { title: "后补号", involves: ["角"] },
          { id: "app-1", title: "显式号", involves: ["线段"] },
        ],
      });
      assert.equal(r.success, true, `实际: ${r.display}`);
      const planId = (r.data as Record<string, unknown>).plan_id as string;
      const plan = await new LearningPlanService(mapService).getPlan(USER, planId);
      const ids = plan!.applications.map((a) => a.id).sort();
      assert.deepEqual(ids, ["app-1", "app-2"]);
    });

    it("E8 全垃圾 applications（空 title/空串/null）→ success:false 且提示重传", async () => {
      const tools = makeTools();
      const r = await tools.create_learning_plan.execute!({
        goal: "学习四边形",
        applications: ["   ", { foo: 1 }, null],
      });
      assert.equal(r.success, false);
      assert.ok(r.display?.includes("title"), `应提示缺少 title，实际: ${r.display}`);
    });

    it("E9 applications 空数组直传 → 成功建零应用计划（“没给”放行）", async () => {
      const tools = makeTools();
      const r = await tools.create_learning_plan.execute!({
        goal: "学习四边形",
        applications: [],
      });
      assert.equal(r.success, true, `实际: ${r.display}`);
      const planId = (r.data as Record<string, unknown>).plan_id as string;
      const plan = await new LearningPlanService(mapService).getPlan(USER, planId);
      assert.equal(plan!.applications.length, 0);
    });
  });

  describe("F advance_learning_plan", () => {
    it("物理学习计划提示后台建页，不提示执行轮直接 create_node", async () => {
      const plans = new LearningPlanService(mapService);
      const tools = makeLearningTools({ userId: USER, dataDir: TEST_DIR, mapService, learningPlanService: plans,
        getSkillSnapshot: () => ({ version: 1, always: "", inherited: [{ name: "physics-station-teaching", instructions: "精讲" }], manifest: [], manifestVersion: "test" }) });
      const result = await tools.create_learning_plan.execute({ goal: "学习浮力", goal_concept: "浮力" });
      assert.equal(result.success, true);
      assert.doesNotMatch(result.display ?? "", /create_node/);
      assert.match(result.display ?? "", /prebuild/);
    });
    it("物理精讲未激活时不能通过纲要绕过停用设置", async () => {
      const plans = new LearningPlanService(mapService);
      const plan = await plans.createPlan(USER, { goal: "学浮力", goal_concept: "浮力", overview: { purpose: "入门" }, prerequisites: [],
        concepts: [{ id: "buoyancy", concept: "浮力", parent_id: null, depends_on: [], tasks: [{ task_type: "intro", target_concept: "浮力" }] }] } as never);
      const tools = makeLearningTools({ userId: USER, dataDir: TEST_DIR, mapService, learningPlanService: plans,
        getSkillSnapshot: () => ({ version: 1, always: "", inherited: [], manifest: [], manifestVersion: "test" }) });
      const result = await tools.advance_learning_plan.execute({ plan_id: plan.id, action: { type: "prebuild", scope: "first",
        physics_outlines: { buoyancy: { concept: "浮力", children: [
          { id: "buoyancy-origin", title: "产生原因", objective: "理解力", scope: "压力差" },
          { id: "buoyancy-size", title: "浮力大小", objective: "计算力", scope: "排开液体" },
        ] } } } });
      assert.equal(result.success, false);
      assert.match(result.display ?? "", /未激活或已停用/);
      assert.equal((await plans.getPlan(USER, plan.id))?.prebuild, undefined);
    });
    it("F1 start → active；非法转移 → success:false", async () => {
      const tools = makeTools();
      const created = await tools.create_learning_plan.execute!({ goal: "学习勾股定理" });
      const planId = (created.data as Record<string, unknown>).plan_id as string;
      const started = await tools.advance_learning_plan.execute!({ plan_id: planId, action: { type: "start" } });
      assert.equal(started.success, true);
      assert.equal((started.data as Record<string, unknown>).status, "active");
      const bad = await tools.advance_learning_plan.execute!({ plan_id: planId, action: { type: "start" } });
      assert.equal(bad.success, false, "active 再 start 非法");
    });
  });

  describe("G get/list", () => {
    it("G1 get 未命中 success:false；命中返回完整 plan", async () => {
      const tools = makeTools();
      const miss = await tools.get_learning_plan.execute!({ plan_id: "plan-x" });
      assert.equal(miss.success, false);
      const created = await tools.create_learning_plan.execute!({ goal: "学习勾股定理" });
      const planId = (created.data as Record<string, unknown>).plan_id as string;
      const hit = await tools.get_learning_plan.execute!({ plan_id: planId });
      assert.equal(hit.success, true);
      const plan = (hit.data as Record<string, unknown>).plan as { goal: string };
      assert.equal(plan.goal, "学习勾股定理");
    });

    it("G2 list 缺省进行中 + 元数据（get/list readOnly+silent）", async () => {
      const tools = makeTools();
      await tools.create_learning_plan.execute!({ goal: "学习勾股定理" });
      const r = await tools.list_learning_plans.execute!({});
      assert.equal(r.success, true);
      const plans = (r.data as Record<string, unknown>).plans as Array<{ goal: string }>;
      assert.equal(plans.length, 1);
      assert.equal(tools.get_learning_plan.readOnly, true);
      assert.equal(tools.list_learning_plans.silent, true);
    });

    it("C6-85 list display 带 plan id 全串（模型只读 display，缺 id 即编造）", async () => {
      const tools = makeTools();
      const created = await tools.create_learning_plan.execute!({ goal: "学习勾股定理" });
      const planId = (created.data as Record<string, unknown>).plan_id as string;
      const r = await tools.list_learning_plans.execute!({});
      assert.equal(r.success, true);
      assert.ok((r.display ?? "").includes(planId), `display 须含真实 id 可照抄，实际：${r.display}`);
    });
  });

  // ==========================================================================
  // REVIEW（怀疑评审增量）——陌生人视角逐维度找茬；预期红 = 实现缺陷需修，
  // 预期绿 = 守护回归（防止后续改动破坏当前正确行为）。
  // ==========================================================================
  describe("REVIEW 怀疑评审回归", () => {
    // ---- 1. 边界 -----------------------------------------------------------
    it("REVIEW: R1-1 probe concepts 全空白 → success:false（不得谎报\"已生成 0 题\"）", async () => {
      const tools = makeTools(createMockModel({ text: PROBE_QUESTIONS }));
      const r = await tools.probe_concept_mastery.execute!({ concepts: [" ", "  ", ""] });
      assert.equal(r.success, false, "全空白概念等价于空数组，应报参数错误");
    });

    it("REVIEW: R1-2 probe 概念先 trim 去重再出题（重复概念 prompt 只出现一次）", async () => {
      let captured = "";
      const model = createMockModel({
        text: PROBE_QUESTIONS,
        onCallOptions: (o) => { captured = JSON.stringify(o); },
      });
      const tools = makeTools(model);
      const r = await tools.probe_concept_mastery.execute!({
        concepts: ["直角三角形", "直角三角形", " 直角三角形 "],
      });
      assert.equal(r.success, true);
      assert.equal(
        captured.split("直角三角形").length - 1, 1,
        "重复/空白变体归一后概念列表只出现一次",
      );
    });

    it("REVIEW: R1-3 assess submissions 全空白/缺字段 → success:false（不得谎报\"画像已更新\"）", async () => {
      const tools = makeTools(createMockModel({ text: ASSESS_VERDICTS }));
      const blank = await tools.assess_probe_answers.execute!({
        subject: "数学",
        submissions: [{ concept: "直角三角形", user_answer: "   " }],
      });
      assert.equal(blank.success, false, "答案全空白时不得静默成功");
      const noConcept = await tools.assess_probe_answers.execute!({
        subject: "数学",
        submissions: [{ user_answer: "等腰三角形" }],
      });
      assert.equal(noConcept.success, false, "缺 concept 字段应报参数错误而非 TypeError");
    });

    it("REVIEW: R1-4 LLM 返回空 questions 数组 → fallback=true（引导聊天提问而非\"0 题已生成\"）", async () => {
      const tools = makeTools(createMockModel({ text: JSON.stringify({ questions: [] }) }));
      const r = await tools.probe_concept_mastery.execute!({ concepts: ["直角三角形"] });
      assert.equal(r.success, true, "出题退化不是工具错误");
      assert.equal((r.data as Record<string, unknown>).fallback, true, "空问卷无诊断价值，应视为 fallback");
    });

    it("REVIEW: R1-5 helper 级：出题超量截 6 + 概念不在请求集剔除", async () => {
      const overflow = JSON.stringify({
        questions: [
          ...Array.from({ length: 7 }, (_, i) => ({ concept: "直角三角形", type: "judge" as const, question: `Q${i}`, options: null })),
          { concept: "无关概念", type: "judge" as const, question: "X", options: null },
        ],
      });
      const r = await generateProbeQuestions(["直角三角形"], {} as LLMConfig, {
        modelOverride: createMockModel({ text: overflow }),
      });
      assert.equal(r.isFallback, false);
      assert.equal(r.questions.length, 6, "总量截断至 MAX_PROBE_QUESTIONS");
      assert.ok(r.questions.every((q) => q.concept === "直角三角形"), "请求集外概念剔除");
      assert.deepEqual(r.questions.map((q) => q.id), ["q1", "q2", "q3", "q4", "q5", "q6"], "id 过滤后重排");
    });

    it("REVIEW: R1-6 判定覆盖不全时暴露 missing（LLM 漏判概念不静默丢失）", async () => {
      const tools = makeTools(createMockModel({
        text: JSON.stringify({ verdicts: [{ concept: "直角三角形", signal: "mastered", note: "答对" }] }),
      }));
      const r = await tools.assess_probe_answers.execute!({
        subject: "数学",
        submissions: [
          { concept: "直角三角形", user_answer: "直角三角形" },
          { concept: "角度", user_answer: "30度" },
        ],
      });
      assert.equal(r.success, true, "部分判定仍算成功（已写入部分画像）");
      const data = r.data as Record<string, unknown>;
      assert.deepEqual(data.missing, ["角度"], "漏判概念应在 missing 中暴露给 Agent 补问");
    });

    // ---- 2. 异常路径 --------------------------------------------------------
    it("REVIEW: R2-1 LLM 半截 JSON（判定）→ success:false 且不写档案", async () => {
      const cases = [
        '{"verdicts": [{"concept": "直角三角形", "signal": "mastered"',
        '{"verdicts": [{"concept": "直角三角形", "signal": "mastered"}',
      ];
      for (const text of cases) {
        const tools = makeTools(createMockModel({ text }));
        const r = await tools.assess_probe_answers.execute!({
          subject: "数学",
          submissions: [{ concept: "直角三角形", user_answer: "直角三角形" }],
        });
        assert.equal(r.success, false, `半截 JSON 应判失败: ${text}`);
        assert.equal(
          await fse.pathExists(path.join(TEST_DIR, USER, "profile.json")), false,
          "判定失败不写档案",
        );
      }
    });

    it("REVIEW: R2-2 learningPlanService 缺失（直调 makeLearningTools）→ 优雅 error 而非抛异常", async () => {
      // 装配点 createAgentTools 总是注入 learningPlanService，但 makeLearningTools 是导出函数，
      // 直接注入 partial ctx 的调用方（未来路由/测试）不应遭遇未捕获 TypeError
      const tools = makeLearningTools({ userId: USER, dataDir: TEST_DIR, mapService });
      const created = await tools.create_learning_plan.execute!({ goal: "学习勾股定理" });
      assert.equal(created.success, false);
      const advanced = await tools.advance_learning_plan.execute!({ plan_id: "p", action: { type: "start" } });
      assert.equal(advanced.success, false);
      const got = await tools.get_learning_plan.execute!({ plan_id: "p" });
      assert.equal(got.success, false, "get 无 try/catch 时此处会抛 TypeError");
      const listed = await tools.list_learning_plans.execute!({});
      assert.equal(listed.success, false, "list 无 try/catch 时此处会抛 TypeError");
      // probe 不带 plan_id 不触计划服务：应正常降级（fallback 出题失败提示）
      const probed = await tools.probe_concept_mastery.execute!({ concepts: ["直角三角形"] });
      assert.equal(probed.success, true);
      const assessed = await tools.assess_probe_answers.execute!({
        subject: "数学",
        submissions: [{ concept: "直角三角形", user_answer: "x" }],
      });
      assert.equal(assessed.success, false, "无 llmConfig 的 assess 应报 error");
    });

    it("REVIEW: R2-3 assess 的 plan 回写失败（终态锁定）不阻塞画像记录", async () => {
      const tools = makeTools(createMockModel({
        text: JSON.stringify({ verdicts: [{ concept: "直角三角形", signal: "mastered", note: "答对" }] }),
      }));
      const created = await tools.create_learning_plan.execute!({
        goal: "学习勾股定理",
        prerequisites: [{ id: "直角三角形", concept: "直角三角形" }],
        concepts: [{ id: "勾股定理", parent_id: null, depends_on: [] }],
      });
      const planId = (created.data as Record<string, unknown>).plan_id as string;
      await tools.advance_learning_plan.execute!({ plan_id: planId, action: { type: "start" } });
      // 无任务概念 task_done 直接 done → 全概念完成 → 自动 completed（advancePlan 进入终态锁定）
      await tools.advance_learning_plan.execute!({ plan_id: planId, action: { type: "task_done", concept_id: "勾股定理" } });
      const r = await tools.assess_probe_answers.execute!({
        subject: "数学",
        submissions: [{ concept: "直角三角形", user_answer: "直角三角形" }],
        plan_id: planId,
      });
      assert.equal(r.success, true, "终态 plan 的回写失败不应让 assess 整体失败");
      assert.ok(await fse.pathExists(path.join(TEST_DIR, USER, "profile.json")), "画像仍应落盘");
    });

    // ---- 3. 类型安全（as never 透传点） -------------------------------------
    it("REVIEW: R3-1 create 骨架全垃圾条目（无 concept/id）→ 回退默认单概念三任务", async () => {
      const tools = makeTools();
      const r = await tools.create_learning_plan.execute!({
        goal: "学习勾股定理",
        concepts: [
          { parent_id: null, depends_on: [] },
          { concept: "  ", parent_id: null, depends_on: [] },
        ],
      });
      assert.equal(r.success, true, "垃圾条目剔除后按\"未传骨架\"处理");
      const planId = (r.data as Record<string, unknown>).plan_id as string;
      const plan = await new LearningPlanService(mapService).getPlan(USER, planId);
      assert.equal(plan!.concepts.length, 1, "不得产生空名概念条目");
      assert.equal(plan!.concepts[0].concept, "勾股定理", "默认概念 = 剥离动词前缀的目标概念");
      assert.deepEqual(plan!.concepts[0].tasks.map((t) => t.task_type), ["intro", "exercise", "quiz"]);
    });

    it("图外建计划排除明确非必需的经验，不能凭 done 免测真实前置", async (t) => {
      const graphDir = path.join(TEST_DIR, "old-graph");
      await fse.outputFile(path.join(graphDir, "math", "old.yaml"), "version: 1\nnodes: []\nedges: []\n");
      const previous = process.env.BUILTIN_KNOWLEDGE_USER_DIR;
      process.env.BUILTIN_KNOWLEDGE_USER_DIR = graphDir;
      t.after(() => {
        if (previous === undefined) delete process.env.BUILTIN_KNOWLEDGE_USER_DIR;
        else process.env.BUILTIN_KNOWLEDGE_USER_DIR = previous;
      });
      const result = await makeTools().create_learning_plan.execute!({
        goal: "学习加减消元法", goal_concept: "加减消元法",
        prerequisites: [
          { concept: "等式的基本性质" },
          { concept: "整式的加减", status: "done" },
          { concept: "一元一次方程", status: "done", reason: "用户自述已会，仍是必需前置" },
          { concept: "代入消元法", status: "done", reason: "已有经验，非必需" },
          { concept: "图像法", required: false },
        ],
      });
      assert.equal(result.success, true, result.display);
      const plans = new LearningPlanService(mapService);
      const [summary] = await plans.listPlans(USER);
      assert.ok(summary);
      const plan = await plans.getPlan(USER, summary.id);
      assert.deepEqual(plan?.prerequisites.map(p => [p.concept, p.status]), [
        ["等式的基本性质", "pending"], ["整式的加减", "pending"], ["一元一次方程", "pending"],
      ]);
    });

    it("模型的非必需标记不能移除图上的直接前置，已会的并列方法也不会进清单", async () => {
      const result = await makeTools().create_learning_plan.execute!({
        goal: "学习加减消元法", goal_concept: "加减消元法",
        prerequisites: [
          { concept: "一元一次方程解法", required: false, status: "done" },
          { concept: "代入消元法", status: "done", reason: "用户已会，不是必要前置" },
        ],
      });
      assert.equal(result.success, true, result.display);
      const plans = new LearningPlanService(mapService);
      const [summary] = await plans.listPlans(USER);
      assert.ok(summary);
      const plan = await plans.getPlan(USER, summary.id);
      assert.deepEqual(plan?.prerequisites.map(p => [p.concept, p.status]), [["一元一次方程解法", "pending"]]);
    });

    it("REVIEW: R3-2 create 概念/前置为纯字符串变体 → 归一为对象条目", async () => {
      const tools = makeTools();
      const r = await tools.create_learning_plan.execute!({
        goal: "学习勾股定理",
        prerequisites: ["直角三角形"],
        concepts: ["勾股定理"],
      });
      assert.equal(r.success, true);
      const planId = (r.data as Record<string, unknown>).plan_id as string;
      const plan = await new LearningPlanService(mapService).getPlan(USER, planId);
      // 2026-10-03 隐式前置探测：`createPlan` 会用内置图并集补全前置（图的前置在前）。
      // 故不再断言"第一条就是直角三角形"，改为断言**传入的前置被保留**（归一未丢条目）。
      const prereqNames = plan!.prerequisites.map((p) => p.concept);
      assert.ok(
        prereqNames.includes("直角三角形"),
        `传入的前置「直角三角形」应被保留（归一不丢条目），实际=[${prereqNames.join("、")}]`,
      );
      assert.equal(plan!.concepts[0]?.concept, "勾股定理");
    });

    it("create 骨架条目缺 parent_id/depends_on/tasks → 归一兜底成功（修复原报错循环）", async () => {
      // 线上 trace 实锤：LLM 从 decompose 骨架复制条目时常漏 parent_id / depends_on，
      // 旧实现连报 "c.depends_on is not iterable" 与 zod parent_id Required，重试几轮才成功
      const tools = makeTools();
      const r = await tools.create_learning_plan.execute!({
        goal: "学习光的反射",
        concepts: [
          { id: "光的直线传播", concept: "光的直线传播" },
          { id: "光的反射", concept: "光的反射", depends_on: ["光的直线传播"] },
        ],
      });
      assert.equal(r.success, true, `残缺骨架应归一兜底而非报错：${r.display ?? ""}`);
      const planId = (r.data as Record<string, unknown>).plan_id as string;
      const plan = await new LearningPlanService(mapService).getPlan(USER, planId);
      assert.equal(plan!.concepts.length, 2);
      for (const c of plan!.concepts) {
        assert.equal(c.parent_id, null, `概念 ${c.id} 缺 parent_id 应补 null`);
        assert.ok(Array.isArray(c.depends_on), `概念 ${c.id} depends_on 应为数组`);
      }
      assert.deepEqual(plan!.concepts[0].depends_on, []);
    });

    it("REVIEW: R3-3 advance 未知 action.type → success:false（不得静默 no-op 成功）", async () => {
      const tools = makeTools();
      const created = await tools.create_learning_plan.execute!({ goal: "学习勾股定理" });
      const planId = (created.data as Record<string, unknown>).plan_id as string;
      const r = await tools.advance_learning_plan.execute!({ plan_id: planId, action: { type: "task-done" } });
      assert.equal(r.success, false, "service switch 无 default 会静默吞掉未知 action");
    });

    it("REVIEW: R3-4 advance set_prerequisite_status 缺 status → 明确报错", async () => {
      const tools = makeTools();
      const created = await tools.create_learning_plan.execute!({
        goal: "学习勾股定理",
        prerequisites: [{ id: "直角三角形", concept: "直角三角形" }],
      });
      const planId = (created.data as Record<string, unknown>).plan_id as string;
      const r = await tools.advance_learning_plan.execute!({
        plan_id: planId,
        action: { type: "set_prerequisite_status", prerequisite_id: "直角三角形" },
      });
      assert.equal(r.success, false);
      assert.ok(r.display?.includes("status"), "错误信息应指出缺 status 而非 zod 路径墙");
    });

    it("REVIEW: R3-5 list status 含非法值 → success:false（不得静默返回空列表）", async () => {
      const tools = makeTools();
      await tools.create_learning_plan.execute!({ goal: "学习勾股定理" });
      const r = await tools.list_learning_plans.execute!({ status: ["in_progress"] });
      assert.equal(r.success, false, "幻觉 status 值应报错让 LLM 自纠，而非返回空列表");
    });

    it("REVIEW: R3-6 create applications 垃圾条目被工具层显式拒绝（输入非空但归一后全空 → 报错重传，不走 zod）", async () => {
      const tools = makeTools();
      const r = await tools.create_learning_plan.execute!({
        goal: "学习勾股定理",
        applications: [{ foo: 1 }],
      });
      assert.equal(r.success, false);
    });

    // ---- 4. 状态/语义 --------------------------------------------------------
    it("REVIEW: R4-1 probe 不把已 done 的前置条目回退为 active", async () => {
      const tools = makeTools(createMockModel({ text: PROBE_QUESTIONS }));
      const created = await tools.create_learning_plan.execute!({
        goal: "学习勾股定理",
        prerequisites: [{ id: "直角三角形", concept: "直角三角形" }],
        concepts: [{ id: "勾股定理", parent_id: null, depends_on: [] }],
      });
      const planId = (created.data as Record<string, unknown>).plan_id as string;
      await tools.advance_learning_plan.execute!({
        plan_id: planId,
        action: { type: "set_prerequisite_status", prerequisite_id: "直角三角形", status: "done" },
      });
      // 画像无该概念记录（未 primeProfile）→ probe 会重新出题；但已 done 的条目不得回退
      await tools.probe_concept_mastery.execute!({ concepts: ["直角三角形"], plan_id: planId });
      const plan = await new LearningPlanService(mapService).getPlan(USER, planId);
      assert.equal(
        plan!.prerequisites.find((p) => p.concept === "直角三角形")!.status, "done",
        "重新发卷只应标记 pending 条目，done/skipped 不回退",
      );
    });

    it("REVIEW: R4-2 create 复用已有进度时 progress.done_concepts 反映真实值（不得恒 0）", async () => {
      const tools = makeTools();
      const skeleton = {
        goal: "学习勾股定理",
        concepts: [
          { id: "角度", parent_id: null, depends_on: [] },
          { id: "勾股定理", parent_id: null, depends_on: ["角度"] },
        ],
      };
      const first = await tools.create_learning_plan.execute!(skeleton);
      const planId = (first.data as Record<string, unknown>).plan_id as string;
      await tools.advance_learning_plan.execute!({ plan_id: planId, action: { type: "start" } });
      await tools.advance_learning_plan.execute!({ plan_id: planId, action: { type: "task_done", concept_id: "角度" } });
      const second = await tools.create_learning_plan.execute!(skeleton);
      const d2 = second.data as Record<string, unknown>;
      assert.equal(d2.plan_id, planId, "同 goal 进行中复用同一 plan");
      const progress = d2.progress as { done_concepts: number; total_concepts: number };
      assert.equal(progress.done_concepts, 1, "mergeConceptProgress 保留 done 进度，工具层不得报 0");
      assert.equal(progress.total_concepts, 2);
    });

    it("REVIEW: R4-3 assess 仅 mastered 置 done；weak 前置保持 pending", async () => {
      const tools = makeTools(createMockModel({
        text: JSON.stringify({ verdicts: [{ concept: "直角三角形", signal: "weak", note: "答错" }] }),
      }));
      const created = await tools.create_learning_plan.execute!({
        goal: "学习勾股定理",
        prerequisites: [{ id: "直角三角形", concept: "直角三角形" }],
        concepts: [{ id: "勾股定理", parent_id: null, depends_on: [] }],
      });
      const planId = (created.data as Record<string, unknown>).plan_id as string;
      await tools.assess_probe_answers.execute!({
        subject: "数学",
        submissions: [{ concept: "直角三角形", user_answer: "等腰三角形" }],
        plan_id: planId,
      });
      const plan = await new LearningPlanService(mapService).getPlan(USER, planId);
      assert.equal(plan!.prerequisites.find((p) => p.concept === "直角三角形")!.status, "pending");
    });

    // ---- 5. 并发/时序 --------------------------------------------------------
    it("REVIEW: R5-1 同 turn 链路 decompose→create→probe→assess（共享 service 实例串行一致）", async () => {
      const model = createMockModel({
        multiRound: [
          { text: VALID_DECOMPOSE },
          { text: PROBE_QUESTIONS },
          { text: JSON.stringify({ verdicts: [{ concept: "直角三角形", signal: "mastered", note: "答对" }] }) },
        ],
      });
      const tools = makeTools(model);
      const de = await tools.decompose_learning_goal.execute!({ goal: "学习勾股定理" });
      assert.equal(de.success, true);
      const deData = de.data as Record<string, unknown>;
      const cr = await tools.create_learning_plan.execute!({
        goal: "学习勾股定理",
        goal_concept: "勾股定理",
        overview: deData.overview,
        prerequisites: deData.prerequisites,
        concepts: deData.concepts,
        applications: deData.applications,
      });
      assert.equal(cr.success, true);
      const planId = (cr.data as Record<string, unknown>).plan_id as string;
      const pr = await tools.probe_concept_mastery.execute!({ concepts: ["角度", "直角三角形"], plan_id: planId });
      assert.equal(pr.success, true);
      const asr = await tools.assess_probe_answers.execute!({
        subject: "数学",
        submissions: [{ concept: "直角三角形", user_answer: "直角三角形" }],
        plan_id: planId,
      });
      assert.equal(asr.success, true);
      const plan = await new LearningPlanService(mapService).getPlan(USER, planId);
      assert.equal(
        plan!.prerequisites.find((p) => p.concept === "直角三角形")!.status, "done",
        "probe 发卷置 active → assess mastered 置 done，同一 service 实例读写序列一致",
      );
      const raw = await fse.readJson(path.join(TEST_DIR, USER, "profile.json"));
      assert.ok(JSON.stringify(raw).includes('"probe"'), "画像含 probe 证据");
    });

    it("REVIEW: R5-2 abortSignal 透传至 learning LLM 调用（probe 出题）", async () => {
      const ac = new AbortController();
      let seen: unknown;
      const model = createMockModel({
        text: PROBE_QUESTIONS,
        onCallOptions: (o) => { seen = (o as Record<string, unknown>).abortSignal; },
      });
      const tools = createAgentTools(
        USER, TEST_DIR,
        undefined, undefined, undefined, undefined, undefined,
        ac.signal,
        undefined, undefined, model,
        undefined, // selectedNodeId
        { batchJobDeps: { userId: USER, dataDir: TEST_DIR, llmConfig: {} }, loadLearningTools: true },
      );
      const r = await tools.probe_concept_mastery.execute!({ concepts: ["直角三角形"] });
      assert.equal(r.success, true);
      assert.ok(seen instanceof AbortSignal, "abortSignal 应透传到 provider doStream options");
    });

    // ---- 6. 一致性 -----------------------------------------------------------
    it("REVIEW: R6-1 七工具元数据约定（description/inputSchema/readOnly/silent/mapDirty）", () => {
      const tools = makeTools();
      for (const name of LEARNING_TOOL_NAMES) {
        assert.ok(tools[name].description.length > 10, `${name} description 缺失或过短（LLM 无法正确选工具）`);
        assert.ok(tools[name].inputSchema, `${name} inputSchema 缺失`);
      }
      // 只读组（不写任何文件）
      assert.equal(tools.decompose_learning_goal.readOnly, true);
      assert.equal(tools.get_learning_plan.readOnly, true);
      assert.equal(tools.list_learning_plans.readOnly, true);
      // 静默组（前端不展示 tool_call 事件）
      assert.equal(tools.get_learning_plan.silent, true);
      assert.equal(tools.list_learning_plans.silent, true);
      // 画像写入组（与 evaluate_quiz_answers 的 mapDirty 约定一致）
      assert.equal(tools.assess_probe_answers.mapDirty, true);
      // 写 learning-plan.json 的工具不得标 readOnly
      assert.ok(!tools.probe_concept_mastery.readOnly, "probe 带 plan_id 会写 learning-plan.json");
      assert.ok(!tools.create_learning_plan.readOnly);
      assert.ok(!tools.advance_learning_plan.readOnly);
    });

    it("REVIEW: R6-2 plan_id 指向不存在的 plan：probe/assess 均不因此失败", async () => {
      const tools = makeTools(createMockModel({
        multiRound: [
          { text: PROBE_QUESTIONS },
          { text: JSON.stringify({ verdicts: [{ concept: "直角三角形", signal: "mastered", note: "答对" }] }) },
        ],
      }));
      const probed = await tools.probe_concept_mastery.execute!({ concepts: ["直角三角形"], plan_id: "plan-nope" });
      assert.equal(probed.success, true, "plan 不存在不阻塞出题");
      const assessed = await tools.assess_probe_answers.execute!({
        subject: "数学",
        submissions: [{ concept: "直角三角形", user_answer: "直角三角形" }],
        plan_id: "plan-nope",
      });
      assert.equal(assessed.success, true, "plan 不存在不阻塞画像记录");
    });
  });
});

describe("learning-tools prebuild 动作（S3）", () => {
  const NOW_PRE = "2026-09-08T12:00:00.000Z";
  let preMapService: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    preMapService = new MapService(TEST_DIR);
    await preMapService.initUser(USER, [{ id: "math", label: "数学" }]);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  async function makePlanWithConcepts(learningPlanService: LearningPlanService): Promise<string> {
    const plan = await learningPlanService.createPlan(USER, {
      goal: "学习直角三角形",
      goal_concept: "直角三角形",
      overview: { purpose: "入门", status: "pending" },
      prerequisites: [],
      concepts: [
        { id: "c-angle", parent_id: null, concept: "角度", depends_on: [], tasks: [{ task_type: "intro", target_concept: "角度" }, { task_type: "quiz", target_concept: "角度" }] },
        { id: "c-right", parent_id: null, concept: "直角三角形", depends_on: ["c-angle"], tasks: [{ task_type: "intro", target_concept: "直角三角形" }] },
      ] as never,
      applications: [],
    });
    return plan.id;
  }

  it("prebuild full 启动成功：后台触发+计划挂批次", async () => {
    const learningPlanService = new LearningPlanService(preMapService, { nowFn: () => NOW_PRE });
    const planId = await makePlanWithConcepts(learningPlanService);
    let ran = "";
    const tools = makeLearningTools({
      userId: USER,
      dataDir: TEST_DIR,
      mapService: preMapService,
      learningPlanService,
      prebuildRunner: (input) => { ran = input.batchId; },
    } as never);
    const res = await tools.advance_learning_plan.execute({
      plan_id: planId,
      action: { type: "prebuild", scope: "full", slugs: { "角度": "angle", "直角三角形": "right-triangle" } },
    } as never);
    assert.equal(res.success, true);
    assert.ok(String(res.display).includes("3 页"), `display 应报页数，实际：${res.display}`);
    assert.ok(ran.length > 0, "后台执行器应被触发");
    const reread = await learningPlanService.getPlan(USER, planId);
    assert.equal(reread?.prebuild?.batch_id, ran);
    assert.equal(reread?.prebuild?.scope, "full");
  });

  it("prebuild scope 非法时报错让先确认", async () => {
    const learningPlanService = new LearningPlanService(preMapService, { nowFn: () => NOW_PRE });
    const planId = await makePlanWithConcepts(learningPlanService);
    const tools = makeLearningTools({
      userId: USER,
      dataDir: TEST_DIR,
      mapService: preMapService,
      learningPlanService,
      prebuildRunner: () => {},
    } as never);
    const res = await tools.advance_learning_plan.execute({
      plan_id: planId,
      action: { type: "prebuild", scope: "half" },
    } as never);
    assert.equal(res.success, false);
    assert.ok(String(res.display).includes("确认"), `应提示先确认，实际：${res.display}`);
  });

  it("prebuild 缺 scope 时报缺少必要参数", async () => {
    const learningPlanService = new LearningPlanService(preMapService, { nowFn: () => NOW_PRE });
    const planId = await makePlanWithConcepts(learningPlanService);
    const tools = makeLearningTools({
      userId: USER,
      dataDir: TEST_DIR,
      mapService: preMapService,
      learningPlanService,
      prebuildRunner: () => {},
    } as never);
    const res = await tools.advance_learning_plan.execute({
      plan_id: planId,
      action: { type: "prebuild" },
    } as never);
    assert.equal(res.success, false);
    assert.ok(String(res.display).includes("缺少必要参数"), `实际：${res.display}`);
  });
});
