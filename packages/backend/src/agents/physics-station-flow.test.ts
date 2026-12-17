import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { executeAgentFlow } from "./agent-flow.js";
import { createMockModel } from "./mock-llm.js";
import { TestContext } from "./test-context.js";
import { TaskBatchService } from "../services/task-batch-service.js";
import { queryBatchJob } from "./orchestrator/background-batch.js";
import { removeDirWithRetry } from "../_test-utils.js";
import { LearningPlanService } from "../services/learning-plan-service.js";
import { MapService } from "../services/map-service.js";
import { readTraceLog } from "./trace.js";

describe("物理逐站 Skill 与后台建页协作", () => {
  it("用户授权建页后，知识点纲要交给后台逐个生成", async () => {
    const dir = path.join(process.cwd(), `data-test-physics-outline-deferred-${process.pid}-${Date.now()}`);
    const userId = "u1";
    try {
      const ctx = new TestContext(dir);
      await ctx.initUser(userId, [{ id: "physics", label: "物理" }]);
      await ctx.chatService.createSession(userId);
      const plans = new LearningPlanService(new MapService(dir));
      const plan = await plans.createPlan(userId, {
        goal: "学习浮力", goal_concept: "浮力", overview: { purpose: "入门", status: "pending" }, prerequisites: [],
        concepts: [{ id: "buoyancy", parent_id: null, concept: "浮力", depends_on: [], tasks: [{ task_type: "intro", target_concept: "浮力" }] }],
      } as never);
      const model = createMockModel({ multiRound: [
        { toolCalls: [
          { toolName: "activate_skill", args: { skill: "learning", reason: "学习计划" } },
          { toolName: "activate_skill", args: { skill: "physics-station-teaching", reason: "精讲" } },
        ] },
        { text: "准备建页。" },
        { toolCalls: [{ toolName: "advance_learning_plan", args: { plan_id: plan.id, action: {
          type: "prebuild", scope: "first", slugs: { "浮力": "buoyancy" },
        } } }] },
        { text: "已启动。" },
      ] });
      const events = [];
      for await (const event of executeAgentFlow({ userId, userMessage: "系统学习浮力并建立页面", dataDir: dir,
        llmConfig: {}, modelOverride: model as never, skillBatch: { prebuildRunner: () => {} } })) events.push(event);
      assert.ok(events.some((e) => e.type === "tool_call_end" && e.result.tool_name === "advance_learning_plan" && e.result.result === "success"));
      const saved = await plans.getPlan(userId, plan.id);
      assert.ok(saved?.prebuild?.batch_id);
      const sidecar = await fse.readJson(path.join(dir, userId, "tasks", `${saved.prebuild.batch_id}.prebuild.json`));
      assert.equal(sidecar.physics_deep_teaching, true);
    } finally {
      await removeDirWithRetry(dir);
    }
  });
  it("用户明确系统学习且模型漏选 learning 时，先进入学习计划执行轮", async () => {
    const dir = path.join(process.cwd(), `data-test-physics-auto-learning-${process.pid}-${Date.now()}`);
    const userId = "u1";
    try {
      const ctx = new TestContext(dir);
      await ctx.initUser(userId, [{ id: "physics", label: "物理" }]);
      await ctx.chatService.createSession(userId);
      const model = createMockModel({ multiRound: [
        { toolCalls: [
          { toolName: "activate_skill", args: { skill: "physics-station-teaching", reason: "物理精讲" } },
          { toolName: "activate_skill", args: { skill: "batch", reason: "多页面" } },
        ] },
        { text: "准备学习计划。" },
        { toolCalls: [{ toolName: "list_learning_plans", args: {} }] },
        { text: "先规划学习。" },
      ] });
      const events = [];
      for await (const event of executeAgentFlow({ userId, userMessage: "系统学习力学并精讲", dataDir: dir,
        llmConfig: {}, modelOverride: model as never, skillBatch: true })) events.push(event);
      const done = events.find((event) => event.type === "done");
      assert.ok(done?.trace_id);
      const trace = await readTraceLog(dir, userId, done.trace_id);
      assert.ok(trace.some((event) => event.event === "tool_call_end" && event.tool_name === "list_learning_plans" && event.result === "success"));
      assert.ok(!events.some((event) => event.type === "tool_call_start" && event.tool_name === "start_batch"));
    } finally {
      await removeDirWithRetry(dir);
    }
  });
  it("学习计划预构建启动后，不再进入逐站独立轮重复写入", async () => {
    const dir = path.join(process.cwd(), `data-test-physics-learning-${process.pid}-${Date.now()}`);
    const userId = "u1";
    try {
      const ctx = new TestContext(dir);
      await ctx.initUser(userId, [{ id: "physics", label: "物理" }]);
      await ctx.chatService.createSession(userId);
      const plans = new LearningPlanService(new MapService(dir));
      const plan = await plans.createPlan(userId, {
        goal: "学习浮力", goal_concept: "浮力", overview: { purpose: "入门", status: "pending" }, prerequisites: [],
        concepts: [{ id: "c1", parent_id: null, concept: "浮力", depends_on: [], tasks: [{ task_type: "intro", target_concept: "浮力" }] }],
      } as never);
      const model = createMockModel({ multiRound: [
        { toolCalls: [
          { toolName: "activate_skill", args: { skill: "learning", reason: "学习计划" } },
          { toolName: "activate_skill", args: { skill: "physics-station-teaching", reason: "逐站讲解" } },
        ] },
        { text: "已接单。" },
        { toolCalls: [{ toolName: "advance_learning_plan", args: { plan_id: plan.id, action: {
          type: "prebuild", scope: "first", slugs: { "浮力": "buoyancy" },
          physics_outlines: { c1: { concept: "浮力", children: [
            { id: "buoyancy-origin", title: "浮力的产生", objective: "理解浮力", scope: "液体压力差" },
            { id: "buoyancy-rule", title: "浮力的大小", objective: "理解规律", scope: "排开液体的重力" },
          ] } },
        } } }] },
        { text: "预构建已启动。" },
        { toolCalls: [{ toolName: "create_node", args: { node_id: "duplicate-physics", node_label: "重复", parent_id: "physics" } }] },
        { text: "不应进入此轮。" },
      ] });
      const events = [];
      for await (const event of executeAgentFlow({
        userId, userMessage: "系统学习浮力并建立页面", dataDir: dir,
        llmConfig: {}, modelOverride: model as never, skillBatch: { prebuildRunner: () => {} },
      })) events.push(event);
      assert.ok(events.some((e) => e.type === "tool_call_end" && e.result.tool_name === "advance_learning_plan" && e.result.result === "success"));
      assert.ok(!events.some((e) => e.type === "tool_call_start" && e.tool_name === "create_node"));
      const savedPlan = await plans.getPlan(userId, plan.id);
      assert.ok(savedPlan?.prebuild?.batch_id);
      const batch = await new TaskBatchService(dir).readBatch(userId, savedPlan.prebuild.batch_id);
      assert.ok(batch.skillSnapshot?.inherited.some((skill) => skill.name === "physics-station-teaching"));
      const sidecar = await fse.readJson(path.join(dir, userId, "tasks", `${savedPlan.prebuild.batch_id}.prebuild.json`));
      assert.equal(sidecar.physics_deep_teaching, true);
      assert.equal(sidecar.physics_outlines, undefined, "主 Agent 提前传入纲要也由后台重新逐知识点规划");
    } finally {
      await removeDirWithRetry(dir);
    }
  });

  it("后台启动成功并冻结教学要求后，不再启动独立教学轮重复建页", async () => {
    const dir = path.join(process.cwd(), `data-test-physics-station-${process.pid}-${Date.now()}`);
    const userId = "u1";
    try {
      const ctx = new TestContext(dir);
      await ctx.initUser(userId, [{ id: "physics", label: "物理" }]);
      await ctx.chatService.createSession(userId);
      const model = createMockModel({ multiRound: [
        { toolCalls: [
          { toolName: "activate_skill", args: { skill: "batch", reason: "建多个页面" } },
          { toolName: "activate_skill", args: { skill: "physics-station-teaching", reason: "物理逐站" } },
        ] },
        { text: "已接单。" },
        { toolCalls: [{ toolName: "start_batch", args: { user_request: "物理逐站讲解" } }] },
        { text: "已启动后台批次。" },
        { toolCalls: [{ toolName: "create_node", args: { node_id: "duplicate-physics", node_label: "重复", parent_id: "physics" } }] },
        { text: "不应进入此轮。" },
      ] });
      const planner = createMockModel({ multiRound: [
        { text: "[]" },
        { toolCalls: [{ toolName: "write_subtask_spec", args: {
          taskId: "task-one", type: "explore", description: "探索", acceptanceCriteria: [], parentId: "root", inputs: {},
        } }] },
        { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
        { text: "done" },
      ], subsequentResponse: { toolCalls: [{ toolName: "finalize_batch", args: { summary: "ok" } }] } });
      const events = [];
      for await (const event of executeAgentFlow({
        userId, userMessage: "批量创建物理逐站讲解", dataDir: dir,
        llmConfig: {}, modelOverride: model as never,
        skillBatch: { plannerModelOverride: planner, subAgentModelOverride: createMockModel({ text: "完成" }), skipTerminalFollowup: true, skipMilestones: true },
      })) events.push(event);
      assert.ok(events.some((e) => e.type === "tool_call_end" && e.result.tool_name === "start_batch" && e.result.result === "success"));
      assert.ok(!events.some((e) => e.type === "tool_call_start" && e.tool_name === "create_node"));
      const service = new TaskBatchService(dir);
      const [batchId] = await service.listBatches(userId);
      assert.ok(batchId);
      const saved = await service.readBatch(userId, batchId);
      assert.ok(saved.skillSnapshot?.inherited.some((s) => s.name === "physics-station-teaching"));
      let batch = await queryBatchJob(userId, dir, batchId);
      for (let i = 0; i < 150 && batch.status !== "completed" && batch.status !== "failed"; i++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        batch = await queryBatchJob(userId, dir, batchId);
      }
      assert.equal(batch.status, "completed");
    } finally {
      await removeDirWithRetry(dir);
    }
  });
});
