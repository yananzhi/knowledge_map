/**
 * c5-bridge-flow.test.ts — C5 Bridge 双 turn 流程（TDD，全 mock）。
 *
 * turn1：激活 learning → run2 调 freeze_plan_for_build → 确认单 pending + 收尾。
 * turn2（同会话“开始建”）：激活 learning → run2 对接确认单调 confirm_plan_build →
 *   批量启动（running 落盘）+ Decision decided + plan.prebuild 挂载。
 * 后台引擎完成与回填由 V5b harness 覆盖，此处不断言终态。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { executeAgentFlow, type AgentFlowInput } from "./agent-flow.js";
import { createMockModel } from "./mock-llm.js";
import { ChatService } from "../services/chat-service.js";
import { MapService } from "../services/map-service.js";
import { LearningPlanService } from "../services/learning-plan-service.js";
import { TaskBatchService } from "../services/task-batch-service.js";
import { TestContext } from "./test-context.js";
import { listPendingDecisions } from "./learning-to-batch.js";
import { removeDirWithRetry } from "../_test-utils.js";
import type { SSEEvent } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), `data-test-c5-${process.pid}-${Date.now()}`);

function llmConfig() {
  return {
    protocol: "openai",
    provider: "mock",
    model: "mock-model",
    api_key: "test-key",
    base_url: "http://localhost",
  };
}

async function setupUser(userId: string): Promise<void> {
  const ctx = new TestContext(TEST_DIR);
  await ctx.initUser(userId, [{ id: "math", label: "数学" }]);
  const index = await ctx.chatService.readIndex(userId);
  if (!index.active_session_id) {
    await ctx.chatService.createSession(userId);
  }
}

async function collectSSEEvents(
  generator: AsyncGenerator<SSEEvent>,
): Promise<SSEEvent[]> {
  const events: SSEEvent[] = [];
  for await (const e of generator) events.push(e);
  return events;
}

function toolStarts(events: SSEEvent[]): string[] {
  return events.filter((e) => e.type === "tool_call_start")
    .map((e) => (e as { tool_name?: unknown }).tool_name as string);
}

async function makePlan(userId: string): Promise<string> {
  const mapService = new MapService(TEST_DIR);
  const plans = new LearningPlanService(mapService);
  const plan = await plans.createPlan(userId, {
    goal: "学习勾股定理",
    goal_concept: "勾股定理",
    overview: { purpose: "入门", status: "pending" },
    prerequisites: [],
    concepts: [
      { id: "c1", parent_id: null, concept: "勾股定理", depends_on: [], tasks: [{ task_type: "intro", target_concept: "勾股定理" }] },
    ],
  } as never);
  return plan.id;
}

describe("C5 bridge 双 turn（freeze→confirm）", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("turn1 freeze 建单 + turn2 confirm 起批量（pending→decided，plan 挂载）", async () => {
    await setupUser("u1");
    const planId = await makePlan("u1");

    // ---- turn1：冻结 ----
    const m1 = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "activate_skill", args: { skill: "learning", reason: "系统学习" } }] },
        { text: "进入系统学习规划" },
        { toolCalls: [{ toolName: "freeze_plan_for_build", args: { plan_id: planId, scope: "full" } }] },
        { text: "计划已冻结，请确认是否开始建页" },
      ],
    });
    const e1 = await collectSSEEvents(executeAgentFlow({
      userId: "u1", userMessage: "计划没问题，全部页面都提前建好吧", dataDir: TEST_DIR,
      llmConfig: llmConfig(), modelOverride: m1 as never,
      skillBatch: true,
    } satisfies AgentFlowInput));
    assert.ok(toolStarts(e1).includes("freeze_plan_for_build"), "run2 应调 freeze");
    assert.equal(e1.filter((e) => e.type === "done").length, 1);
    const pending = await listPendingDecisions(TEST_DIR, "u1");
    assert.equal(pending.length, 1, "确认单 pending");
    const decisionId = pending[0].id;

    // ---- turn2：确认 ----
    const m2 = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "activate_skill", args: { skill: "learning", reason: "确认建页" } }] },
        { text: "收到确认，对接确认单" },
        { toolCalls: [{ toolName: "confirm_plan_build", args: { decision_id: decisionId } }] },
        { text: "批量任务已在后台启动" },
      ],
    });
    const e2 = await collectSSEEvents(executeAgentFlow({
      userId: "u1", userMessage: "开始建吧", dataDir: TEST_DIR,
      llmConfig: llmConfig(), modelOverride: m2 as never,
      // confirm 默认 runner 会真跑后台（mock 下撞网络卡死）：此处只验建单/挂载，noop 隔离
      skillBatch: { prebuildRunner: () => {} },
    } satisfies AgentFlowInput));
    assert.ok(toolStarts(e2).includes("confirm_plan_build"), "run2 应对接确认单启动");
    assert.equal(e2.filter((e) => e.type === "done").length, 1);
    assert.equal((await listPendingDecisions(TEST_DIR, "u1")).length, 0, "确认后退出 pending");

    const plans = new LearningPlanService(new MapService(TEST_DIR));
    const reread = await plans.getPlan("u1", planId);
    assert.ok((reread?.prebuild?.batch_id ?? "").length > 0, "plan 挂载 batch");
    assert.equal(reread?.prebuild?.status, "running");
    const batch = await new TaskBatchService(TEST_DIR).readBatch("u1", reread?.prebuild?.batch_id ?? "");
    assert.equal(batch.status, "running", "批量后台启动（完成度由 V5b harness 覆盖）");
  });
});
