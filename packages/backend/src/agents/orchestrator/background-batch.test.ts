/**
 * background-batch.test.ts — B1 建批次上提 + 后台跑 + 查询单测（TDD 先行）。
 *
 * 覆盖设计文档 plan/tmp/2026-09-08-b1-batch-job.md 的 D1/D2/D3/D4。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { createMockModel } from "../mock-llm.js";
import { runOrchestrator } from "./orchestrator.js";
import { createBatchRecord, startBatchJob, queryBatchJob, cancelBatchJob } from "./background-batch.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { MapService } from "../../services/map-service.js";
import { LearningPlanService } from "../../services/learning-plan-service.js";
import { startPrebuildBatch } from "../../services/learning-prebuild-service.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import type { LLMConfig } from "../../services/llm/llm.js";
import type { BatchProgressEvent } from "./progress-types.js";

const TEST_DIR = path.join(process.cwd(), `data-test-bg-batch-${process.pid}-${Date.now()}`);

const MOCK_LLM_CONFIG: LLMConfig = {
  protocol: "openai",
  provider: "mock",
  model: "mock-model",
  api_key: "mock-key",
  base_url: "http://mock",
  max_tokens: 4096,
};

const TEST_HTML = `<!DOCTYPE html><html><head><title>T</title></head>
<body><div id="anim-test"><canvas id="test-canvas"></canvas></div></body></html>`;

async function setupNode(userId: string, nodeId: string): Promise<void> {
  const nodeDir = path.join(TEST_DIR, userId, "nodes", nodeId);
  await fse.ensureDir(nodeDir);
  await fse.writeFile(path.join(nodeDir, `${nodeId}.html`), TEST_HTML);
  await fse.writeJson(path.join(nodeDir, "node.json"), {
    id: nodeId, label: nodeId, parent: "root", children: [],
    status: "need_review", node_type: "page", html_files: [`${nodeId}.html`],
  });
}

function plannerMock() {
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

describe("createBatchRecord (D1)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("合法预建：落盘 planning，userRequest 保留", async () => {
    const { batchId } = await createBatchRecord({
      userId: "u1", dataDir: TEST_DIR, userRequest: "探索节点", parentSessionId: "sess-1",
    });
    assert.ok(batchId.startsWith("batch-"));
    const batch = await new TaskBatchService(TEST_DIR).readBatch("u1", batchId);
    assert.equal(batch.status, "planning");
    assert.equal(batch.userRequest, "探索节点");
  });

  it("空 userRequest 抛错", async () => {
    await assert.rejects(
      () => createBatchRecord({ userId: "u1", dataDir: TEST_DIR, userRequest: "  ", parentSessionId: "s" }),
      /userRequest/,
    );
  });

  it("两次预建 batchId 不同", async () => {
    const a = await createBatchRecord({ userId: "u1", dataDir: TEST_DIR, userRequest: "r", parentSessionId: "s" });
    const b = await createBatchRecord({ userId: "u1", dataDir: TEST_DIR, userRequest: "r", parentSessionId: "s" });
    assert.notEqual(a.batchId, b.batchId);
  });
});

describe("runOrchestrator startFromBatchId (D2)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("命中 planning 批次正常跑完", async () => {
    await setupNode("u1", "node-a");
    const { batchId } = await createBatchRecord({
      userId: "u1", dataDir: TEST_DIR, userRequest: "探索节点", parentSessionId: "sess-1",
    });
    const result = await runOrchestrator({
      userId: "u1", dataDir: TEST_DIR, userRequest: "探索节点", parentSessionId: "sess-1",
      llmConfig: MOCK_LLM_CONFIG,
      plannerModelOverride: plannerMock(),
      subAgentModelOverride: createMockModel({ text: "找到目标" }),
      concurrency: 1, startFromBatchId: batchId,
    });
    assert.equal(result.batchId, batchId);
    assert.equal(result.status, "completed");
  });

  it("缺失批次抛错，不起孤儿 run", async () => {
    await assert.rejects(
      () => runOrchestrator({
        userId: "u1", dataDir: TEST_DIR, userRequest: "r", parentSessionId: "s",
        llmConfig: MOCK_LLM_CONFIG, startFromBatchId: "batch-not-exist",
      }),
      /batch-not-exist/,
    );
  });

  it("终态批次抛错（防重跑已结算）", async () => {
    await setupNode("u1", "node-a");
    const first = await runOrchestrator({
      userId: "u1", dataDir: TEST_DIR, userRequest: "探索节点", parentSessionId: "sess-1",
      llmConfig: MOCK_LLM_CONFIG,
      plannerModelOverride: plannerMock(),
      subAgentModelOverride: createMockModel({ text: "找到目标" }),
      concurrency: 1,
    });
    assert.equal(first.status, "completed");
    await assert.rejects(
      () => runOrchestrator({
        userId: "u1", dataDir: TEST_DIR, userRequest: "探索节点", parentSessionId: "sess-1",
        llmConfig: MOCK_LLM_CONFIG, startFromBatchId: first.batchId,
      }),
      /completed/,
    );
  });
});

describe("startBatchJob background semantics (D3)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("毫秒返回 + 门控期后台 pending + 放行完成 + onProgress 触发 + 重启重读一致", async () => {
    await setupNode("u1", "node-a");
    let releaseGate!: () => void;
    const gate = new Promise<void>((r) => { releaseGate = r; });
    const events: BatchProgressEvent[] = [];

    const t0 = Date.now();
    const { batchId } = await startBatchJob({
      userId: "u1", dataDir: TEST_DIR, userRequest: "探索节点", parentSessionId: "sess-1",
      llmConfig: MOCK_LLM_CONFIG,
      plannerModelOverride: plannerMock(),
      subAgentModelOverride: createMockModel({ text: "探索报告", onBeforeStream: () => gate }),
      concurrency: 1,
      onProgress: (e) => { events.push(e); },
    });
    assert.ok(Date.now() - t0 < 2000, "startBatchJob 应毫秒级返回");

    // 门控期：后台 pending，落盘可查非终态
    await new Promise((r) => setTimeout(r, 500));
    const mid = await queryBatchJob("u1", TEST_DIR, batchId);
    assert.ok(mid.status === "planning" || mid.status === "running");
    assert.ok(mid.total >= 2);

    releaseGate();
    // 轮询等终态（最多 15s）
    let final = mid;
    for (let i = 0; i < 150; i++) {
      await new Promise((r) => setTimeout(r, 100));
      final = await queryBatchJob("u1", TEST_DIR, batchId);
      if (final.status === "completed" || final.status === "failed") break;
    }
    assert.equal(final.status, "completed");
    assert.ok(events.some((e) => e.type === "batch_start"), "onProgress 应触发 batch_start");

    // “重启”：新实例只读盘，状态一致
    const reread = await new TaskBatchService(TEST_DIR).readBatch("u1", batchId);
    assert.equal(reread.status, "completed");
  });
});

describe("queryBatchJob (D4)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("等待用户的主 Agent 任务必须在批次查询中展示原因", async () => {
    const { batchId } = await createBatchRecord({ userId: "u1", dataDir: TEST_DIR, userRequest: "整理", parentSessionId: "s" });
    const service = new TaskBatchService(TEST_DIR);
    const batch = await service.readBatch("u1", batchId);
    batch.status = "running";
    batch.tasks.main = {
      id: "main", parentId: "root", type: "main-agent", status: "suspended", childIds: [], attempt: 1,
      createdAt: new Date().toISOString(), spec: { type: "main-agent", description: "删除旧页", acceptanceCriteria: [], inputs: {} },
      handoff: { operationId: `${batchId}/main`, state: "needs_user", reason: "节点存在引用，等待确认" },
    };
    batch.tasks.root.childIds.push("main");
    await service.writeBatch("u1", batch);
    const summary = await queryBatchJob("u1", TEST_DIR, batchId);
    assert.equal(summary.handoffs[0].state, "needs_user");
    assert.match(summary.handoffs[0].reason ?? "", /引用/);
  });

  it("缺失 batchId 抛错", async () => {
    await assert.rejects(() => queryBatchJob("u1", TEST_DIR, "batch-nope"), /batch-nope/);
  });

  it("跨用户查不到（按 userId 隔离）", async () => {
    const { batchId } = await createBatchRecord({
      userId: "u1", dataDir: TEST_DIR, userRequest: "r", parentSessionId: "s",
    });
    await assert.rejects(() => queryBatchJob("u2", TEST_DIR, batchId), new RegExp(batchId));
  });
});

describe("C4-G1 cancel 同步 prebuild 挂载", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  async function setupPrebuildBatch() {
    const mapService = new MapService(TEST_DIR);
    await mapService.initUser("u1", [{ id: "math", label: "数学" }]);
    const plans = new LearningPlanService(mapService);
    const plan = await plans.createPlan("u1", {
      goal: "学习勾股定理",
      goal_concept: "勾股定理",
      overview: { purpose: "入门", status: "pending" },
      prerequisites: [],
      concepts: [
        { id: "c1", parent_id: null, concept: "勾股定理", depends_on: [], tasks: [{ task_type: "intro", target_concept: "勾股定理" }] },
      ],
    } as never);
    const out = await startPrebuildBatch({
      dataDir: TEST_DIR, userId: "u1", plans, mapService,
      taskService: new TaskBatchService(TEST_DIR),
      sessionId: "s-1", runner: () => {}, idGen: () => "batch-g1-1",
    }, { planId: plan.id, scope: "full", slugs: { "勾股定理": "pythagoras" } });
    return { plans, batchId: out.batch_id, planId: plan.id };
  }

  it("prebuild 批次 cancel（无 runner）→ batch failed 且 plan.prebuild 落 failed", async () => {
    const { plans, batchId, planId } = await setupPrebuildBatch();
    const result = await cancelBatchJob("u1", TEST_DIR, batchId);
    assert.equal(result.status, "failed");
    assert.equal((await plans.getPlan("u1", planId))?.prebuild?.status, "failed");
    assert.equal((await plans.getPlan("u1", planId))?.prebuild?.batch_id, batchId);
  });

  it("通用批次 cancel → 无 sidecar，cancel 语义不受影响", async () => {
    const { batchId } = await createBatchRecord({
      userId: "u1", dataDir: TEST_DIR, userRequest: "r", parentSessionId: "s",
    });
    const result = await cancelBatchJob("u1", TEST_DIR, batchId);
    assert.equal(result.status, "failed");
    assert.equal(result.alreadyTerminal, false);
  });
});
