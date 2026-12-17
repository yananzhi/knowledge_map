import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { MapService } from "../../services/map-service.js";
import { createAgentTools } from "../../agents/tools.js";
import { createMockModel } from "../../agents/mock-llm.js";
import { removeDirWithRetry } from "../../_test-utils.js";

const TEST_DIR = path.join(process.cwd(), "data-test-74-gap");
const USER = "user1";

describe("74-learn-linear-equation-prereq-gap (direct tools)", () => {
  it("gap 全错时先学前置而非直接学一元一次方程", async () => {
    await removeDirWithRetry(TEST_DIR);
    const mapService = new MapService(TEST_DIR);
    await mapService.initUser(USER, [{ id: "math", label: "数学" }]);

    // Mock decompose 返回含间接前置的骨架
    const decomposeMock = JSON.stringify({
      goal_scope: "suitable",
      narrowing_suggestions: [],
      overview: { purpose: "用于解决等量关系" },
      prerequisites: [{ concept: "分数" }, { concept: "去括号" }, { concept: "合并同类项" }],
      concepts: [
        { concept: "分数", parent_id: null, depends_on: [] },
        { concept: "去括号", parent_id: null, depends_on: [] },
        { concept: "合并同类项", parent_id: null, depends_on: [] },
        { concept: "一元一次方程", parent_id: null, depends_on: ["分数", "去括号", "合并同类项"] },
      ],
      applications: [{ title: "应用", involves: ["一元一次方程"] }],
    });
    const probeMock = JSON.stringify({
      questions: [
        { concept: "分数", type: "choice", question: "分数加法？", options: ["A", "B", "C", "我不会（还没学过）"], answer: "A" },
        { concept: "去括号", type: "choice", question: "去括号？", options: ["A", "B", "C", "我不会（还没学过）"], answer: "A" },
        { concept: "合并同类项", type: "choice", question: "合并？", options: ["A", "B", "C", "我不会（还没学过）"], answer: "A" },
      ],
    });
    const assessMock = JSON.stringify({
      verdicts: [
        { concept: "分数", signal: "learning", note: "自述未学" },
        { concept: "去括号", signal: "learning", note: "自述未学" },
        { concept: "合并同类项", signal: "learning", note: "自述未学" },
      ],
    });

    const tools = createAgentTools(USER, TEST_DIR, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, createMockModel({ text: decomposeMock }), undefined, { batchJobDeps: { userId: USER, dataDir: TEST_DIR, llmConfig: {} }, loadLearningTools: true });
    // step1: decompose -> create plan
    const de = await tools.decompose_learning_goal.execute!({ goal: "学习一元一次方程" });
    assert.equal(de.success, true);
    const deData: any = de.data;
    assert.equal(deData.prerequisites.length, 3);

    const cr = await tools.create_learning_plan.execute!({
      goal: "学习一元一次方程",
      goal_concept: "一元一次方程",
      overview: deData.overview,
      prerequisites: deData.prerequisites,
      concepts: deData.concepts,
      applications: deData.applications,
    });
    assert.equal(cr.success, true);
    const planId = (cr.data as any).plan_id as string;

    // probe with mock
    const tools2 = createAgentTools(USER, TEST_DIR, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, createMockModel({ text: probeMock }), undefined, { batchJobDeps: { userId: USER, dataDir: TEST_DIR, llmConfig: {} }, loadLearningTools: true });
    const pr = await tools2.probe_concept_mastery.execute!({ concepts: ["分数", "去括号", "合并同类项"], plan_id: planId });
    assert.equal(pr.success, true);
    const prData: any = pr.data;
    assert.equal(prData.questions.length, 3);
    assert.ok(prData.questions.every((q:any)=> q.options.includes("我不会（还没学过）")));

    // assess 全错
    const tools3 = createAgentTools(USER, TEST_DIR, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, createMockModel({ text: assessMock }), undefined, { batchJobDeps: { userId: USER, dataDir: TEST_DIR, llmConfig: {} }, loadLearningTools: true });
    const ar = await tools3.assess_probe_answers.execute!({
      subject: "数学",
      submissions: [
        { concept: "分数", user_answer: "我不会（还没学过）" },
        { concept: "去括号", user_answer: "我不会（还没学过）" },
        { concept: "合并同类项", user_answer: "我不会（还没学过）" },
      ],
      plan_id: planId,
    });
    assert.equal(ar.success, true);
    const arData: any = ar.data;
    assert.equal(arData.gap.length, 3);

    // 检查 plan 的 next 应指向首个前置而非目标
    const { LearningPlanService, computeNext } = await import("../../services/learning-plan-service.js");
    const planService = new LearningPlanService(mapService);
    const planBefore = await planService.getPlan(USER, planId);
    assert.ok(planBefore, "plan 应存在");
    assert.equal(planBefore!.status, "probing");
    assert.ok(planBefore!.prerequisites.some((p:any)=> p.status === "active" || p.status === "pending"), "前置应为待学");

    // 模拟用户同意先补前置：advance start
    const adv = await planService.advancePlan(USER, planId, { type: "start" } as any);
    assert.equal(adv.plan.status, "active");
    // next 应指向首个前置概念（分数），而非一元一次方程
    assert.ok(adv.next, "next 应存在");
    assert.equal(adv.next!.phase, "concept", `next.phase 应为 concept，实际 ${adv.next!.phase}`);
    assert.ok(adv.next!.ref !== "一元一次方程" && adv.next!.ref !== planBefore!.concepts.find((c:any)=>c.concept==="一元一次方程")?.id, `next.ref 不应直接指向目标，实际 ${adv.next!.ref}`);
    assert.ok(["分数", "去括号", "合并同类项"].includes(adv.next!.ref as string) || adv.next!.ref === "分数", `next 应指向首个前置，实际 ${adv.next!.ref}`);
    // 验证 computeNext 直接调用也一致
    const next2 = computeNext(adv.plan);
    assert.deepEqual(next2, adv.next);

    await removeDirWithRetry(TEST_DIR);
  });
});
