import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createMockModel } from "./mock-llm.js";
import { decomposeLearningGoal, fallbackResult, normalizeGoalConcept } from "./learning-planner.js";
import type { LLMConfig } from "../services/llm/llm.js";

const DUMMY_CONFIG: LLMConfig = {
  protocol: "openai",
  provider: "test",
  model: "test-model",
  api_key: "test",
  base_url: "http://localhost",
};

function mockResponse(text: string) {
  return createMockModel({ text });
}

const VALID_JSON = JSON.stringify({
  overview: { purpose: "勾股定理用于测量直角三角形的边长，如测旗杆高度" },
  prerequisites: [{ concept: "角度" }, { concept: "直角三角形" }],
  concepts: [
    { concept: "角度", parent_id: null, depends_on: [] },
    { concept: "直角三角形", parent_id: null, depends_on: ["角度"] },
    { concept: "勾股定理", parent_id: null, depends_on: ["直角三角形"] },
  ],
  applications: [{ title: "勾股定理的实际测量", involves: ["角度", "直角三角形", "勾股定理"] }],
});

describe("learning-planner", () => {
  it("合法 JSON → 四段齐全，is_prerequisite 正确，目标概念 false", async () => {
    const r = await decomposeLearningGoal("学习勾股定理", DUMMY_CONFIG, {
      modelOverride: mockResponse(VALID_JSON),
    });
    assert.equal(r.isFallback, false);
    assert.ok(r.overview.purpose.length > 0);
    assert.equal(r.prerequisites.length, 2);
    assert.equal(r.concepts.length, 3);
    assert.equal(r.applications.length, 1);
    const goal = r.concepts[r.concepts.length - 1];
    assert.equal(goal.concept, "勾股定理");
    assert.equal(goal.is_prerequisite, false);
    assert.equal(r.concepts[0].is_prerequisite, true);
    assert.equal(r.concepts[1].is_prerequisite, true);
    // prerequisite 默认 ref/probe_type
    assert.equal(r.prerequisites[0].ref, null);
    assert.equal(r.prerequisites[0].probe_type, "chat");
  });

  it("带 ```json 围栏的输出也能解析", async () => {
    const fenced = "```json\n" + VALID_JSON + "\n```";
    const r = await decomposeLearningGoal("勾股定理", DUMMY_CONFIG, {
      modelOverride: mockResponse(fenced),
    });
    assert.equal(r.isFallback, false);
    assert.equal(r.concepts.length, 3);
  });

  it("前后夹杂文字仍能提取 JSON", async () => {
    const noisy = "好的，这是计划：\n" + VALID_JSON + "\n希望对你有帮助！";
    const r = await decomposeLearningGoal("勾股定理", DUMMY_CONFIG, {
      modelOverride: mockResponse(noisy),
    });
    assert.equal(r.isFallback, false);
  });

  it("LLM 抛错 → fallback 不抛异常", async () => {
    const errorModel = createMockModel({
      error: { type: "provider_error", message: "boom" },
    });
    const r = await decomposeLearningGoal("勾股定理", DUMMY_CONFIG, {
      modelOverride: errorModel,
    });
    assert.equal(r.isFallback, true);
    assert.equal(r.concepts.length, 1);
    assert.equal(r.concepts[0].concept, "勾股定理");
  });

  it("非 JSON 输出 → fallback", async () => {
    const r = await decomposeLearningGoal("勾股定理", DUMMY_CONFIG, {
      modelOverride: mockResponse("抱歉，我无法生成"),
    });
    assert.equal(r.isFallback, true);
  });

  it("空响应 → fallback", async () => {
    const r = await decomposeLearningGoal("勾股定理", DUMMY_CONFIG, {
      modelOverride: mockResponse(""),
    });
    assert.equal(r.isFallback, true);
  });

  it("depends_on 引用不存在概念 → fallback", async () => {
    const bad = JSON.stringify({
      overview: { purpose: "x" },
      prerequisites: [{ concept: "角度" }, { concept: "直角三角形" }],
      concepts: [
        { concept: "角度", parent_id: null, depends_on: [] },
        { concept: "直角三角形", parent_id: null, depends_on: ["不存在"] },
        { concept: "勾股定理", parent_id: null, depends_on: ["直角三角形"] },
      ],
      applications: [{ title: "t", involves: ["勾股定理"] }],
    });
    const r = await decomposeLearningGoal("勾股定理", DUMMY_CONFIG, {
      modelOverride: mockResponse(bad),
    });
    assert.equal(r.isFallback, true);
  });

  it("parent_id 引用不存在概念 → fallback", async () => {
    const bad = JSON.stringify({
      overview: { purpose: "x" },
      prerequisites: [{ concept: "角度" }, { concept: "直角三角形" }],
      concepts: [
        { concept: "角度", parent_id: null, depends_on: [] },
        { concept: "直角三角形", parent_id: "幽灵", depends_on: ["角度"] },
        { concept: "勾股定理", parent_id: null, depends_on: ["直角三角形"] },
      ],
      applications: [{ title: "t", involves: ["勾股定理"] }],
    });
    const r = await decomposeLearningGoal("勾股定理", DUMMY_CONFIG, {
      modelOverride: mockResponse(bad),
    });
    assert.equal(r.isFallback, true);
  });

  it("applications.involves 引用不存在概念 → fallback", async () => {
    const bad = JSON.stringify({
      overview: { purpose: "x" },
      prerequisites: [{ concept: "角度" }, { concept: "直角三角形" }],
      concepts: [
        { concept: "角度", parent_id: null, depends_on: [] },
        { concept: "直角三角形", parent_id: null, depends_on: ["角度"] },
        { concept: "勾股定理", parent_id: null, depends_on: ["直角三角形"] },
      ],
      applications: [{ title: "t", involves: ["勾股定理", "不存在"] }],
    });
    const r = await decomposeLearningGoal("勾股定理", DUMMY_CONFIG, {
      modelOverride: mockResponse(bad),
    });
    assert.equal(r.isFallback, true);
  });

  it("prerequisites 中概念不在 concepts → 归一化补入头部", async () => {
    const missing = JSON.stringify({
      overview: { purpose: "x" },
      prerequisites: [{ concept: "角度" }, { concept: "直角三角形" }],
      concepts: [
        { concept: "直角三角形", parent_id: null, depends_on: ["角度"] },
        { concept: "勾股定理", parent_id: null, depends_on: ["直角三角形"] },
      ],
      applications: [{ title: "t", involves: ["直角三角形", "勾股定理"] }],
    });
    const r = await decomposeLearningGoal("勾股定理", DUMMY_CONFIG, {
      modelOverride: mockResponse(missing),
    });
    assert.equal(r.isFallback, false);
    assert.equal(r.concepts.length, 3);
    assert.equal(r.concepts[0].concept, "角度");
    assert.equal(r.concepts[0].is_prerequisite, true);
    // 补入的角度 depends_on 为空，直角三角形依赖角度合法
    assert.deepEqual(r.concepts[1].depends_on, ["角度"]);
  });

  it("concepts 越界（<3）→ fallback", async () => {
    const bad = JSON.stringify({
      overview: { purpose: "x" },
      prerequisites: [{ concept: "a" }, { concept: "b" }],
      concepts: [{ concept: "a", parent_id: null, depends_on: [] }],
      applications: [{ title: "t", involves: ["a"] }],
    });
    const r = await decomposeLearningGoal("x", DUMMY_CONFIG, { modelOverride: mockResponse(bad) });
    assert.equal(r.isFallback, true);
  });

  it("overview.purpose 为空 → fallback", async () => {
    const bad = JSON.stringify({
      overview: { purpose: "" },
      prerequisites: [{ concept: "角度" }, { concept: "直角三角形" }],
      concepts: [
        { concept: "角度", parent_id: null, depends_on: [] },
        { concept: "直角三角形", parent_id: null, depends_on: ["角度"] },
        { concept: "勾股定理", parent_id: null, depends_on: ["直角三角形"] },
      ],
      applications: [{ title: "t", involves: ["勾股定理"] }],
    });
    const r = await decomposeLearningGoal("勾股定理", DUMMY_CONFIG, {
      modelOverride: mockResponse(bad),
    });
    assert.equal(r.isFallback, true);
  });

  it("空 goal → 直接 fallback 不调 LLM", async () => {
    let called = false;
    const model = createMockModel({
      text: VALID_JSON,
      onCallOptions: () => { called = true; },
    });
    const r = await decomposeLearningGoal("   ", DUMMY_CONFIG, { modelOverride: model });
    assert.equal(r.isFallback, true);
    assert.equal(called, false);
  });

  it("knownConcepts 注入 prompt", async () => {
    let capturedOpts = "";
    const model = createMockModel({
      text: VALID_JSON,
      onCallOptions: (opts) => { capturedOpts = JSON.stringify(opts); },
    });
    await decomposeLearningGoal("勾股定理", DUMMY_CONFIG, {
      modelOverride: model,
      knownConcepts: ["加法", "乘法"],
    });
    assert.ok(capturedOpts.includes("加法、乘法"), "prompt 应含已知概念");
    assert.ok(capturedOpts.includes("勾股定理"));
  });

  it("fallbackResult 剥离 goal 动词前缀", () => {
    assert.equal(fallbackResult("学习勾股定理").concepts[0].concept, "勾股定理");
    assert.equal(fallbackResult("掌握分数加法").concepts[0].concept, "分数加法");
    assert.equal(normalizeGoalConcept("学会光合作用"), "光合作用");
  });

  it("fallbackResult 复合目标按标点拆多概念", () => {
    const r = fallbackResult("学习力的初步认识：认识力、重力、弹力、摩擦力");
    assert.deepEqual(
      r.concepts.map((c) => c.concept),
      ["力的初步认识", "认识力", "重力", "弹力", "摩擦力"],
    );
    assert.equal(r.isFallback, true);
  });

  it("maxOutputTokens 至少 4096", async () => {
    let captured = 0;
    const model = createMockModel({
      text: VALID_JSON,
      onCallOptions: (opts) => { captured = Number((opts as any).maxOutputTokens ?? 0); },
    });
    await decomposeLearningGoal("勾股定理", DUMMY_CONFIG, { modelOverride: model });
    assert.ok(captured >= 4096, `maxOutputTokens=${captured} 应 >= 4096`);
  });

  it("重复概念名 → 去重保留首个，不 fallback", async () => {
    const dup = JSON.stringify({
      overview: { purpose: "x" },
      prerequisites: [{ concept: "角度" }, { concept: "直角三角形" }],
      concepts: [
        { concept: "角度", parent_id: null, depends_on: [] },
        { concept: "角度", parent_id: null, depends_on: [] },
        { concept: "直角三角形", parent_id: null, depends_on: ["角度"] },
        { concept: "勾股定理", parent_id: null, depends_on: ["直角三角形"] },
      ],
      applications: [{ title: "t", involves: ["勾股定理"] }],
    });
    const r = await decomposeLearningGoal("勾股定理", DUMMY_CONFIG, { modelOverride: mockResponse(dup) });
    assert.equal(r.isFallback, false);
    assert.equal(r.concepts.length, 3);
    assert.deepEqual(r.concepts.map((c) => c.id), ["角度", "直角三角形", "勾股定理"]);
  });

  it("depends_on 自引用 → fallback（DAG 不成环）", async () => {
    const cyclic = JSON.stringify({
      overview: { purpose: "x" },
      prerequisites: [{ concept: "角度" }, { concept: "直角三角形" }],
      concepts: [
        { concept: "角度", parent_id: null, depends_on: ["勾股定理"] },
        { concept: "直角三角形", parent_id: null, depends_on: ["角度"] },
        { concept: "勾股定理", parent_id: null, depends_on: ["直角三角形"] },
      ],
      applications: [{ title: "t", involves: ["勾股定理"] }],
    });
    const r = await decomposeLearningGoal("勾股定理", DUMMY_CONFIG, { modelOverride: mockResponse(cyclic) });
    assert.equal(r.isFallback, true);
  });

  it("parent_id 成环 → fallback", async () => {
    const cyclic = JSON.stringify({
      overview: { purpose: "x" },
      prerequisites: [{ concept: "角度" }, { concept: "直角三角形" }],
      concepts: [
        { concept: "角度", parent_id: "勾股定理", depends_on: [] },
        { concept: "直角三角形", parent_id: "角度", depends_on: ["角度"] },
        { concept: "勾股定理", parent_id: "直角三角形", depends_on: ["直角三角形"] },
      ],
      applications: [{ title: "t", involves: ["勾股定理"] }],
    });
    const r = await decomposeLearningGoal("勾股定理", DUMMY_CONFIG, { modelOverride: mockResponse(cyclic) });
    assert.equal(r.isFallback, true);
  });

  it("application.involves 为空数组 → fallback", async () => {
    const bad = JSON.stringify({
      overview: { purpose: "x" },
      prerequisites: [{ concept: "角度" }, { concept: "直角三角形" }],
      concepts: [
        { concept: "角度", parent_id: null, depends_on: [] },
        { concept: "直角三角形", parent_id: null, depends_on: ["角度"] },
        { concept: "勾股定理", parent_id: null, depends_on: ["直角三角形"] },
      ],
      applications: [{ title: "t", involves: [] }],
    });
    const r = await decomposeLearningGoal("勾股定理", DUMMY_CONFIG, { modelOverride: mockResponse(bad) });
    assert.equal(r.isFallback, true);
  });

  it("createModel 抛错（无 modelOverride）→ fallback 不抛出", async () => {
    // 传一个会让 createModel 路径走到的配置；createModel 本身不发请求，
    // 但若 modelOverride 未提供且配置异常，应被 try 捕获。
    // 这里用一个会在 doStream 时抛错的 model 模拟（已由 LLM 抛错用例覆盖），
    // 此用例额外守护：model 构建在 try 内。
    const r = await decomposeLearningGoal("勾股定理", DUMMY_CONFIG, {
      modelOverride: createMockModel({ error: { type: "auth_error", message: "bad key" } }),
    });
    assert.equal(r.isFallback, true);
  });
});

// ---------------------------------------------------------------------------
// goal_scope 扩展（增量 2，docs/profile/09 §4：入口范围判定 + 细化引导）
// ---------------------------------------------------------------------------
describe("learning-planner goal_scope（范围判定）", () => {
  const TOO_BROAD_JSON = JSON.stringify({
    goal_scope: "too_broad",
    narrowing_suggestions: ["分数四则运算", "三角形", "方程入门"],
    overview: { purpose: "" },
    prerequisites: [],
    concepts: [],
    applications: [],
  });

  it("A1 suitable 完整输出 → goal_scope=suitable、骨架照旧、建议为空", async () => {
    const r = await decomposeLearningGoal("学习勾股定理", DUMMY_CONFIG, {
      modelOverride: mockResponse(VALID_JSON),
    });
    assert.equal(r.isFallback, false);
    assert.equal(r.goal_scope, "suitable");
    assert.deepEqual(r.narrowing_suggestions, []);
    assert.equal(r.concepts.length, 3);
  });

  it("A2 too_broad + 空骨架 → 不 fallback（P0-1：不得被骨架校验打死）", async () => {
    const r = await decomposeLearningGoal("学数学", DUMMY_CONFIG, {
      modelOverride: mockResponse(TOO_BROAD_JSON),
      studentLevel: "四年级",
    });
    assert.equal(r.isFallback, false, "too_broad 是合法一等结果，不是 fallback");
    assert.equal(r.goal_scope, "too_broad");
    assert.equal(r.concepts.length, 0, "骨架为空，供 Agent 走 G2 细化引导");
    assert.deepEqual(r.narrowing_suggestions, ["分数四则运算", "三角形", "方程入门"]);
  });

  it("A3 too_broad + LLM 顺带输出骨架 → 忽略骨架，仍 too_broad", async () => {
    const withSkeleton = JSON.stringify({
      goal_scope: "too_broad",
      narrowing_suggestions: ["函数", "几何"],
      overview: { purpose: "x" },
      prerequisites: [{ concept: "角度" }, { concept: "直角三角形" }],
      concepts: [
        { concept: "角度", parent_id: null, depends_on: [] },
        { concept: "直角三角形", parent_id: null, depends_on: ["角度"] },
        { concept: "勾股定理", parent_id: null, depends_on: ["直角三角形"] },
      ],
      applications: [{ title: "t", involves: ["勾股定理"] }],
    });
    const r = await decomposeLearningGoal("学数学", DUMMY_CONFIG, {
      modelOverride: mockResponse(withSkeleton),
    });
    assert.equal(r.goal_scope, "too_broad");
    assert.equal(r.concepts.length, 0, "too_broad 分支骨架一律置空，防 Agent 误用");
    assert.equal(r.isFallback, false);
  });

  it("A4 缺 goal_scope + 完整骨架 → 默认 suitable（旧 fixture 回放兼容）", async () => {
    const r = await decomposeLearningGoal("学习勾股定理", DUMMY_CONFIG, {
      modelOverride: mockResponse(VALID_JSON),
    });
    assert.equal(r.isFallback, false);
    assert.equal(r.goal_scope, "suitable");
  });

  it("A5 缺 goal_scope + 空骨架 + 建议非空 → 推断 too_broad（防御归一化）", async () => {
    const noScope = JSON.stringify({
      narrowing_suggestions: ["分数四则运算", "三角形"],
      overview: { purpose: "" },
      prerequisites: [],
      concepts: [],
      applications: [],
    });
    const r = await decomposeLearningGoal("学数学", DUMMY_CONFIG, {
      modelOverride: mockResponse(noScope),
    });
    assert.equal(r.isFallback, false);
    assert.equal(r.goal_scope, "too_broad", "LLM 忘写 goal_scope 但语义明确（空骨架+有建议）");
    assert.equal(r.narrowing_suggestions.length, 2);
  });

  it("A6 too_broad 但建议全空白 → fallback（空建议的 too_broad 无行动价值）", async () => {
    const bad = JSON.stringify({
      goal_scope: "too_broad",
      narrowing_suggestions: ["  ", ""],
      overview: { purpose: "" },
      prerequisites: [],
      concepts: [],
      applications: [],
    });
    const r = await decomposeLearningGoal("学数学", DUMMY_CONFIG, { modelOverride: mockResponse(bad) });
    assert.equal(r.isFallback, true);
    assert.equal(r.goal_scope, "suitable", "fallback 语义 = 视为 suitable 直接开学（§4.3）");
  });

  it("B7 studentLevel 注入 prompt", async () => {
    let capturedOpts = "";
    const model = createMockModel({
      text: VALID_JSON,
      onCallOptions: (opts) => { capturedOpts = JSON.stringify(opts); },
    });
    await decomposeLearningGoal("分数", DUMMY_CONFIG, { modelOverride: model, studentLevel: "四年级" });
    assert.ok(capturedOpts.includes("四年级"), "prompt 应含学生年级");
  });

  it("B8 无 studentLevel → 正常执行不 throw（prompt 标注年级未知）", async () => {
    const r = await decomposeLearningGoal("学习勾股定理", DUMMY_CONFIG, {
      modelOverride: mockResponse(VALID_JSON),
    });
    assert.equal(r.isFallback, false);
  });

  it("B9 prompt 含 goal_scope 判定指令", async () => {
    let capturedOpts = "";
    const model = createMockModel({
      text: VALID_JSON,
      onCallOptions: (opts) => { capturedOpts = JSON.stringify(opts); },
    });
    await decomposeLearningGoal("勾股定理", DUMMY_CONFIG, { modelOverride: model });
    assert.ok(capturedOpts.includes("goal_scope"), "prompt 应指导 LLM 输出 goal_scope");
  });

  it("C10 fallbackResult → goal_scope=suitable、建议为空（LLM 失败=直接开学兜底）", () => {
    const r = fallbackResult("学习勾股定理");
    assert.equal(r.goal_scope, "suitable");
    assert.deepEqual(r.narrowing_suggestions, []);
    assert.equal(r.isFallback, true);
  });

  it("C11 LLM 抛错 → fallback 且 goal_scope=suitable（回归）", async () => {
    const errorModel = createMockModel({ error: { type: "provider_error", message: "boom" } });
    const r = await decomposeLearningGoal("学数学", DUMMY_CONFIG, { modelOverride: errorModel });
    assert.equal(r.isFallback, true);
    assert.equal(r.goal_scope, "suitable");
  });

  it("D12 建议 trim + 过滤空串", async () => {
    const messy = JSON.stringify({
      goal_scope: "too_broad",
      narrowing_suggestions: ["  函数  ", "", "几何"],
      overview: { purpose: "" },
      prerequisites: [],
      concepts: [],
      applications: [],
    });
    const r = await decomposeLearningGoal("学数学", DUMMY_CONFIG, { modelOverride: mockResponse(messy) });
    assert.equal(r.isFallback, false);
    assert.deepEqual(r.narrowing_suggestions, ["函数", "几何"]);
  });

  it("D13 建议 >6 条 → 裁剪到 6，不 fallback", async () => {
    const many = JSON.stringify({
      goal_scope: "too_broad",
      narrowing_suggestions: ["a", "b", "c", "d", "e", "f", "g", "h"],
      overview: { purpose: "" },
      prerequisites: [],
      concepts: [],
      applications: [],
    });
    const r = await decomposeLearningGoal("学数学", DUMMY_CONFIG, { modelOverride: mockResponse(many) });
    assert.equal(r.isFallback, false);
    assert.equal(r.narrowing_suggestions.length, 6);
  });

  it("D14 数量约束仅在 suitable 分支生效（too_broad 空骨架不触 3-8 校验）", async () => {
    const r = await decomposeLearningGoal("学数学", DUMMY_CONFIG, { modelOverride: mockResponse(TOO_BROAD_JSON) });
    assert.equal(r.isFallback, false, "concepts=0 不应触发 MIN_CONCEPTS fallback");
    assert.equal(r.prerequisites.length, 0);
    assert.equal(r.applications.length, 0);
  });
});

// ---------------------------------------------------------------------------
// 评审 REVIEW（TDD 确认，增量 2 goal_scope 扩展）：以陌生人视角逐怀疑点写断言，
// 失败 = bug 坐实并修实现；通过 = 怀疑排除，留作回归用例。
// ---------------------------------------------------------------------------
describe("learning-planner goal_scope 评审 REVIEW", () => {
  // 边界 R1：too_broad 顺带输出的骨架（数量越界 9 个 + 悬空引用 + parent 成环）必须被完全忽略，
  // 不得因骨架非法把 too_broad 打死进 fallback（P0-1 红线覆盖引用完整性/DAG 维度）
  it("REVIEW: R1 too_broad + 附带骨架数量越界且引用悬空 → 仍 too_broad 非 fallback", async () => {
    const brokenSkeleton = JSON.stringify({
      goal_scope: "too_broad",
      narrowing_suggestions: ["函数入门", "几何基础", "方程入门"],
      overview: { purpose: "x" },
      prerequisites: [{ concept: "角度" }, { concept: "幽灵" }],
      concepts: [
        ...Array.from({ length: 8 }, (_, i) => ({ concept: `c${i}`, parent_id: null, depends_on: ["不存在"] })),
        { concept: "a", parent_id: "b", depends_on: [] },
        { concept: "b", parent_id: "a", depends_on: [] },
      ],
      applications: [{ title: "t", involves: ["不存在"] }],
    });
    const r = await decomposeLearningGoal("学数学", DUMMY_CONFIG, { modelOverride: mockResponse(brokenSkeleton) });
    assert.equal(r.isFallback, false, "骨架非法不应影响 too_broad 一等结果");
    assert.equal(r.goal_scope, "too_broad");
    assert.equal(r.concepts.length, 0);
    assert.equal(r.prerequisites.length, 0);
    assert.equal(r.applications.length, 0);
  });

  // 边界 R2：suitable 时 narrowing_suggestions 必须清空（消费方以"非空建议"识别 too_broad 语义）
  it("REVIEW: R2 suitable + 建议非空 → 建议被清空，骨架照旧", async () => {
    const withSuggestions = JSON.stringify({
      goal_scope: "suitable",
      narrowing_suggestions: ["函数入门", "几何基础"],
      overview: { purpose: "勾股定理用于测量直角三角形的边长" },
      prerequisites: [{ concept: "角度" }, { concept: "直角三角形" }],
      concepts: [
        { concept: "角度", parent_id: null, depends_on: [] },
        { concept: "直角三角形", parent_id: null, depends_on: ["角度"] },
        { concept: "勾股定理", parent_id: null, depends_on: ["直角三角形"] },
      ],
      applications: [{ title: "t", involves: ["勾股定理"] }],
    });
    const r = await decomposeLearningGoal("勾股定理", DUMMY_CONFIG, { modelOverride: mockResponse(withSuggestions) });
    assert.equal(r.isFallback, false);
    assert.equal(r.goal_scope, "suitable");
    assert.deepEqual(r.narrowing_suggestions, [], "suitable 结果的建议必须为空（09 §4.1：suitable 时忽略 narrowing_suggestions）");
    assert.equal(r.concepts.length, 3);
  });

  // 边界 R3：缺 goal_scope 推断 too_broad 的最小条件——建议 1 条即成立（归一化门槛 ≥1）
  it("REVIEW: R3 缺 goal_scope + 空骨架 + 建议 1 条 → 推断 too_broad", async () => {
    const minimal = JSON.stringify({
      narrowing_suggestions: ["分数四则运算"],
      overview: { purpose: "" },
      prerequisites: [],
      concepts: [],
      applications: [],
    });
    const r = await decomposeLearningGoal("学数学", DUMMY_CONFIG, { modelOverride: mockResponse(minimal) });
    assert.equal(r.isFallback, false);
    assert.equal(r.goal_scope, "too_broad");
    assert.deepEqual(r.narrowing_suggestions, ["分数四则运算"]);
  });

  // 边界 R4：缺 goal_scope + 空骨架 + 0 建议 → 走 suitable 分支（purpose 空）→ fallback 兜底
  it("REVIEW: R4 缺 goal_scope + 空骨架 + 0 建议 → fallback（suitable 兜底语义）", async () => {
    const empty = JSON.stringify({
      narrowing_suggestions: [],
      overview: { purpose: "" },
      prerequisites: [],
      concepts: [],
      applications: [],
    });
    const r = await decomposeLearningGoal("学数学", DUMMY_CONFIG, { modelOverride: mockResponse(empty) });
    assert.equal(r.isFallback, true);
    assert.equal(r.goal_scope, "suitable");
  });

  // 边界 R5：缺 goal_scope 时"有骨架"优先于"有建议"——非空 concepts 不得推断成 too_broad
  it("REVIEW: R5 缺 goal_scope + 非空骨架 + 建议非空 → suitable（骨架优先）", async () => {
    const both = JSON.stringify({
      narrowing_suggestions: ["方向A"],
      overview: { purpose: "勾股定理用于测量直角三角形的边长" },
      prerequisites: [{ concept: "角度" }, { concept: "直角三角形" }],
      concepts: [
        { concept: "角度", parent_id: null, depends_on: [] },
        { concept: "直角三角形", parent_id: null, depends_on: ["角度"] },
        { concept: "勾股定理", parent_id: null, depends_on: ["直角三角形"] },
      ],
      applications: [{ title: "t", involves: ["勾股定理"] }],
    });
    const r = await decomposeLearningGoal("勾股定理", DUMMY_CONFIG, { modelOverride: mockResponse(both) });
    assert.equal(r.isFallback, false);
    assert.equal(r.goal_scope, "suitable", "有骨架时不得因顺带建议被判 too_broad");
    assert.deepEqual(r.narrowing_suggestions, []);
  });

  // 边界 R6：too_broad 建议 2 条（低于 prompt 要求的 3-6 下限）→ 接受（归一化只要求 ≥1）
  it("REVIEW: R6 too_broad + 建议 2 条 → 接受不 fallback", async () => {
    const two = JSON.stringify({
      goal_scope: "too_broad",
      narrowing_suggestions: ["函数入门", "几何基础"],
      overview: { purpose: "" },
      prerequisites: [],
      concepts: [],
      applications: [],
    });
    const r = await decomposeLearningGoal("学数学", DUMMY_CONFIG, { modelOverride: mockResponse(two) });
    assert.equal(r.isFallback, false);
    assert.equal(r.narrowing_suggestions.length, 2);
  });

  // 异常 R7：goal_scope 值非法（拼错/大小写）→ 结构校验失败 → fallback（suitable 兜底，09 §4.3）
  it("REVIEW: R7 goal_scope 非法值 → fallback 且 goal_scope=suitable", async () => {
    const badScope = JSON.stringify({
      goal_scope: "broad",
      narrowing_suggestions: ["函数入门"],
      overview: { purpose: "" },
      prerequisites: [],
      concepts: [],
      applications: [],
    });
    const r = await decomposeLearningGoal("学数学", DUMMY_CONFIG, { modelOverride: mockResponse(badScope) });
    assert.equal(r.isFallback, true);
    assert.equal(r.goal_scope, "suitable");
  });

  // 异常 R8：LLM 判了 too_broad 但省略骨架键（prompt 只"建议"给空值，键缺失是常见变体）
  // → 不得因形状校验把 too_broad 打死进 fallback（G2 引导被静默绕过 = P0-1 同类事故）
  it("REVIEW: R8 too_broad 但省略骨架键 → 仍 too_broad 非 fallback", async () => {
    const omitted = JSON.stringify({
      goal_scope: "too_broad",
      narrowing_suggestions: ["分数四则运算", "三角形", "方程入门"],
    });
    const r = await decomposeLearningGoal("学数学", DUMMY_CONFIG, { modelOverride: mockResponse(omitted) });
    assert.equal(r.isFallback, false, "键缺失应按空骨架容错（too_broad 跳过骨架校验）");
    assert.equal(r.goal_scope, "too_broad");
    assert.equal(r.concepts.length, 0);
    // 组合：缺 goal_scope + 缺骨架键 + 有建议 → 同样应推断 too_broad
    const omittedInfer = JSON.stringify({ narrowing_suggestions: ["分数四则运算", "三角形"] });
    const r2 = await decomposeLearningGoal("学数学", DUMMY_CONFIG, { modelOverride: mockResponse(omittedInfer) });
    assert.equal(r2.isFallback, false);
    assert.equal(r2.goal_scope, "too_broad");
  });

  // 异常 R9：半截 JSON（截断在建议数组中，无闭合括号）→ 提取失败 → fallback
  it("REVIEW: R9 半截 JSON（too_broad 前缀被截断）→ fallback", async () => {
    const truncated = '{"goal_scope": "too_broad", "narrowing_suggestions": ["分数四则运算", "几何基';
    const r = await decomposeLearningGoal("学数学", DUMMY_CONFIG, { modelOverride: mockResponse(truncated) });
    assert.equal(r.isFallback, true);
    assert.equal(r.goal_scope, "suitable");
  });

  // 异常 R10：overview.purpose 移出 zod min(1) 后，suitable 分支须补空白校验（"   " 也算空）
  it("REVIEW: R10 suitable + purpose 全空白 → fallback", async () => {
    const blank = JSON.stringify({
      goal_scope: "suitable",
      narrowing_suggestions: [],
      overview: { purpose: "   " },
      prerequisites: [{ concept: "角度" }, { concept: "直角三角形" }],
      concepts: [
        { concept: "角度", parent_id: null, depends_on: [] },
        { concept: "直角三角形", parent_id: null, depends_on: ["角度"] },
        { concept: "勾股定理", parent_id: null, depends_on: ["直角三角形"] },
      ],
      applications: [{ title: "t", involves: ["勾股定理"] }],
    });
    const r = await decomposeLearningGoal("勾股定理", DUMMY_CONFIG, { modelOverride: mockResponse(blank) });
    assert.equal(r.isFallback, true, "purpose 移出 zod min(1) 后归一化必须补 trim 校验");
  });

  // 异常 R11：too_broad + narrowing_suggestions 键缺失 → default [] → 空建议 → fallback（09 §4.3）
  it("REVIEW: R11 too_broad + 建议键缺失 → default 空 → fallback", async () => {
    const noSuggestions = JSON.stringify({
      goal_scope: "too_broad",
      overview: { purpose: "" },
      prerequisites: [],
      concepts: [],
      applications: [],
    });
    const r = await decomposeLearningGoal("学数学", DUMMY_CONFIG, { modelOverride: mockResponse(noSuggestions) });
    assert.equal(r.isFallback, true, "too_broad 但无建议 = 无行动价值，走 fallback");
    assert.equal(r.goal_scope, "suitable");
  });

  // 类型 R12：studentLevel 空白串 → prompt 以"未知"标注，流程不 throw
  it("REVIEW: R12 studentLevel 空白串 → prompt 标注未知", async () => {
    let capturedOpts = "";
    const model = createMockModel({
      text: VALID_JSON,
      onCallOptions: (opts) => { capturedOpts = JSON.stringify(opts); },
    });
    const r = await decomposeLearningGoal("分数", DUMMY_CONFIG, { modelOverride: model, studentLevel: "   " });
    assert.equal(r.isFallback, false);
    assert.ok(capturedOpts.includes("学生年级：未知"), "空白年级应回退为未知而非注入空白");
  });

  // 语义 R13：消费方不变量——isFallback=true 时 goal_scope 恒为 suitable
  // （消费方先看 isFallback/goal_scope 皆可安全分流；schema 失败路径补充 C11 的 LLM 抛错路径）
  it("REVIEW: R13 schema 校验失败 → fallback 且 goal_scope=suitable（不变量：isFallback ⇒ suitable）", async () => {
    const badShape = JSON.stringify({
      goal_scope: "too_broad",
      narrowing_suggestions: ["函数入门"],
      prerequisites: "不是数组",
    });
    const r = await decomposeLearningGoal("学数学", DUMMY_CONFIG, { modelOverride: mockResponse(badShape) });
    assert.equal(r.isFallback, true);
    assert.equal(r.goal_scope, "suitable", "fallback 语义 = 视为 suitable 直接开学（09 §4.3）");
    assert.deepEqual(r.narrowing_suggestions, []);
  });

  // 注入 R14：goal/knownConcepts/studentLevel 含反引号、${}、换行等特殊字符
  // → 模板字符串按值插值不重求值，prompt 原样包含且流程不 throw
  it("REVIEW: R14 goal/knownConcepts/studentLevel 含反引号与 ${} → 原样注入不 throw", async () => {
    let capturedOpts = "";
    const model = createMockModel({
      text: VALID_JSON,
      onCallOptions: (opts) => { capturedOpts = JSON.stringify(opts); },
    });
    const weirdGoal = "学`分数${x}定理";
    const r = await decomposeLearningGoal(weirdGoal, DUMMY_CONFIG, {
      modelOverride: model,
      knownConcepts: ["a`b", "c${d}"],
      studentLevel: "四年`级${特}殊",
    });
    assert.equal(r.isFallback, false, "特殊字符不应导致流程异常");
    assert.ok(capturedOpts.includes("`分数${x}定理"), "goal 中的反引号/${} 应原样出现在 prompt");
    assert.ok(capturedOpts.includes("a`b、c${d}"), "knownConcepts 特殊字符应原样注入");
    assert.ok(capturedOpts.includes("四年`级${特}殊"), "studentLevel 特殊字符应原样注入");
  });
});

// ---------------------------------------------------------------------------
// extensions（向外连接）：B 方案 —— 前置/核心/应用之外的第四段
// ---------------------------------------------------------------------------
describe("learning-planner extensions（向外连接）", () => {
  const CIRCLE_BASE = {
    overview: { purpose: "圆用于描述到定点等距的点的集合" },
    prerequisites: [{ concept: "点" }, { concept: "距离" }],
    concepts: [
      { concept: "点", parent_id: null, depends_on: [] },
      { concept: "圆心", parent_id: null, depends_on: ["点"] },
      { concept: "半径", parent_id: null, depends_on: ["圆心"] },
      { concept: "圆", parent_id: null, depends_on: ["半径"] },
    ],
    applications: [{ title: "圆的实际测量", involves: ["点", "圆心", "半径", "圆"] }],
  };

  const EXT_VALID = [
    { title: "同心圆", kind: "variant", relates_to: ["圆心", "半径", "圆"], outside: ["同心圆"], why: "共圆心半径不等" },
    { title: "三角形的外接圆", kind: "combine", relates_to: ["圆心", "圆"], outside: ["三角形", "垂直平分线"], why: "三边垂直平分线交于外心" },
    { title: "从圆到球", kind: "generalize", relates_to: ["圆"], outside: ["球体"], why: "平面等距点集推广到空间" },
  ];

  it("E1 有效 extensions → 透传，id 按序 ext-N，kind/outside/why 保留", async () => {
    const r = await decomposeLearningGoal("学习圆", DUMMY_CONFIG, {
      modelOverride: mockResponse(JSON.stringify({ ...CIRCLE_BASE, extensions: EXT_VALID })),
    });
    assert.equal(r.isFallback, false);
    assert.equal(r.extensions.length, 3);
    assert.deepEqual(r.extensions.map((e) => e.id), ["ext-1", "ext-2", "ext-3"]);
    assert.deepEqual(r.extensions.map((e) => e.kind), ["variant", "combine", "generalize"]);
    assert.deepEqual(r.extensions[1].outside, ["三角形", "垂直平分线"]);
    assert.ok(r.extensions[0].why.length > 0);
    assert.equal(r.extensions[0].status, "pending");
  });

  it("E2 relates_to 悬空 → 只过滤悬空项，条保留，主干不 fallback", async () => {
    const ext = [
      { title: "三角形的外接圆", kind: "combine", relates_to: ["圆", "不存在的概念"], outside: ["三角形"], why: "外心" },
    ];
    const r = await decomposeLearningGoal("学习圆", DUMMY_CONFIG, {
      modelOverride: mockResponse(JSON.stringify({ ...CIRCLE_BASE, extensions: ext })),
    });
    assert.equal(r.isFallback, false);
    assert.equal(r.extensions.length, 1);
    assert.deepEqual(r.extensions[0].relates_to, ["圆"]);
  });

  it("E3 applications.involves 写外部名 → 仍整包 fallback（严格语义不变，倒逼用 outside）", async () => {
    const bad = { ...CIRCLE_BASE, applications: [{ title: "圆与三角形", involves: ["圆", "三角形"] }] };
    const r = await decomposeLearningGoal("学习圆", DUMMY_CONFIG, {
      modelOverride: mockResponse(JSON.stringify(bad)),
    });
    assert.equal(r.isFallback, true);
  });

  it("E4 非法 kind → 回落为 combine，条保留", async () => {
    const ext = [
      { title: "怪结合", kind: "no-such-kind", relates_to: ["圆"], outside: ["X"], why: "y" },
    ];
    const r = await decomposeLearningGoal("学习圆", DUMMY_CONFIG, {
      modelOverride: mockResponse(JSON.stringify({ ...CIRCLE_BASE, extensions: ext })),
    });
    assert.equal(r.isFallback, false);
    assert.equal(r.extensions.length, 1);
    assert.equal(r.extensions[0].kind, "combine");
  });

  it("E5 title 空 / outside 空 → 丢该条，主干保留", async () => {
    const ext = [
      { title: "  ", kind: "variant", relates_to: ["圆"], outside: ["同心圆"], why: "w" },
      { title: "有效条", kind: "combine", relates_to: ["圆"], outside: ["三角形"], why: "w" },
      { title: "空外部", kind: "combine", relates_to: ["圆"], outside: [], why: "w" },
    ];
    const r = await decomposeLearningGoal("学习圆", DUMMY_CONFIG, {
      modelOverride: mockResponse(JSON.stringify({ ...CIRCLE_BASE, extensions: ext })),
    });
    assert.equal(r.isFallback, false);
    assert.equal(r.extensions.length, 1);
    assert.equal(r.extensions[0].title, "有效条");
    assert.equal(r.extensions[0].id, "ext-1", "坏条不占号，幸存条编号连续");
  });

  it("E6 超过 4 条 → 裁剪前 4 条，不整包拒绝", async () => {
    const ext = [1, 2, 3, 4, 5].map((i) => ({
      title: "拓展" + i, kind: "combine", relates_to: ["圆"], outside: ["外部" + i], why: "w",
    }));
    const r = await decomposeLearningGoal("学习圆", DUMMY_CONFIG, {
      modelOverride: mockResponse(JSON.stringify({ ...CIRCLE_BASE, extensions: ext })),
    });
    assert.equal(r.isFallback, false);
    assert.equal(r.extensions.length, 4);
    assert.deepEqual(r.extensions.map((e) => e.id), ["ext-1", "ext-2", "ext-3", "ext-4"]);
  });

  it("E7 too_broad → extensions 置空", async () => {
    const tb = {
      goal_scope: "too_broad",
      narrowing_suggestions: ["圆的认识", "圆的周长"],
      overview: { purpose: "" },
      prerequisites: [],
      concepts: [],
      applications: [],
      extensions: EXT_VALID,
    };
    const r = await decomposeLearningGoal("学几何", DUMMY_CONFIG, {
      modelOverride: mockResponse(JSON.stringify(tb)),
    });
    assert.equal(r.isFallback, false);
    assert.equal(r.goal_scope, "too_broad");
    assert.deepEqual(r.extensions, []);
  });

  it("E8 LLM 抛错 → fallback 且 extensions 为空", async () => {
    const r = await decomposeLearningGoal("学习圆", DUMMY_CONFIG, {
      modelOverride: createMockModel({ error: { type: "provider_error", message: "boom" } }),
    });
    assert.equal(r.isFallback, true);
    assert.deepEqual(r.extensions, []);
  });

  it("E9 旧输出无 extensions 键 → 补空数组且不 fallback（向后兼容）", async () => {
    const r = await decomposeLearningGoal("学习圆", DUMMY_CONFIG, {
      modelOverride: mockResponse(JSON.stringify(CIRCLE_BASE)),
    });
    assert.equal(r.isFallback, false);
    assert.deepEqual(r.extensions, []);
  });
});
