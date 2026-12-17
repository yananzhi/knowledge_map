/**
 * v6-failure-paths.test.ts — B 项失败路径 mock 先行（0 token，全 mock）。
 *
 * 11 轮 Loop 几乎全成功 batch，失败无人见过真形态。V5b 只验成功链 +
 * 单失败形态取证，生产尾巴（runner setPrebuild + 失败清单进会话）从未执行，
 * 全败终态零覆盖。本文件三场景：
 * 1. prebuild 单失败 → completed 带 1 failed → plan.prebuild=completed +
 *    失败清单进会话（C5 失败上报）。
 * 2. prebuild 全败 → batch failed → plan.prebuild=failed + 失败清单进会话。
 * 3. 普通 batch 全败 → batch failed 终态 + batch_done 失败文案可读（含失败任务）。
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createMockModel } from "../mock-llm.js";
import { TestContext } from "../test-context.js";
import { MapService } from "../../services/map-service.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { LearningPlanService } from "../../services/learning-plan-service.js";
import { ChatService } from "../../services/chat-service.js";
import { startPrebuildBatch } from "../../services/learning-prebuild-service.js";
import { runPrebuildBatchInBackground } from "../prebuild-runner.js";
import { startBatchJob, queryBatchJob } from "./background-batch.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import type { LLMConfig } from "../../services/llm/llm.js";
import type { BatchProgressEvent } from "./progress-types.js";

const TEST_DIR = path.join(process.cwd(), `data-test-v6-fail-${process.pid}`);

function mockLlmConfig(): LLMConfig {
  return {
    protocol: "openai",
    provider: "mock",
    model: "mock-model",
    api_key: "test-key",
    base_url: "http://localhost",
  };
}

function concept(id: string, name: string) {
  return {
    id, parent_id: null, concept: name,
    mastery: "unknown" as const, is_prerequisite: false, depends_on: [],
    status: "pending" as const,
    tasks: [{ task_type: "intro" as const, target_concept: name, status: "pending" as const }],
  };
}

const SLUGS: Record<string, string> = {
  "直角三角形": "right-triangle",
  "勾股定理": "pythagorean",
};

async function setup() {
  const ctx = new TestContext(TEST_DIR);
  await ctx.initUser("u1", [{ id: "math", label: "数学" }]);
  const mapService = new MapService(TEST_DIR);
  const plans = new LearningPlanService(mapService);
  const taskService = new TaskBatchService(TEST_DIR);
  const chatService = new ChatService(TEST_DIR);
  // explore 子 agent 读节点 HTML：seed 两节点（失败靠 mock 抛错，与节点无关）
  for (const nodeId of ["node-a", "node-b"]) {
    await mapService.addNode("u1", "math", { id: nodeId, label: nodeId });
    await mapService.addHtmlFile("u1", nodeId, `${nodeId}.html`,
      `<!DOCTYPE html><html><head><title>T</title></head><body><div id="a"></div></body></html>`);
  }
  return { plans, taskService, chatService };
}

async function createPlan(plans: LearningPlanService) {
  return plans.createPlan("u1", {
    goal: "学勾股定理",
    goal_concept: "勾股定理",
    overview: { purpose: "掌握勾股定理", status: "done" },
    prerequisites: [],
    concepts: [concept("c1", "直角三角形"), concept("c2", "勾股定理")],
    applications: [],
    extensions: [],
    status: "active",
    reuse: false,
  });
}

/** review 直接 finalize（部分成功可收尾用）。 */
function reviewFinalizeMock() {
  return createMockModel({
    toolCalls: [{ toolName: "finalize_batch", args: { summary: "预构建收尾" } }],
  });
}

/** review 纯文本不 finalize（全败走 auto_settle 用）。 */
function reviewTextOnlyMock() {
  return createMockModel({ text: "审核不通过：子任务全部失败，无可收尾内容" });
}

async function pollToTerminal(batchId: string) {
  let summary = await queryBatchJob("u1", TEST_DIR, batchId);
  for (let i = 0; i < 200 && summary.status !== "completed" && summary.status !== "failed"; i++) {
    await new Promise((r) => setTimeout(r, 100));
    summary = await queryBatchJob("u1", TEST_DIR, batchId);
  }
  return summary;
}

/** 生产尾巴是后台跑的：poll plan.prebuild 到非 running。 */
async function pollPlanPrebuild(plans: LearningPlanService, planId: string) {
  for (let i = 0; i < 200; i++) {
    const plan = await plans.getPlan("u1", planId);
    if (plan?.prebuild?.status && plan.prebuild.status !== "running") return plan.prebuild.status;
    await new Promise((r) => setTimeout(r, 100));
  }
  return "timeout";
}

async function sessionTexts(chatService: ChatService, sessionId: string): Promise<string[]> {
  const session = await chatService.readSession("u1", sessionId);
  return (session?.messages ?? []).map((m) => m.content);
}

/**
 * O2：会话消息轮询读（封 B1/B2 竞态窗口）。
 *
 * `prebuild-runner.ts:84-90` 的顺序是「先 setPrebuild 终态 → 后 followup.onDone 追加会话消息」，
 * 故「plan 状态已终态」≠「失败清单已落盘」；一次性读会话会与后台 tail 竞态（全量并发下偶发 0 消息）。
 * probe 注入是为了让单测能复现这个时序窗口；返回最后一次观测到的消息列表，断言失败时可直接报告现场。
 */
async function pollSessionText(
  probe: () => Promise<string[]>,
  accept: (text: string) => boolean,
  options: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<{ hit: string | undefined; texts: string[]; reads: number }> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const intervalMs = options.intervalMs ?? 50;
  const deadline = Date.now() + timeoutMs;
  let texts: string[] = [];
  let reads = 0;
  for (;;) {
    texts = await probe();
    reads += 1;
    const hit = texts.find(accept);
    if (hit !== undefined || Date.now() >= deadline) return { hit, texts, reads };
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

describe("B 项失败路径（mock 先行）", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("B1 prebuild 单失败 → completed+1failed → plan completed + 失败清单进会话", async () => {
    const { plans, taskService, chatService } = await setup();
    const plan = await createPlan(plans);
    const session = await chatService.createSession("u1");

    let calls = 0;
    const flaky = createMockModel({
      text: "建页报告",
      onBeforeStream: async () => {
        calls++;
        if (calls === 1) throw new Error("v6 B1 故障注入");
      },
    });

    const { batch_id: batchId } = await startPrebuildBatch(
      {
        dataDir: TEST_DIR, userId: "u1", plans,
        mapService: new MapService(TEST_DIR), taskService,
        sessionId: session.id,
        runner: ({ batchId: bid, userRequest }) => {
          runPrebuildBatchInBackground({
            userId: "u1", dataDir: TEST_DIR, sessionId: session.id,
            batchId: bid, userRequest, planId: plan.id, scope: "full",
            llmConfig: mockLlmConfig() as never,
            concurrency: 1,
            plannerModelOverride: reviewFinalizeMock(),
            subAgentModelOverride: flaky,
          });
        },
        idGen: () => "prebuild-v6-b1",
      },
      { planId: plan.id, scope: "full", slugs: SLUGS },
    );

    const summary = await pollToTerminal(batchId);
    assert.equal(summary.status, "completed", "单失败不阻塞整体");
    assert.equal(summary.failed, 1);

    // 生产尾巴：plan 同步 completed（部分成功口径）
    assert.equal(await pollPlanPrebuild(plans, plan.id), "completed");

    // C5 失败上报：失败清单进会话（轮询读：setPrebuild 先于 followup.onDone 落消息，见 pollSessionText）
    const { hit, texts } = await pollSessionText(
      () => sessionTexts(chatService, session.id),
      (t) => t.includes("预构建收尾") && t.includes("1 页失败"),
    );
    assert.ok(hit, `会话应有失败清单，实际消息数=${texts.length}`);
  });

  it("B2 prebuild 全败 → batch failed → plan failed + 失败清单进会话", async () => {
    const { plans, taskService, chatService } = await setup();
    const plan = await createPlan(plans);
    const session = await chatService.createSession("u1");

    const alwaysFail = createMockModel({
      text: "建页报告",
      onBeforeStream: async () => { throw new Error("v6 B2 全败注入"); },
    });

    const { batch_id: batchId } = await startPrebuildBatch(
      {
        dataDir: TEST_DIR, userId: "u1", plans,
        mapService: new MapService(TEST_DIR), taskService,
        sessionId: session.id,
        runner: ({ batchId: bid, userRequest }) => {
          runPrebuildBatchInBackground({
            userId: "u1", dataDir: TEST_DIR, sessionId: session.id,
            batchId: bid, userRequest, planId: plan.id, scope: "full",
            llmConfig: mockLlmConfig() as never,
            concurrency: 2,
            plannerModelOverride: reviewTextOnlyMock(),
            subAgentModelOverride: alwaysFail,
          });
        },
        idGen: () => "prebuild-v6-b2",
      },
      { planId: plan.id, scope: "full", slugs: SLUGS },
    );

    const summary = await pollToTerminal(batchId);
    assert.equal(summary.status, "failed", "全败应 failed 终态");
    // queryBatchJob 含 root 占位（auto_settle 同步 root→failed）
    assert.equal(summary.failed, 3);

    // 生产尾巴：plan 同步 failed（不是永远 running）
    assert.equal(await pollPlanPrebuild(plans, plan.id), "failed");

    // 失败清单进会话：2 页失败都要点名（轮询读，理由同 B1）
    const { hit, texts } = await pollSessionText(
      () => sessionTexts(chatService, session.id),
      (t) => t.includes("预构建收尾") && t.includes("2 页失败"),
    );
    assert.ok(hit, `会话应有全败清单，实际消息数=${texts.length}`);
  });

  it("B3 普通 batch 全败 → failed 终态 + batch_done 文案可读（含失败任务）", async () => {
    await setup();
    const doneEvents: BatchProgressEvent[] = [];

    const plannerMock = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "write_subtask_spec", args: {
          taskId: "task-x", type: "explore", description: "必败任务X",
          acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-a" },
        } }] },
        { toolCalls: [{ toolName: "write_subtask_spec", args: {
          taskId: "task-y", type: "explore", description: "必败任务Y",
          acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-b" },
        } }] },
        { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
        { text: "规划完成" },
      ],
      subsequentResponse: { text: "审核不通过：子任务全部失败" },
    });
    const alwaysFail = createMockModel({
      text: "报告",
      onBeforeStream: async () => { throw new Error("v6 B3 全败注入"); },
    });

    const { batchId } = await startBatchJob({
      userId: "u1",
      dataDir: TEST_DIR,
      userRequest: "v6 B3 全败",
      parentSessionId: "sess-v6b3",
      llmConfig: mockLlmConfig(),
      concurrency: 2,
      plannerModelOverride: plannerMock,
      subAgentModelOverride: alwaysFail,
      onProgress: (e) => { doneEvents.push(e); },
    });

    const summary = await pollToTerminal(batchId);
    assert.equal(summary.status, "failed");
    // queryBatchJob 含 root 占位（auto_settle 同步 root→failed）：非 root 失败恰为 task-x/y
    assert.equal(summary.failed, 3);
    const { TaskBatchService: TBS } = await import("../../services/task-batch-service.js");
    const batch = await new TBS(TEST_DIR).readBatch("u1", batchId);
    const failedIds = Object.values(batch.tasks)
      .filter((t) => t.id !== batch.rootTaskId && t.status === "failed")
      .map((t) => t.id)
      .sort();
    assert.deepEqual(failedIds, ["task-x", "task-y"]);

    // batch_done 失败文案：点名失败任务（用户可读，不甩技术堆栈）
    const done = doneEvents.find((e) => e.type === "batch_done");
    assert.ok(done && done.type === "batch_done", "应收到 batch_done");
    if (done.type === "batch_done") {
      assert.equal(done.status, "failed");
      assert.ok(done.summary.includes("task-x") && done.summary.includes("task-y"),
        `失败文案应点名失败任务，实际: ${done.summary.slice(0, 200)}`);
    }
  });
});

/**
 * O2：封住 B1/B2 的竞态窗口（复现 → 修复的回归件）。
 *
 * 生产尾巴顺序（prebuild-runner.ts:84-90）：先 `setPrebuild(status=completed/failed)`，
 * **之后**才 `followup.onDone()` 向会话 appendMessage 写"预构建收尾"清单。测试若只等
 * plan 状态到终态就一次性读会话，就与后台 tail 天然竞态 —— 全量并发负载下偶发
 * "会话应有失败清单，实际消息数=0"。下面的用例用"消息晚于首次读取到达"复现该窗口：
 * 一次性读必然落空，轮询必须命中且不得放宽断言语义。
 */
describe("O2: 会话失败清单的轮询读取", () => {
  it("消息晚于首次读取到达时仍命中（旧的一次性读必然落空）", async () => {
    let messages: string[] = [];
    const timer = setTimeout(() => {
      messages = ["预构建收尾：1 页成功，1 页失败：勾股定理（page-pythagorean）。"];
    }, 150);
    try {
      const { hit, reads } = await pollSessionText(
        async () => messages,
        (t) => t.includes("预构建收尾") && t.includes("1 页失败"),
        { timeoutMs: 3_000, intervalMs: 20 },
      );
      assert.ok(hit, "轮询应等到晚到的失败清单");
      assert.ok(reads >= 2, `首读落空后必须重读（一次性读正是 race 根因），实际 reads=${reads}`);
    } finally {
      clearTimeout(timer);
    }
  });

  it("清单始终不出现时轮询到超时才放弃，并回报最后观测到的消息", async () => {
    const messages = ["user: 学勾股定理", "assistant: 好的"];
    const startedAt = Date.now();
    const { hit, texts } = await pollSessionText(
      async () => messages,
      (t) => t.includes("预构建收尾"),
      { timeoutMs: 200, intervalMs: 20 },
    );
    assert.equal(hit, undefined, "无清单时不得凭空命中（断言语义不放宽）");
    assert.equal(texts.length, 2, "应回报最后观测到的消息列表");
    assert.ok(Date.now() - startedAt >= 200, "应轮询到超时上限才放弃");
  });
});
