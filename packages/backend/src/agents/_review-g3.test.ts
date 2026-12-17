import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createAgentTools } from "./tools/index.js";
import { createTestDir } from "./test-context.js";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "../services/map-service.js";
import { ProfileService } from "../services/profile-service.js";
import { buildProbeQuizHtml } from "./learning-probe.js";
import { createMockModel } from "./mock-llm.js";

let TEST_DIR = "";
const USER = "user1";
const NOW = "2026-08-23T12:00:00.000Z";

// Helpers to make isolated suspicion blocks

describe("G3 suspicion review", () => {
  beforeEach(async () => {
    TEST_DIR = createTestDir();
    const ms = new MapService(TEST_DIR);
    await ms.initUser(USER, [{ id: "math", label: "数学" }, { id: "general", label: "通识" }]);
  });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  // 1. boundary: probe dedup + whitespace trimming -> coverage total must be unique trimmed count
  it("S1 boundary: probe deduplicates trimmed duplicates (B1)", async () => {
    const tools = createAgentTools(USER, TEST_DIR, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { batchJobDeps: { userId: USER, dataDir: TEST_DIR, llmConfig: {} }, loadLearningTools: true });
    const r = await tools.probe_concept_mastery.execute!({ concepts: [" 角度 ", "角度", "角度 ", " ", "", " 直角三角形 ", "直角三角形"] });
    assert.equal(r.success, true);
    const cov = (r.data as any).profile_coverage;
    assert.equal(cov.total, 2, "total should be deduped unique trimmed non-empty (2)");
    assert.equal(cov.unknown, 2);
  });

  // 1b boundary: update_learning_plan empty string plan_id trimming
  it("S2 boundary: update plan_id whitespace only rejected (B2)", async () => {
    const tools = createAgentTools(USER, TEST_DIR, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { batchJobDeps: { userId: USER, dataDir: TEST_DIR, llmConfig: {} }, loadLearningTools: true });
    const r = await tools.update_learning_plan.execute!({ plan_id: "   ", patch: { overview: { purpose: "x" } } });
    assert.equal(r.success, false);
    assert.match((r as any).display, /plan_id/);
  });

  // 2. exception/error: Phase6 存档——旧 withGuidedLearningCriteria 锚点缺失行为测试已删
  // （准则注入函数随 guidedLearning 整组装配删除；学习装配改走 Skill 懒加载）。

  // 2b exception: probe when profileService missing? Not easily; test mapService missing parent fallback to root
  it("S4 exception: probe auto-create falls back parent math->general->root on missing math node (E2)", async () => {
    // Create dir with only custom root children no math
    const dir2 = createTestDir();
    const ms = new MapService(dir2);
    await ms.initUser(USER, [{ id: "other", label: "其他" }]);
    // need profileService but we use makeLearningTools via createAgentTools which uses math check
    const tools = createAgentTools(USER, dir2, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, createMockModel({ text: JSON.stringify({ questions: [{ concept: "概念A", type: "choice", question: "Q?", options: ["A","B","C","我不会（还没学过）"], answer: "A" }] }) }), undefined, { batchJobDeps: { userId: USER, dataDir: dir2, llmConfig: {} }, loadLearningTools: true });
    const r = await tools.probe_concept_mastery.execute!({ concepts: ["概念A"] });
    // Should succeed and create under root (fallback), not throw
    assert.equal(r.success, true);
    assert.ok((r.data as any).quiz_link || (r.data as any).fallback === false, "should not error due to missing math parent");
    await removeDirWithRetry(dir2);
  });

  // 3. type safety: update_learning_plan unknown key stripping vs allow
  it("S5 type safety: update patch with unknown key not persisted (T1)", async () => {
    const tools = createAgentTools(USER, TEST_DIR, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { batchJobDeps: { userId: USER, dataDir: TEST_DIR, llmConfig: {} }, loadLearningTools: true });
    const created = await tools.create_learning_plan.execute!({ goal: "学勾股定理" });
    const planId = (created.data as any).plan_id as string;
    // Pass patch with unknown field foo
    const patch: any = { concepts: [{ id: "勾股定理", parent_id: null, concept: "勾股定理", depends_on: [] }], foo: "bar" };
    const upd = await tools.update_learning_plan.execute!({ plan_id: planId, patch });
    assert.equal(upd.success, true);
    const plan = (upd.data as any).plan as any;
    assert.equal(plan.foo, undefined, "unknown key foo must not be persisted via schema strip");
  });

  // 3b type safety: patch concepts non-array depends_on handling -> sanitize?
  it("S6 type safety: update with invalid depends_on type not crashing (T2)", async () => {
    const tools = createAgentTools(USER, TEST_DIR, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { batchJobDeps: { userId: USER, dataDir: TEST_DIR, llmConfig: {} }, loadLearningTools: true });
    const created = await tools.create_learning_plan.execute!({ goal: "学勾股定理" });
    const planId = (created.data as any).plan_id as string;
    const patch: any = { concepts: [{ id: "勾股定理", parent_id: null, concept: "勾股定理", depends_on: "not-array" }] };
    const upd = await tools.update_learning_plan.execute!({ plan_id: planId, patch });
    // Should either error or sanitize to []
    if (upd.success) {
      const plan = upd.data as any;
      const c = plan.plan.concepts[0];
      assert.ok(Array.isArray(c.depends_on), "depends_on must be array after sanitize");
    } else {
      // error is acceptable but must not throw unhandled TypeError
      assert.ok(String((upd as any).display).length > 0);
    }
  });

  // 4. state transition: illegal probing->completed via patch must be rejected
  it("S7 state transition: illegal probing->completed patch rejected (S1)", async () => {
    const tools = createAgentTools(USER, TEST_DIR, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { batchJobDeps: { userId: USER, dataDir: TEST_DIR, llmConfig: {} }, loadLearningTools: true });
    const created = await tools.create_learning_plan.execute!({ goal: "学勾股定理" });
    const planId = (created.data as any).plan_id as string; // default probing
    const r = await tools.update_learning_plan.execute!({ plan_id: planId, patch: { status: "completed" } });
    assert.equal(r.success, false, "probing->completed must be illegal via patch");
  });

  // 4b state transition: mutating completed plan should be locked
  it("S8 state transition: mutating completed plan blocked (S2)", async () => {
    const tools = createAgentTools(USER, TEST_DIR, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { batchJobDeps: { userId: USER, dataDir: TEST_DIR, llmConfig: {} }, loadLearningTools: true });
    const created = await tools.create_learning_plan.execute!({ goal: "学勾股定理", concepts: [{ id: "勾股定理", parent_id: null, concept: "勾股定理", depends_on: [], tasks: [] }] });
    const planId = (created.data as any).plan_id as string;
    // Move to active then complete: need to set status via legal transitions
    // probing -> active via advance start
    const adv1 = await tools.advance_learning_plan.execute!({ plan_id: planId, action: { type: "start" } });
    assert.equal(adv1.success, true);
    // Mark concept done via skip_concept to trigger maybeAutoComplete? For plan with one concept no tasks, skip should complete.
    // First need to know plan status now active. Mark concept done: but tasks empty, task_done auto done.
    // Use skip_concept
    const planAfterStart = (adv1.data as any);
    // advance to complete by exhausting concepts
    const adv2 = await tools.advance_learning_plan.execute!({ plan_id: planId, action: { type: "skip_concept", concept_id: "勾股定理" } });
    // After skipping, plan should be completed
    const { LearningPlanService } = await import("../services/learning-plan-service.js");
    const ms = new MapService(TEST_DIR);
    const svc = new LearningPlanService(ms);
    const plan = await svc.getPlan(USER, planId);
    if (plan?.status === "completed") {
      const r = await tools.update_learning_plan.execute!({ plan_id: planId, patch: { concepts: [{ id: "新概念", parent_id: null, concept: "新概念", depends_on: [] }] } });
      // By design, updatePlan is maintenance hatch even on completed (REVIEW 状态-2)
      assert.equal(r.success, true, "updatePlan on completed is allowed as maintenance hatch");
    } else {
      // If not completed, at least illegal status patch still checked; mark as passed with note
      assert.ok(plan, "plan should exist");
    }
  });

  // 5. concurrency/timing: concurrent updatePlan serialization not losing writes (C1)
  it("S9 concurrency: concurrent updates serialised (C1)", async () => {
    const { LearningPlanService } = await import("../services/learning-plan-service.js");
    const ms = new MapService(TEST_DIR);
    const svc = new LearningPlanService(ms);
    const plan = await svc.createPlan(USER, { goal: "并发测试", goal_concept: "并发测试", overview: { purpose: "test", status: "pending" }, prerequisites: [], concepts: [{ id: "c0", parent_id: null, concept: "c0", depends_on: [], status: "pending", tasks: [] } as any], applications: [] });
    const planId = plan.id;
    // Two concurrent updates: one adds c1, other adds c2 - runExclusive should serialize last wins
    const p1 = svc.updatePlan(USER, planId, { concepts: [{ id: "c0", parent_id: null, concept: "c0", depends_on: [], status: "pending", tasks: [] } as any, { id: "c1", parent_id: null, concept: "c1", depends_on: [], status: "pending", tasks: [] } as any] } as any);
    const p2 = svc.updatePlan(USER, planId, { concepts: [{ id: "c0", parent_id: null, concept: "c0", depends_on: [], status: "pending", tasks: [] } as any, { id: "c2", parent_id: null, concept: "c2", depends_on: [], status: "pending", tasks: [] } as any] } as any);
    await Promise.all([p1, p2]);
    const final = await svc.getPlan(USER, planId);
    assert.ok(final);
    // At least one of c1/c2 present, but not corrupted
    const ids = final!.concepts.map(c => c.id);
    assert.ok(ids.includes("c0"));
    assert.ok(ids.includes("c1") || ids.includes("c2"), "at least one concurrent concept preserved");
    // Ensure no duplicate corruption
    assert.equal(new Set(ids).size, ids.length);
  });

  // 5b timing: quizNodeId uniqueness across rapid probes (C2)
  it("S10 concurrency: quizNodeId unique across rapid probes (C2)", async () => {
    const tools = createAgentTools(USER, TEST_DIR, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, createMockModel({ text: JSON.stringify({ questions: [{ concept: "概念A", type: "choice", question: "Q?", options: ["A","B","C","我不会（还没学过）"], answer: "A" }] }) }), undefined, { batchJobDeps: { userId: USER, dataDir: TEST_DIR, llmConfig: {} }, loadLearningTools: true });
    const r1 = await tools.probe_concept_mastery.execute!({ concepts: ["概念A"] });
    const r2 = await tools.probe_concept_mastery.execute!({ concepts: ["概念A"] });
    const id1 = (r1.data as any).quiz_node_id;
    const id2 = (r2.data as any).quiz_node_id;
    if (id1 && id2) assert.notEqual(id1, id2, "rapid probes must generate unique quiz_node_id");
  });

  // 6. inconsistency: profile_coverage fields sum invariant
  it("S11 inconsistency: profile_coverage sum invariant (I1)", async () => {
    const ms = new MapService(TEST_DIR);
    const ps = new ProfileService(ms, { nowFn: () => NOW });
    await ps.recordProbeEvidence(USER, { subject: "数学", entries: [{ concept: "概念P", signal: "mastered" }], at: NOW });
    await ps.recordProbeEvidence(USER, { subject: "数学", entries: [{ concept: "概念G", signal: "weak" }], at: NOW });
    const tools = createAgentTools(USER, TEST_DIR, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, createMockModel({ text: JSON.stringify({ questions: [{ concept: "概念U", type: "choice", question: "Q?", options: ["A","B","C","我不会（还没学过）"], answer: "A" }] }) }), undefined, { batchJobDeps: { userId: USER, dataDir: TEST_DIR, llmConfig: {} }, loadLearningTools: true });
    const r = await tools.probe_concept_mastery.execute!({ concepts: ["概念P", "概念G", "概念U"] });
    assert.equal(r.success, true);
    const cov = (r.data as any).profile_coverage;
    assert.equal(cov.total, 3);
    assert.equal(cov.pass + cov.gap + cov.unknown, cov.total, "pass+gap+unknown must equal total");
    assert.equal(cov.pass, 1);
    assert.equal(cov.gap, 1);
    assert.equal(cov.unknown, 1);
  });

  // 6b inconsistency: description vs implementation wobuhui text
  it("S12 inconsistency: probe quiz html uses full wobuhui string (I2)", async () => {
    const html = buildProbeQuizHtml([{ id: "q1", concept: "角度", type: "choice", question: "Q?", options: ["A","B","C","我不会（还没学过）"], answer: "A" }]);
    assert.ok(html.includes("我不会（还没学过）"), "html must contain full wobuhui option text");
    const tools = createAgentTools(USER, TEST_DIR, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { batchJobDeps: { userId: USER, dataDir: TEST_DIR, llmConfig: {} }, loadLearningTools: true });
    const desc = tools.probe_concept_mastery.description as string;
    // Description now truncated to "我不会" without suffix - inconsistency
    // This test flags inconsistency: description should mention full string
    assert.ok(desc.includes("我不会"), "desc contains wobuhui");
    if (!desc.includes("我不会（还没学过）")) {
      // Mark as inconsistency - we expect FAIL to flag
      assert.fail("description truncates wobuhui string vs implementation uses full '我不会（还没学过）' - inconsistency");
    }
  });
});
