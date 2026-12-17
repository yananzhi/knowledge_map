/**
 * p0b-step-ceiling.test.ts — D 项 P0-b 降级 e2e（mock planner 烧步数，0 token 确定性）。
 *
 * p0b-p1-degrade 只覆盖"planner 主动收尾不断派"；本文件覆盖真正的线上形状
 * （bug-长程任务planner步数耗尽.md）：planner turn 被 maxSteps=100 顶格掐断，
 * dispatch_pending 从未触发，已有 pending 照样强制派发、终态非 planning-failed。
 *
 * 烧步数剧本：2 个真 spec + 110 轮 read_task_batch/read_subtask_result 交替
 * （LoopBreaker：identical>2 即拦、consecutive>30 即拦——被拦照样耗步数，
 * 剧本不依赖调用成功，只依赖步数被吃掉）。
 * 断言顶格铁证：trace planner_turn_end（phase=plan）steps === 100。
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { createMockModel } from "../mock-llm.js";
import { runOrchestrator } from "./orchestrator.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { queryBatchJob } from "./background-batch.js";
import { readTraceLog } from "../trace.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import { __clearBatchControlRegistryForTests } from "./batch-control.js";
import type { LLMConfig } from "../../services/llm/llm.js";

const TEST_DIR = path.join(process.cwd(), `data-test-p0b-ceil-${process.pid}-${Date.now()}`);
const PLAN_STEP_CAP = 100;

const MOCK_LLM_CONFIG: LLMConfig = {
  protocol: "openai",
  provider: "mock",
  model: "mock-model",
  api_key: "test-key",
  base_url: "http://mock",
  max_tokens: 4096,
};

async function seedExploreNode(dataDir: string, userId: string, nodeId: string): Promise<void> {
  const nodeDir = path.join(dataDir, userId, "nodes", nodeId);
  await fse.ensureDir(nodeDir);
  await fse.writeFile(path.join(nodeDir, `${nodeId}.html`),
    `<!DOCTYPE html><html><head><title>T</title></head><body><p>hi</p></body></html>`);
  await fse.writeJson(path.join(nodeDir, "node.json"), {
    id: nodeId, label: nodeId, parent: "root", children: [],
    status: "need_review", node_type: "page", html_files: [`${nodeId}.html`],
  });
}

function specRound(taskId: string, nodeId: string, label: string) {
  return { toolCalls: [{ toolName: "write_subtask_spec", args: {
    taskId, type: "explore", description: label,
    acceptanceCriteria: [], parentId: "root", inputs: { nodeId },
  } }] };
}

describe("D 项 P0-b 步数顶格 e2e（mock 烧步数）", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); __clearBatchControlRegistryForTests(); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); __clearBatchControlRegistryForTests(); });

  it("plan turn 撞 100 上限被掐断 → 2 pending 照派 → completed（非 planning-failed）", async () => {
    await seedExploreNode(TEST_DIR, "u-p0bceil", "node-a");
    await seedExploreNode(TEST_DIR, "u-p0bceil", "node-b");

    // 2 真 spec + 110 轮交替 burn（顶格 100，余 12 轮给 review turn 垫步 + finalize 收尾）
    const burnRounds = [];
    for (let i = 0; i < 110; i++) {
      burnRounds.push(i % 2 === 0
        ? { toolCalls: [{ toolName: "read_task_batch", args: {} }] }
        : { toolCalls: [{ toolName: "read_subtask_result", args: { taskId: "task-1" } }] });
    }
    const plannerModel = createMockModel({
      multiRound: [specRound("task-1", "node-a", "探索 A"), specRound("task-2", "node-b", "探索 B"), ...burnRounds],
      subsequentResponse: { toolCalls: [{ toolName: "finalize_batch", args: { summary: "全部通过" } }] },
    });

    const result = await runOrchestrator({
      userId: "u-p0bceil",
      dataDir: TEST_DIR,
      userRequest: "探索两个节点（planner 步数顶格）",
      parentSessionId: "sess-1",
      llmConfig: MOCK_LLM_CONFIG,
      plannerModelOverride: plannerModel,
      subAgentModelOverride: createMockModel({ text: "子任务报告：完成" }),
      concurrency: 2,
    });

    // 顶格铁证：plan turn 步数恰为上限（非主动收尾）
    const events = await readTraceLog(TEST_DIR, "u-p0bceil", result.traceId);
    const planEnd = events.find((e) => e.event === "planner_turn_end" && (e as { phase?: unknown }).phase === "plan") as
      { steps?: unknown; dispatchTriggered?: unknown } | undefined;
    assert.ok(planEnd, "trace 应有 plan 阶段 planner_turn_end");
    assert.equal(planEnd.steps, PLAN_STEP_CAP, `plan turn 应被顶格掐断（steps=${PLAN_STEP_CAP}），实际 ${String(planEnd.steps)}`);
    assert.equal(planEnd.dispatchTriggered, false, "掐断时 dispatch 从未触发");

    // 撞上限不判死：pending 被强制派发，终态 completed（尤其不得卡 planning）
    assert.equal(result.status, "completed", `撞上限不判死，实际 ${result.status} report=${result.report.slice(0, 200)}`);
    assert.equal(result.tasks["task-1"]?.status, "completed");
    assert.equal(result.tasks["task-2"]?.status, "completed");
    const batch = await new TaskBatchService(TEST_DIR).readBatch("u-p0bceil", result.batchId);
    assert.ok(batch.status !== "planning", `终态不得为 planning，实际 ${batch.status}`);
    assert.ok(
      events.some((e) => e.event === "plan_dispatch_fallback"),
      "trace 应记 plan_dispatch_fallback 事件",
    );
    const summary = await queryBatchJob("u-p0bceil", TEST_DIR, result.batchId);
    assert.equal(summary.status, "completed");
  });
});
