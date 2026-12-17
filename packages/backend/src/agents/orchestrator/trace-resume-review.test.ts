/**
 * trace-resume-review.test.ts — 隔离评审 TDD 确认（orchestrator 侧）。
 *
 * 覆盖：空串 traceId 回退 / resume 默认新 trace 不变 /
 *       resume 复用落同一文件 / server 重启 resume 未透传 batch.traceId（现状记录）。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { createMockModel } from "../mock-llm.js";
import { runOrchestrator } from "./orchestrator.js";
import { buildResumeInput } from "./resume.js";
import { readTraceLog } from "../trace.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import { CURRENT_TASK_BATCH_VERSION } from "@knowledge-world/shared";
import type { LLMConfig } from "../../services/llm/llm.js";

const TEST_DIR = path.join(process.cwd(), `data-test-trace-resume-review-${process.pid}-${Date.now()}`);
const MOCK_LLM_CONFIG: LLMConfig = {
  protocol: "openai", provider: "mock", model: "mock-model",
  api_key: "mock-key", base_url: "http://mock", max_tokens: 4096,
};
const TEST_HTML = `<!DOCTYPE html><html><head><title>T</title></head><body><div id="a"><canvas id="c"></canvas></div></body></html>`;

async function setupNode(userId: string, nodeId: string): Promise<void> {
  const nodeDir = path.join(TEST_DIR, userId, "nodes", nodeId);
  await fse.ensureDir(nodeDir);
  await fse.writeFile(path.join(nodeDir, `${nodeId}.html`), TEST_HTML);
  await fse.writeJson(path.join(nodeDir, "node.json"), {
    id: nodeId, label: nodeId, parent: "root", children: [],
    status: "need_review", node_type: "page", html_files: [`${nodeId}.html`],
  });
}

async function writeInterruptedBatch(userId: string, batchId: string, traceId: string): Promise<void> {
  const now = new Date().toISOString();
  await new TaskBatchService(TEST_DIR).writeBatch(userId, {
    _version: CURRENT_TASK_BATCH_VERSION, batchId,
    userRequest: "resume review", parentSessionId: "sess-1",
    status: "running", concurrency: 1, rootTaskId: "root",
    tasks: {
      root: { id: "root", parentId: null, type: "explore", spec: { type: "explore", description: "r", acceptanceCriteria: [], inputs: {} }, status: "running", childIds: ["task-1"], attempt: 0, createdAt: now },
      "task-1": { id: "task-1", parentId: "root", type: "explore", spec: { type: "explore", description: "e", acceptanceCriteria: [], inputs: { nodeId: "node-a" } }, status: "running", childIds: [], attempt: 1, createdAt: now, startedAt: now },
    },
    createdAt: now, updatedAt: now, traceId,
  });
}

function mockPair(summary: string) {
  return {
    plannerModel: createMockModel({ toolCalls: [{ toolName: "finalize_batch", args: { summary } }] }),
    subAgentModel: createMockModel({ text: "report-body" }),
  };
}

describe("review: orchestrator traceId 复用/resume（隔离评审）", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("R1: 空串 traceId 应回退生成合法新 id（不沿用空串）", async () => {
    await setupNode("u1", "node-a");
    const { plannerModel, subAgentModel } = mockPair("r1");
    const result = await runOrchestrator({
      userId: "u1", dataDir: TEST_DIR, userRequest: "r1", parentSessionId: "sess-1",
      llmConfig: MOCK_LLM_CONFIG,
      plannerModelOverride: createMockModel({
        multiRound: [
          { toolCalls: [{ toolName: "write_subtask_spec", args: { taskId: "task-1", type: "explore", description: "e", acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-a" } } }] },
          { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
          { text: "done" },
        ],
        subsequentResponse: { toolCalls: [{ toolName: "finalize_batch", args: { summary: "ok" } }] },
      }),
      subAgentModelOverride: subAgentModel,
      concurrency: 1,
      traceId: "",
    });
    assert.ok(result.traceId.length > 0, "空串不得沿用");
    assert.match(result.traceId, /^t_\d+_[a-z0-9]+$/);
    void plannerModel;
  });

  it("R2: resume 默认（不传 traceId）仍新 trace（原语义不变）", async () => {
    await setupNode("u2", "node-a");
    await writeInterruptedBatch("u2", "batch-review-r2", "t_1000_oldtrace");
    await new TaskBatchService(TEST_DIR).scanForResume("u2");
    const { plannerModel, subAgentModel } = mockPair("r2");
    const result = await runOrchestrator({
      userId: "u2", dataDir: TEST_DIR, userRequest: "resume review", parentSessionId: "sess-1",
      llmConfig: MOCK_LLM_CONFIG, plannerModelOverride: plannerModel,
      subAgentModelOverride: subAgentModel, concurrency: 1,
      resumeFrom: { batchId: "batch-review-r2" },
    });
    assert.equal(result.status, "completed");
    assert.notEqual(result.traceId, "t_1000_oldtrace", "默认 resume 应新 trace（旧 trace 留档语义）");
    assert.match(result.traceId, /^t_\d+_[a-z0-9]+$/);
  });

  it("R3: resume 复用 batch.traceId 时事件落同一文件", async () => {
    await setupNode("u3", "node-a");
    const reused = `t_${Date.now()}_reuse01`;
    await writeInterruptedBatch("u3", "batch-review-r3", reused);
    await new TaskBatchService(TEST_DIR).scanForResume("u3");
    const { plannerModel, subAgentModel } = mockPair("r3");
    const result = await runOrchestrator({
      userId: "u3", dataDir: TEST_DIR, userRequest: "resume review", parentSessionId: "sess-1",
      llmConfig: MOCK_LLM_CONFIG, plannerModelOverride: plannerModel,
      subAgentModelOverride: subAgentModel, concurrency: 1,
      resumeFrom: { batchId: "batch-review-r3" }, traceId: reused,
    });
    assert.equal(result.traceId, reused);
    const records = await readTraceLog(TEST_DIR, "u3", reused);
    assert.ok(records.some((r) => r.event === "orchestrator_start"), "复用 trace 应含本轮事件");
  });

  it("R4: buildResumeInput 复用 batch.traceId（server 重启续跑不断档）", async () => {
    const now = new Date().toISOString();
    const tid = `t_${Date.now()}_batch04`;
    const input = buildResumeInput({
      _version: CURRENT_TASK_BATCH_VERSION, batchId: "b-r4",
      userRequest: "u", parentSessionId: "s", status: "running",
      concurrency: 1, rootTaskId: "root", tasks: {}, createdAt: now, updatedAt: now,
      traceId: tid,
    }, "u4", TEST_DIR, MOCK_LLM_CONFIG);
    assert.equal(input.traceId, tid, "resume 应复用 batch.traceId，与 prebuild-runner 一致");
    // 空串回退：无 trace 的旧批次不断裂（runOrchestrator 自动生成）
    const emptyInput = buildResumeInput({
      _version: CURRENT_TASK_BATCH_VERSION, batchId: "b-r4e",
      userRequest: "u", parentSessionId: "s", status: "running",
      concurrency: 1, rootTaskId: "root", tasks: {}, createdAt: now, updatedAt: now,
      traceId: "",
    }, "u4", TEST_DIR, MOCK_LLM_CONFIG);
    assert.equal(emptyInput.traceId, undefined);
  });
});
