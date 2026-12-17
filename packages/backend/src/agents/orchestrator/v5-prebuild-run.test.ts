/**
 * v5-prebuild-run.test.ts — V5b 预构建真链路验证（0 token，全 mock 子 agent）。
 *
 * 剧本（设计报告 §6.3）：经真实 LearningPlanService.createPlan 建计划 →
 * 真实 startPrebuildBatch（首写进锁 W10 + sidecar + trace 建档）→ runner 桩
 * （生产同源：runOrchestrator({resumeFrom})）后台执行 → poll 至 completed →
 * slots 回填模拟 → plan.setPrebuild completed。
 * 另一起失败批次（首个 doStream 注入一次故障，concurrency=1）取证 O4 失败形态。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { createMockModel } from "../mock-llm.js";
import { TestContext } from "../test-context.js";
import { MapService } from "../../services/map-service.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { LearningPlanService } from "../../services/learning-plan-service.js";
import { startPrebuildBatch } from "../../services/learning-prebuild-service.js";
import { runOrchestrator } from "./orchestrator.js";
import { queryBatchJob } from "./background-batch.js";
import { readTraceLog } from "../trace.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import type { LLMConfig } from "../../services/llm/llm.js";

const TEST_DIR = path.join(process.cwd(), `data-test-v5-prebuild-${process.pid}`);

function mockLlmConfig(): LLMConfig {
  return {
    protocol: "openai",
    provider: "mock",
    model: "mock-model",
    api_key: "test-key",
    base_url: "http://localhost",
  };
}

function concept(id: string, name: string, dependsOn: string[], kinds: Array<"intro" | "exercise" | "quiz">) {
  return {
    id, parent_id: null, concept: name,
    mastery: "unknown" as const, is_prerequisite: false, depends_on: dependsOn,
    status: "pending" as const,
    tasks: kinds.map((k) => ({ task_type: k, target_concept: name, status: "pending" as const })),
  };
}

const SLUGS: Record<string, string> = {
  "直角三角形": "right-triangle",
  "勾股定理": "pythagorean",
  "测量旗杆高度": "flagpole",
};

async function setup() {
  const ctx = new TestContext(TEST_DIR);
  await ctx.initUser("u1", [{ id: "math", label: "数学" }]);
  const mapService = new MapService(TEST_DIR);
  const plans = new LearningPlanService(mapService);
  const taskService = new TaskBatchService(TEST_DIR);
  return { mapService, plans, taskService };
}

async function createPlan(plans: LearningPlanService) {
  return plans.createPlan("u1", {
    goal: "学勾股定理",
    goal_concept: "勾股定理",
    overview: { purpose: "掌握勾股定理", status: "done" },
    prerequisites: [],
    concepts: [
      concept("c1", "直角三角形", [], ["intro", "exercise", "quiz"]),
      concept("c2", "勾股定理", ["c1"], ["intro", "exercise"]),
    ],
    applications: [{ id: "a1", title: "测量旗杆高度", involves: ["勾股定理"], status: "pending" }],
    extensions: [],
    status: "active",
    reuse: false,
  });
}

function reviewFinalizeMock() {
  // resume 跳过 planning，但 Phase 3 review turn 仍需 model：直接 finalize。
  // 不传则回退 createModel 用 mock 配置打真 HTTP（重试风暴）。
  return createMockModel({
    toolCalls: [{ toolName: "finalize_batch", args: { summary: "预构建收尾" } }],
  });
}

async function pollToTerminal(batchId: string) {
  let summary = await queryBatchJob("u1", TEST_DIR, batchId);
  for (let i = 0; i < 150 && summary.status !== "completed" && summary.status !== "failed"; i++) {
    await new Promise((r) => setTimeout(r, 100));
    summary = await queryBatchJob("u1", TEST_DIR, batchId);
  }
  return summary;
}

describe("V5b 预构建真链路", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("建计划→prebuild→后台跑完→slots全回填→prebuild completed", async () => {
    const { mapService, plans, taskService } = await setup();
    const plan = await createPlan(plans);

    // runner 桩：生产同源形状（resumeFrom 续跑），fire-and-forget + 外层 poll
    const started = startPrebuildBatch(
      {
        dataDir: TEST_DIR, userId: "u1", plans, mapService, taskService,
        sessionId: "sess-v5",
        runner: ({ batchId, userRequest }) => {
          void runOrchestrator({
            userId: "u1", dataDir: TEST_DIR, userRequest,
            parentSessionId: "sess-v5", llmConfig: mockLlmConfig(),
            plannerModelOverride: reviewFinalizeMock(),
            subAgentModelOverride: createMockModel({ text: "建页报告" }),
            resumeFrom: { batchId },
          });
        },
        idGen: () => "prebuild-v5b-happy",
      },
      { planId: plan.id, scope: "full", slugs: SLUGS },
    );
    const { batch_id: batchId, task_count } = await started;
    // fixture 里 c1= intro+exercise+quiz、c2= intro+exercise；exercise 不再建页
    // （2026-10-05 产品决策），故 c1 出 2 页 + c2 出 1 页 + 应用 1 页 = 4。
    assert.equal(task_count, 4, "c1(讲解+测验) + c2(讲解) + 应用 = 4 spec");

    const summary = await pollToTerminal(batchId);
    assert.equal(summary.status, "completed");
    assert.equal(summary.failed, 0);
    assert.equal(summary.completed, 5, "root + 4 页");

    // sidecar slots 与 tasks 1:1
    const sidecar = await fse.readJson(path.join(TEST_DIR, "u1", "tasks", `${batchId}.prebuild.json`));
    assert.equal(sidecar.slots.length, 4);
    const batch = await taskService.readBatch("u1", batchId);
    for (const slot of sidecar.slots) {
      const t = Object.values(batch.tasks).find((x) => x.spec.inputs.nodeId === slot.node_id);
      assert.ok(t, `slot ${slot.node_id} 应有对应 task`);
      assert.equal(t.status, "completed");
    }

    // 回填模拟：slots node_id 写回 plan（concept-task intro 回填 entry.node_id + task.node_id）
    const filled = await plans.getPlan("u1", plan.id);
    assert.ok(filled);
    for (const slot of sidecar.slots) {
      if (slot.kind !== "concept-task") continue;
      const c = filled.concepts.find((x) => x.id === slot.concept_id);
      const t = c?.tasks[slot.task_index ?? -1];
      if (t) t.node_id = slot.node_id;
      if (t?.task_type === "intro" && c && !c.node_id) c.node_id = slot.node_id;
    }
    // 只校验真正建了页的任务：exercise（不再建页）与 review（从不建页）本就没有 node_id
    const built = filled.concepts
      .flatMap((c) => c.tasks)
      .filter((t) => t.task_type === "intro" || t.task_type === "quiz");
    const unfilled = built.filter((t) => !t.node_id);
    assert.equal(unfilled.length, 0, "已建页任务的槽位应全回填");

    // trace 建档可查
    const trace = await readTraceLog(TEST_DIR, "u1", batch.traceId);
    assert.ok(trace.some((e) => e.event === "prebuild_batch_created"), "trace 应有创建事件");

    await plans.setPrebuild("u1", plan.id, { batch_id: batchId, scope: "full", status: "completed" });
    const done = await plans.getPlan("u1", plan.id);
    assert.equal(done?.prebuild?.status, "completed");
  });

  it("单任务注入失败→completed带1failed→失败形态取证（C系列缺口备案）", async () => {
    const { mapService, plans, taskService } = await setup();
    const plan = await createPlan(plans);

    let calls = 0;
    const flaky = createMockModel({
      text: "建页报告",
      onBeforeStream: async () => {
        calls++;
        if (calls === 1) throw new Error("v5 瞬时故障注入");
      },
    });

    const { batch_id: batchId } = await startPrebuildBatch(
      {
        dataDir: TEST_DIR, userId: "u1", plans, mapService, taskService,
        sessionId: "sess-v5",
        runner: ({ batchId: bid, userRequest }) => {
          void runOrchestrator({
            userId: "u1", dataDir: TEST_DIR, userRequest,
            parentSessionId: "sess-v5", llmConfig: mockLlmConfig(),
            concurrency: 1, plannerModelOverride: reviewFinalizeMock(),
            subAgentModelOverride: flaky,
            resumeFrom: { batchId: bid },
          });
        },
        idGen: () => "prebuild-v5b-fail",
      },
      { planId: plan.id, scope: "full", slugs: SLUGS },
    );

    const summary = await pollToTerminal(batchId);
    assert.equal(summary.status, "completed", "失败不阻塞整体");
    assert.equal(summary.failed, 1);
    // O4 取证：失败 report 是人类可读字符串（转译表口径，禁 JSON 原文漏出）
    const batch = await taskService.readBatch("u1", batchId);
    const failed = Object.values(batch.tasks).filter((t) => t.status === "failed");
    assert.equal(failed.length, 1);
    assert.equal(typeof failed[0].result?.report, "string");
    assert.ok((failed[0].result?.report.length ?? 0) > 0);
  });
});
