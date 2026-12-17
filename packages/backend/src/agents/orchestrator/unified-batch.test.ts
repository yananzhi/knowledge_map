/**
 * unified-batch.test.ts — B7 合一入口（一期）mock e2e（0 token）。
 *
 * ① prebuild 经统一入口+统一后台跑完：plan.prebuild 由 reconciler 尾置 completed
 *    （直写 setPrebuild 已删，同结果）；sidecar slots 全 completed；S-N1 marker 不落盘（隔离）。
 * ② generic 经统一入口委托 startBatchJob：planning→dispatch 跑完 completed。
 * ③ 参数缺失大声拒绝。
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
import { startUnifiedBatch, startUnifiedPrebuildPlanning } from "./unified-batch.js";
import { materializePrebuildAfterPlanning } from "../../services/learning-prebuild-service.js";
import { createBatchRecord } from "./orchestrator.js";
import { reconcilePrebuildBatches, resumePrebuildPlanningBatches } from "./resume.js";
import { readTraceLog } from "../trace.js";
import { queryBatchJob } from "./background-batch.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import { preparePhysicsOutlines } from "./physics-outline-planning.js";
import type { LLMConfig } from "../../services/llm/llm.js";

const TEST_DIR = path.join(process.cwd(), `data-test-unified-batch-${process.pid}-${Date.now()}`);
const USER = "u1";

function mockLlmConfig(): LLMConfig {
  return {
    protocol: "openai",
    provider: "mock",
    model: "mock-model",
    api_key: "test-key",
    base_url: "http://localhost",
  };
}

function concept(id: string, name: string, kinds: Array<"intro" | "quiz">) {
  return {
    id, parent_id: null, concept: name,
    mastery: "unknown" as const, is_prerequisite: false, depends_on: [],
    status: "pending" as const,
    tasks: kinds.map((k) => ({ task_type: k, target_concept: name, status: "pending" as const })),
  };
}

async function setup() {
  const ctx = new TestContext(TEST_DIR);
  await ctx.initUser(USER, [{ id: "math", label: "数学" }]);
  const mapService = new MapService(TEST_DIR);
  const plans = new LearningPlanService(mapService);
  const taskService = new TaskBatchService(TEST_DIR);
  return { mapService, plans, taskService };
}

async function pollToTerminal(batchId: string) {
  let summary = await queryBatchJob(USER, TEST_DIR, batchId);
  for (let i = 0; i < 150 && summary.status !== "completed" && summary.status !== "failed"; i++) {
    await new Promise((r) => setTimeout(r, 100));
    summary = await queryBatchJob(USER, TEST_DIR, batchId);
  }
  return summary;
}

/**
 * reconciler 尾是后台异步的：poll 到终态后它可能还在途。用时限等 plan 同步，
 * 而不是断言一次读（否则与尾写竞态， flake）。
 */
async function pollPlanPrebuild(
  plans: LearningPlanService,
  planId: string,
  timeoutMs = 10000,
): Promise<string | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const plan = await plans.getPlan(USER, planId);
    if (plan?.prebuild?.status === "completed" || plan?.prebuild?.status === "failed") {
      return plan.prebuild.status;
    }
    if (Date.now() > deadline) return plan?.prebuild?.status;
    await new Promise((r) => setTimeout(r, 100));
  }
}

function reviewFinalizeMock() {
  return createMockModel({
    toolCalls: [{ toolName: "finalize_batch", args: { summary: "统一壳收尾" } }],
  });
}

function genericPlannerMock() {
  return createMockModel({
    multiRound: [
      { toolCalls: [{ toolName: "write_subtask_spec", args: {
        taskId: "task-1", type: "explore", description: "探索节点 A",
        acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-a" },
      } }] },
      { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
      { text: "已规划并触发派发" },
    ],
    subsequentResponse: {
      toolCalls: [{ toolName: "finalize_batch", args: { summary: "全部通过" } }],
    },
  });
}

describe("B7 unified-batch（一期：统一入口 + 统一后台）", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("物理计划逐知识点冻结纲要，恢复时复用已生成内容并按板块挂载", async () => {
    const { mapService, plans, taskService } = await setup();
    const plan = await plans.createPlan(USER, {
      goal: "系统学习力学", goal_concept: "力学", overview: { purpose: "认识力学", status: "done" }, prerequisites: [],
      concepts: [concept("gravity", "重力", ["intro"]), concept("liquid", "液体压强", ["intro"])],
    } as never);
    const snapshot = { version: 1 as const, always: "", inherited: [{ name: "physics-station-teaching", instructions: "精讲知识点" }], manifest: [], manifestVersion: "test" };
    const start = await startUnifiedPrebuildPlanning(
      { dataDir: TEST_DIR, userId: USER, plans, mapService, taskService, sessionId: "session" },
      { planId: plan.id, scope: "full", slugs: { 力学: "mechanics", 重力: "gravity", 液体压强: "liquid-pressure" },
        physicsGroups: { gravity: { id: "forces", label: "力的基本认识" }, liquid: { id: "pressure", label: "压强" } },
        skillSnapshot: snapshot, runner: () => {} },
    );
    const sidecarPath = path.join(TEST_DIR, USER, "tasks", `${start.batch_id}.prebuild.json`);
    const sidecar = await fse.readJson(sidecarPath);
    sidecar.physics_outlines = { gravity: { concept: "重力", children: [
      { id: "gravity-origin", title: "重力是什么", objective: "认识重力", scope: "概念" },
      { id: "gravity-direction", title: "重力的方向", objective: "理解方向", scope: "竖直向下" },
    ] } };
    await fse.writeJson(sidecarPath, sidecar);
    const model = createMockModel({ text: JSON.stringify({ concept: "液体压强", children: [
      { id: "liquid-origin", title: "液体压强的成因", objective: "理解成因", scope: "液体压强" },
      { id: "liquid-depth", title: "深度", objective: "确定深度", scope: "深度的测量" },
    ] }) });
    await preparePhysicsOutlines({ dataDir: TEST_DIR, userId: USER, batchId: start.batch_id, model, sessionId: "session" });
    const prepared = await fse.readJson(sidecarPath);
    assert.deepEqual(Object.keys(prepared.physics_outlines).sort(), ["gravity", "liquid"]);
    await materializePrebuildAfterPlanning({ dataDir: TEST_DIR, userId: USER, plans, mapService, taskService },
      { batchId: start.batch_id, planId: plan.id, scope: "full" });
    const frozen = await fse.readJson(sidecarPath);
    const introductions = frozen.slots.filter((slot: { kind: string; task_type: string }) => slot.kind === "concept-task" && slot.task_type === "intro");
    assert.equal(introductions.find((slot: { concept_id: string }) => slot.concept_id === "gravity").parent_node_id, "forces");
    assert.equal(introductions.find((slot: { concept_id: string }) => slot.concept_id === "liquid").parent_node_id, "pressure");
    assert.equal(frozen.slots.filter((slot: { kind: string }) => slot.kind === "physics-child").length, 4);
    const map = await mapService.readFullMap(USER);
    assert.equal(map.nodes.forces.label, "力的基本认识");
    assert.equal(map.nodes.pressure.label, "压强");
  });

  it("首批只规划第一个知识点，第二个知识点不生成纲要", async () => {
    const { mapService, plans, taskService } = await setup();
    const plan = await plans.createPlan(USER, {
      goal: "系统学习力学", goal_concept: "力学", overview: { purpose: "认识力学", status: "done" }, prerequisites: [],
      concepts: [concept("gravity", "重力", ["intro"]), concept("liquid", "液体压强", ["intro"])],
    } as never);
    const snapshot = { version: 1 as const, always: "", inherited: [{ name: "physics-station-teaching", instructions: "精讲知识点" }], manifest: [], manifestVersion: "test" };
    const start = await startUnifiedPrebuildPlanning(
      { dataDir: TEST_DIR, userId: USER, plans, mapService, taskService, sessionId: "session" },
      { planId: plan.id, scope: "first", slugs: { 力学: "mechanics", 重力: "gravity", 液体压强: "liquid-pressure" },
        physicsGroups: { gravity: { id: "forces", label: "力的基本认识" }, liquid: { id: "pressure", label: "压强" } },
        skillSnapshot: snapshot, runner: () => {} },
    );
    const model = createMockModel({ text: JSON.stringify({ concept: "重力", children: [
      { id: "gravity-origin", title: "重力是什么", objective: "认识重力", scope: "概念" },
      { id: "gravity-direction", title: "重力的方向", objective: "理解方向", scope: "竖直向下" },
    ] }) });
    await preparePhysicsOutlines({ dataDir: TEST_DIR, userId: USER, batchId: start.batch_id, model, sessionId: "session" });
    await materializePrebuildAfterPlanning({ dataDir: TEST_DIR, userId: USER, plans, mapService, taskService },
      { batchId: start.batch_id, planId: plan.id, scope: "first" });
    const sidecar = await fse.readJson(path.join(TEST_DIR, USER, "tasks", `${start.batch_id}.prebuild.json`));
    assert.deepEqual(Object.keys(sidecar.physics_outlines), ["gravity"]);
    assert.ok(sidecar.slots.every((slot: { concept_id?: string }) => !slot.concept_id || slot.concept_id === "gravity"));
    const map = await mapService.readFullMap(USER);
    assert.ok(map.nodes.forces);
    assert.equal(map.nodes.pressure, undefined);
  });

  it("全量建页时板块映射缺少知识点会拒绝启动，避免悄悄平铺", async () => {
    const { mapService, plans, taskService } = await setup();
    const plan = await plans.createPlan(USER, {
      goal: "系统学习力学", goal_concept: "力学", overview: { purpose: "认识力学", status: "done" }, prerequisites: [],
      concepts: [concept("gravity", "重力", ["intro"]), concept("liquid", "液体压强", ["intro"])],
    } as never);
    await assert.rejects(() => startUnifiedPrebuildPlanning(
      { dataDir: TEST_DIR, userId: USER, plans, mapService, taskService, sessionId: "session" },
      { planId: plan.id, scope: "full", physicsGroups: { gravity: { id: "forces", label: "力的基本认识" } }, runner: () => {} },
    ), /液体压强.*板块归属/);
    assert.equal((await plans.getPlan(USER, plan.id))?.prebuild, undefined);
  });

  it("① prebuild：统一入口一次调用 → 后台跑完 → reconciler 尾置 plan completed + 无 S-N1 marker", async () => {
    const { mapService, plans, taskService } = await setup();
    const plan = await plans.createPlan(USER, {
      goal: "学分数",
      goal_concept: "分数",
      overview: { purpose: "掌握分数", status: "done" },
      prerequisites: [],
      concepts: [concept("c1", "分数", ["intro", "quiz"])],
      applications: [],
      extensions: [],
      status: "active",
      reuse: false,
    });

    const out = await startUnifiedBatch({
      kind: "prebuild",
      prebuild: {
        dataDir: TEST_DIR, userId: USER, plans, mapService, taskService,
        sessionId: "sess-unified",
        planId: plan.id,
        scope: "full",
        slugs: { "分数": "fraction" },
        llmConfig: mockLlmConfig(),
        plannerModelOverride: reviewFinalizeMock(),
        subAgentModelOverride: createMockModel({ text: "建页报告" }),
        idGen: () => "prebuild-unified-happy",
      },
    });
    assert.ok("batch_id" in out, "prebuild 入口应返回 starter 形状");
    const batchId = (out as { batch_id: string }).batch_id;

    const summary = await pollToTerminal(batchId);
    assert.equal(summary.status, "completed");
    assert.equal(summary.failed, 0);

    // reconciler 尾：plan.prebuild completed（直写已删，同结果；异步尾，用时限等）
    assert.equal(await pollPlanPrebuild(plans, plan.id), "completed", "reconciler 尾应同步 plan.prebuild=completed");

    // sidecar slots 全 completed
    const sidecar = await fse.readJson(path.join(TEST_DIR, USER, "tasks", `${batchId}.prebuild.json`));
    const batch = await taskService.readBatch(USER, batchId);
    for (const slot of sidecar.slots) {
      const t = Object.values(batch.tasks).find((x) => (x as { spec: { inputs: { nodeId?: string } } }).spec.inputs.nodeId === slot.node_id);
      assert.ok(t, `slot ${slot.node_id} 应有对应 task`);
      assert.equal((t as { status: string }).status, "completed");
    }

    // 物理隔离：prebuild 永不写 S-N1 marker
    assert.equal(
      await fse.pathExists(path.join(TEST_DIR, USER, "tasks", `${batchId}.terminal-reported.json`)),
      false,
      "prebuild 批次不得有 S-N1 terminal marker（M8-D10 物理隔离）",
    );
  });

  it("② generic：统一入口委托 startBatchJob → planning→dispatch 跑完 completed", async () => {
    await setup();
    const nodeDir = path.join(TEST_DIR, USER, "nodes", "node-a");
    await fse.ensureDir(nodeDir);
    await fse.writeFile(path.join(nodeDir, "node-a.html"), "<html><body>hi</body></html>");
    await fse.writeJson(path.join(nodeDir, "node.json"), {
      id: "node-a", label: "node-a", parent: "root", children: [],
      status: "need_review", node_type: "page", html_files: ["node-a.html"],
    });

    const out = await startUnifiedBatch({
      kind: "generic",
      generic: {
        userId: USER, dataDir: TEST_DIR, userRequest: "探索节点", parentSessionId: "sess-g",
        llmConfig: mockLlmConfig(),
        plannerModelOverride: genericPlannerMock(),
        subAgentModelOverride: createMockModel({ text: "探索报告" }),
        concurrency: 1,
        skipTerminalFollowup: true,
        skipMilestones: true,
      },
    });
    assert.ok("batchId" in out, "generic 入口应返回 Job 形状");
    const batchId = (out as { batchId: string }).batchId;
    const summary = await pollToTerminal(batchId);
    assert.equal(summary.status, "completed");
  });

  it("③ 参数缺失大声拒绝", async () => {
    await assert.rejects(
      () => startUnifiedBatch({ kind: "generic" }) as Promise<unknown>,
      /generic/,
    );
    await assert.rejects(
      () => startUnifiedBatch({ kind: "prebuild" }) as Promise<unknown>,
      /prebuild/,
    );
  });
});

describe("B7 二期：planning 后二次改写", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  async function makePlan1Concept(plans: LearningPlanService) {
    return plans.createPlan(USER, {
      goal: "学分数",
      goal_concept: "分数",
      overview: { purpose: "掌握分数", status: "done" },
      prerequisites: [],
      concepts: [concept("c1", "分数", ["intro", "quiz"])],
      applications: [],
      extensions: [],
      status: "active",
      reuse: false,
    });
  }

  function decoyPlannerMock() {
    // planner 写一个"猜"的任务（taskId 非 nodeId、无 slots 语义）+ 派发；
    // 改写必须丢弃它（审计 planner_tasks=1），装入快照树。
    return createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "write_subtask_spec", args: {
          taskId: "planner-guess-1", type: "explore", description: "planner 猜的任务",
          acceptanceCriteria: [], parentId: "root", inputs: {},
        } }] },
        { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
        { text: "规划完" },
      ],
      subsequentResponse: {
        toolCalls: [{ toolName: "finalize_batch", args: { summary: "复核通过" } }],
      },
    });
  }

  it("精讲纲要在 planning 中断后可从 sidecar 恢复并生成子任务", async () => {
    const { mapService, plans, taskService } = await setup();
    const plan = await makePlan1Concept(plans);
    const physicsOutlines = { c1: { concept: "分数", children: [
      { id: "fraction-meaning", title: "分数的意义", objective: "理解平均分", scope: "整体与部分" },
      { id: "fraction-unit", title: "分数单位", objective: "理解分数单位", scope: "分母与分子" },
    ] } };
    const started = await startUnifiedPrebuildPlanning(
      { dataDir: TEST_DIR, userId: USER, plans, mapService, taskService, sessionId: "sess-outline" },
      { planId: plan.id, scope: "first", slugs: { "分数": "fraction" }, physicsOutlines, runner: () => {} },
    );
    const sidecarPath = path.join(TEST_DIR, USER, "tasks", `${started.batch_id}.prebuild.json`);
    const frozen = await fse.readJson(sidecarPath);
    assert.deepEqual(frozen.physics_outlines, physicsOutlines);
    const result = await materializePrebuildAfterPlanning(
      { dataDir: TEST_DIR, userId: USER, plans, mapService, taskService },
      { batchId: started.batch_id, planId: plan.id, scope: "first" },
    );
    assert.equal(result.replaced, true);
    const batch = await taskService.readBatch(USER, started.batch_id);
    assert.equal(batch.tasks["fraction-meaning"]?.spec.inputs.parentId, "fraction-intro");
    assert.equal(batch.tasks["fraction-unit"]?.spec.inputs.parentId, "fraction-intro");
  });

  it("④ materialize：planning 空批次 → 快照树 + sidecar；幂等跳过；挂载不符跳过", async () => {
    const { mapService, plans, taskService } = await setup();
    const plan = await makePlan1Concept(plans);
    const { batchId } = await createBatchRecord({
      userId: USER, dataDir: TEST_DIR, userRequest: "预构建学习计划「学分数」全部页面", parentSessionId: "sess-m",
    });
    await plans.setPrebuild(USER, plan.id, { batch_id: batchId, scope: "full", status: "running" });
    await fse.ensureDir(path.join(TEST_DIR, USER, "tasks"));
    await fse.writeJson(path.join(TEST_DIR, USER, "tasks", `${batchId}.prebuild.json`), {
      plan_id: plan.id, scope: "full", slots: [],
    });

    const deps = { dataDir: TEST_DIR, userId: USER, plans, mapService, taskService };
    const first = await materializePrebuildAfterPlanning(deps, {
      batchId, planId: plan.id, scope: "full", slugs: { "分数": "fraction" },
    });
    assert.equal(first.replaced, true);
    assert.equal(first.reason, "materialized");
    assert.equal(first.taskCount, 2, "1 概念 × (讲解+测验) = 2 页");
    assert.equal(first.plannerTaskCount, 0, "planning 空批次无 planner 产物");

    const batch = await taskService.readBatch(USER, batchId);
    const ids = Object.values(batch.tasks).map((t) => (t as { id: string }).id).sort();
    assert.ok(ids.includes("fraction-intro") || ids.some((id) => id.startsWith("fraction")),
      `任务树 taskId 应为 nodeId 形态，实际: ${ids.join(",")}`);
    const sidecar = await fse.readJson(path.join(TEST_DIR, USER, "tasks", `${batchId}.prebuild.json`));
    assert.equal(sidecar.slots.length, 2, "sidecar slots 与 specs 1:1");

    // 幂等：已有非空 sidecar → 跳过
    const second = await materializePrebuildAfterPlanning(deps, {
      batchId, planId: plan.id, scope: "full", slugs: { "分数": "fraction" },
    });
    assert.equal(second.replaced, false);
    assert.equal(second.reason, "sidecar-exists");

    // 挂载不符 → 跳过（需先清 sidecar 触发改写分支）
    await fse.writeJson(path.join(TEST_DIR, USER, "tasks", `${batchId}.prebuild.json`), {
      plan_id: plan.id, scope: "full", slots: [],
    });
    await plans.setPrebuild(USER, plan.id, { batch_id: "other-batch", scope: "full", status: "running" });
    const third = await materializePrebuildAfterPlanning(deps, {
      batchId, planId: plan.id, scope: "full", slugs: { "分数": "fraction" },
    });
    assert.equal(third.replaced, false);
    assert.equal(third.reason, "batch-mismatch");
  });

  it("⑤ 端到端：planner 诱饵任务被改写丢弃 → 快照树跑完 → 回填 + plan completed + 无 marker", async () => {
    const { mapService, plans, taskService } = await setup();
    const plan = await makePlan1Concept(plans);

    const out = await startUnifiedBatch({
      kind: "prebuild",
      prebuild: {
        dataDir: TEST_DIR, userId: USER, plans, mapService, taskService,
        sessionId: "sess-rewrite",
        planId: plan.id,
        scope: "full",
        slugs: { "分数": "fraction" },
        llmConfig: mockLlmConfig(),
        plannerModelOverride: decoyPlannerMock(),
        subAgentModelOverride: createMockModel({ text: "建页报告" }),
      },
    });
    assert.ok("batch_id" in out);
    const batchId = (out as { batch_id: string }).batch_id;

    const summary = await pollToTerminal(batchId);
    assert.equal(summary.status, "completed");
    assert.equal(summary.failed, 0);

    // 改写证据：planner 诱饵不在终态树里，快照 nodeId 在
    const batch = await taskService.readBatch(USER, batchId);
    const ids = Object.values(batch.tasks).map((t) => (t as { id: string }).id);
    assert.ok(!ids.includes("planner-guess-1"), `诱饵任务应被改写丢弃，实际: ${ids.join(",")}`);
    assert.ok(ids.some((id) => id.includes("fraction")), `快照 nodeId 任务应在，实际: ${ids.join(",")}`);

    // trace 审计事件
    const trace = await readTraceLog(TEST_DIR, USER, batch.traceId);
    const mat = trace.find((e) => (e as { event?: string }).event === "prebuild_materialized");
    assert.ok(mat, "trace 应有 prebuild_materialized 审计事件");
    assert.equal((mat as { replaced?: boolean }).replaced, true);
    assert.equal((mat as { planner_tasks?: number }).planner_tasks, 1, "planner 产物计数应为 1（审计对照）");

    // 回填（真实 followup onProgress）+ plan completed（reconciler 尾，异步，用时限等）
    assert.equal(await pollPlanPrebuild(plans, plan.id), "completed");
    const done = await plans.getPlan(USER, plan.id);
    const task0 = done?.concepts[0]?.tasks[0] as { node_id?: string } | undefined;
    assert.ok(task0?.node_id, "首槽位应已回填 node_id");

    // 物理隔离
    assert.equal(
      await fse.pathExists(path.join(TEST_DIR, USER, "tasks", `${batchId}.terminal-reported.json`)),
      false,
      "prebuild 批次不得有 S-N1 terminal marker",
    );
  });

  it("⑥ 重启打捞：planning 中断批次（空 sidecar）→ 续跑改写到终态 → reconcile 收敛", async () => {
    const { mapService, plans, taskService } = await setup();
    const plan = await makePlan1Concept(plans);

    // starter 建 planning 批次但不跑（runner 桩），模拟 planning 中崩溃
    const started = await startUnifiedPrebuildPlanning(
      { dataDir: TEST_DIR, userId: USER, plans, mapService, taskService, sessionId: "sess-salvage" },
      {
        planId: plan.id, scope: "full", slugs: { "分数": "fraction" },
        runner: () => {},
      },
    );
    const stalled = await taskService.readBatch(USER, started.batch_id);
    assert.equal(stalled.status, "planning", "planning 批次应停在 planning");

    const acted = await resumePrebuildPlanningBatches(USER, TEST_DIR, mockLlmConfig(), {
      plannerModelOverride: reviewFinalizeMock(),
      subAgentModelOverride: createMockModel({ text: "建页报告" }),
    });
    assert.ok(acted.some((a) => a.startsWith(`${started.batch_id}:`)), `应打捞该批次，实际: ${acted.join(",")}`);

    // 打捞内 await 跑完（非 fire-and-forget）→ 已终态；reconcile 收敛 plan + 回填
    const summary = await pollToTerminal(started.batch_id);
    assert.ok(summary.status === "completed" || summary.status === "failed", `应终态，实际 ${summary.status}`);
    const reconciled = await reconcilePrebuildBatches(USER, TEST_DIR);
    assert.ok(reconciled.some((a) => a.startsWith(`${started.batch_id}:`)), "reconcile 应同步终态");
    const done = await plans.getPlan(USER, plan.id);
    assert.equal(done?.prebuild?.status, "completed");
  });
});
