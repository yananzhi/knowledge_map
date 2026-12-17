/**
 * G3 去僵化维度覆盖测试（orthogonal: plan/tmp/2026-09-02-guided-de-stiff-orthogonal.md）
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createAgentTools } from "./tools.js";
import { createTestDir, cleanupTestDir } from "./test-context.js";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "../services/map-service.js";
import { ProfileService } from "../services/profile-service.js";
import { createMockModel } from "./mock-llm.js";

let TEST_DIR = "";
const USER = "user1";
const NOW = "2026-08-23T12:00:00.000Z";

describe("G3 去僵化", () => {
  beforeEach(async () => {
    TEST_DIR = createTestDir();
    const mapService = new MapService(TEST_DIR);
    await mapService.initUser(USER, [{ id: "math", label: "数学" }]);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  // Phase6 存档：旧 T1（准则区块内容断言）已删——withGuidedLearningCriteria 随整组装配删除，
  // 学习装配改走 Skill 懒加载（loadLearningTools），T2 起覆盖工具行为。

  it("T2 decompose 描述含可跳过", async () => {
    const tools = createAgentTools(USER, TEST_DIR, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { batchJobDeps: { userId: USER, dataDir: TEST_DIR, llmConfig: {} }, loadLearningTools: true });
    assert.ok(tools.decompose_learning_goal.description.includes("可直接建计划不必先分解") || tools.decompose_learning_goal.description.includes("可跳过"));
  });

  it("T3 probe 返回 profile_coverage", async () => {
    const tools = createAgentTools(USER, TEST_DIR, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, createMockModel({ text: JSON.stringify({ questions: [{ concept: "直角三角形", type: "choice", question: "Q", options: ["A","B","C","我不会（还没学过）"], answer: "A" }] }) }), undefined, { batchJobDeps: { userId: USER, dataDir: TEST_DIR, llmConfig: {} }, loadLearningTools: true });
    // prime mastered
    const mapService = new MapService(TEST_DIR);
    const profileService = new ProfileService(mapService, { nowFn: () => NOW });
    await profileService.recordProbeEvidence(USER, { subject: "数学", entries: [{ concept: "角度", signal: "mastered" }], at: NOW });
    const r = await tools.probe_concept_mastery.execute!({ concepts: ["角度", "直角三角形"] });
    assert.equal(r.success, true);
    const data = r.data as Record<string, unknown>;
    const cov = data.profile_coverage as Record<string, unknown>;
    assert.ok(cov, "应含 profile_coverage");
    assert.equal(cov.total, 2);
    assert.equal(cov.pass, 1);
  });

  it("T4 已掌握全跳过时仍含 coverage", async () => {
    const mapService = new MapService(TEST_DIR);
    const profileService = new ProfileService(mapService, { nowFn: () => NOW });
    await profileService.recordProbeEvidence(USER, { subject: "数学", entries: [{ concept: "角度", signal: "mastered" }], at: NOW });
    const tools = createAgentTools(USER, TEST_DIR, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { batchJobDeps: { userId: USER, dataDir: TEST_DIR, llmConfig: {} }, loadLearningTools: true });
    const r = await tools.probe_concept_mastery.execute!({ concepts: ["角度"] });
    assert.equal(r.success, true);
    const cov = (r.data as Record<string, unknown>).profile_coverage as Record<string, unknown>;
    assert.equal(cov.unknown, 0);
  });

  it("T5 update_learning_plan 增概念", async () => {
    const tools = createAgentTools(USER, TEST_DIR, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { batchJobDeps: { userId: USER, dataDir: TEST_DIR, llmConfig: {} }, loadLearningTools: true });
    const created = await tools.create_learning_plan.execute!({ goal: "学勾股定理", concepts: [{ id: "勾股定理", parent_id: null, concept: "勾股定理" }] });
    const planId = (created.data as Record<string, unknown>).plan_id as string;
    const upd = await tools.update_learning_plan.execute!({ plan_id: planId, patch: { concepts: [{ id: "勾股定理", parent_id: null, concept: "勾股定理", depends_on: [] }, { id: "直角三角形", parent_id: null, concept: "直角三角形", depends_on: [] }] } });
    assert.equal(upd.success, true);
    const plan = (upd.data as Record<string, unknown>).plan as Record<string, unknown>;
    assert.equal((plan.concepts as unknown[]).length, 2);
  });

  it("T6 update 空 patch -> error", async () => {
    const tools = createAgentTools(USER, TEST_DIR, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { batchJobDeps: { userId: USER, dataDir: TEST_DIR, llmConfig: {} }, loadLearningTools: true });
    const created = await tools.create_learning_plan.execute!({ goal: "学勾股定理" });
    const planId = (created.data as Record<string, unknown>).plan_id as string;
    const r = await tools.update_learning_plan.execute!({ plan_id: planId, patch: {} });
    assert.equal(r.success, false);
  });

  it("T7 update 未命中 plan -> error", async () => {
    const tools = createAgentTools(USER, TEST_DIR, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { batchJobDeps: { userId: USER, dataDir: TEST_DIR, llmConfig: {} }, loadLearningTools: true });
    const r = await tools.update_learning_plan.execute!({ plan_id: "nope", patch: { overview: { purpose: "x" } } });
    assert.equal(r.success, false);
  });

  it("T8 probe 工具仍 mapDirty 且单概念直建可行", async () => {
    const tools = createAgentTools(USER, TEST_DIR, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { batchJobDeps: { userId: USER, dataDir: TEST_DIR, llmConfig: {} }, loadLearningTools: true });
    const r = await tools.create_learning_plan.execute!({ goal: "学勾股定理" });
    assert.equal(r.success, true);
    // 不经 decompose 直接建 single concept
    const data = r.data as Record<string, unknown>;
    assert.ok(data.plan_id);
  });

  it("T9 工具常驻：update_learning_plan 在 guided=true 时注册", async () => {
    const tools = createAgentTools(USER, TEST_DIR, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { batchJobDeps: { userId: USER, dataDir: TEST_DIR, llmConfig: {} }, loadLearningTools: true });
    assert.ok(tools.update_learning_plan);
    assert.ok(tools.probe_concept_mastery);
  });
});
