/**
 * review-off-gate.test.ts — P2: 编排路径的审核开关门（补"开关关不掉批量审核"的漏）。
 *
 * - shouldSkipReviewDispatch：review 老类型 + generic(review-v2) 在 off 下跳过；
 *   非 review 任务 / 非 off 档 / 无配置（fail-open）一律放行。
 * - request_review：off 下成功态跳过（不建子任务、不烧 LLM）；auto 下派 generic(review-v2)。
 * - runOrchestrator 端到端：off + planner 写 review 任务 → 任务成功态跳过，
 *   子代理 mock（爆炸式）证明未被调用。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { makeOrchestrationTools, shouldSkipReviewDispatch } from "./orchestration-tools.js";
import { runOrchestrator } from "./orchestrator.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { createMockModel } from "../mock-llm.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import type { OrchestrationToolContext } from "./types.js";
import type { TaskBatch } from "@knowledge-world/shared";
import type { LLMConfig } from "../../services/llm/llm.js";

const TEST_DIR = path.join(process.cwd(), `data-test-review-off-gate-${process.pid}-${Date.now()}`);

const MOCK_LLM_CONFIG: LLMConfig = {
  protocol: "openai", provider: "mock", model: "mock-model",
  api_key: "mock-key", base_url: "http://mock", max_tokens: 4096,
};

async function seedConfig(userId: string, mode: "off" | "auto"): Promise<void> {
  await fse.outputJson(path.join(TEST_DIR, userId, "config.json"), {
    content_gen: { review_animation_mode: mode },
  });
}

async function seedBatch(userId: string, batchId: string, status: TaskBatch["status"] = "running"): Promise<void> {
  const now = new Date().toISOString();
  await new TaskBatchService(TEST_DIR).writeBatch(userId, {
    _version: 1, batchId, userRequest: "req", parentSessionId: "sess-1",
    status, concurrency: 1, rootTaskId: "root", traceId: "t-gate",
    tasks: {
      root: {
        id: "root", parentId: null, type: "explore",
        spec: { type: "explore", description: "req", acceptanceCriteria: [], inputs: {} },
        status: "running", childIds: [], attempt: 0, createdAt: now,
      },
    },
    createdAt: now, updatedAt: now,
  });
}

function makeCtx(userId: string, batchId: string, subAgentModelOverride?: unknown): OrchestrationToolContext {
  return {
    userId, dataDir: TEST_DIR, batchId,
    model: {} as never,
    llmConfig: MOCK_LLM_CONFIG,
    llmConfigMeta: { protocol: "openai", model: "mock", baseUrl: "http://mock" },
    parentTraceCtx: undefined,
    ...(subAgentModelOverride !== undefined ? { subAgentModelOverride: subAgentModelOverride as never } : {}),
  };
}

describe("shouldSkipReviewDispatch (P2)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  const reviewTask = { type: "review", spec: { inputs: {} } } as never;
  const genericReview = { type: "generic", spec: { inputs: { constraints: { skill: "review-v2" } } } } as never;
  const genericOther = { type: "generic", spec: { inputs: { constraints: { skill: "other" } } } } as never;
  const pageGen = { type: "page-gen", spec: { inputs: {} } } as never;

  it("off + review 老类型 → 跳过", async () => {
    await seedConfig("u1", "off");
    const s = await shouldSkipReviewDispatch(TEST_DIR, "u1", reviewTask);
    assert.ok(s && s.includes("跳过"), `应跳过，got: ${s}`);
  });

  it("off + generic(review-v2) → 跳过；generic(其它) → 放行", async () => {
    await seedConfig("u1", "off");
    assert.ok(await shouldSkipReviewDispatch(TEST_DIR, "u1", genericReview), "review-v2 应跳过");
    assert.equal(await shouldSkipReviewDispatch(TEST_DIR, "u1", genericOther), null);
  });

  it("off + 非 review 任务 → 放行", async () => {
    await seedConfig("u1", "off");
    assert.equal(await shouldSkipReviewDispatch(TEST_DIR, "u1", pageGen), null);
  });

  it("auto + review → 放行；无配置 fail-open 放行", async () => {
    await seedConfig("u2", "auto");
    assert.equal(await shouldSkipReviewDispatch(TEST_DIR, "u2", reviewTask), null);
    assert.equal(await shouldSkipReviewDispatch(TEST_DIR, "u-no-config", reviewTask), null);
  });
});

describe("request_review 门禁 + 转派 generic (P2)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  async function seedTarget(userId: string, batchId: string): Promise<void> {
    await seedBatch(userId, batchId);
    const svc = new TaskBatchService(TEST_DIR);
    await svc.withBatchWrite(userId, batchId, async () => {
      const b = await svc.readBatch(userId, batchId);
      const now = new Date().toISOString();
      b.tasks["task-1"] = {
        id: "task-1", parentId: "root", type: "page-gen",
        spec: {
          type: "page-gen", description: "建页", acceptanceCriteria: [],
          inputs: { nodeId: "n1", htmlFilename: "n1.html" },
        },
        status: "completed", childIds: [], attempt: 0, createdAt: now,
      };
      b.tasks["root"]!.childIds.push("task-1");
      await svc.writeBatch(userId, b);
    });
  }

  it("off → 成功态跳过：不建子任务（子代理爆炸 mock 证明未调用）", async () => {
    await seedConfig("u1", "off");
    await seedTarget("u1", "b-off");
    const exploding = createMockModel({ error: { message: "MUST-NOT-CALL-SUBAGENT" } });
    const tools = makeOrchestrationTools(makeCtx("u1", "b-off", exploding));
    const r = await tools.request_review.execute({ taskId: "task-1", problem: "细审" });
    assert.equal(r.success, true);
    assert.equal(r.result, "success");
    assert.ok(String(r.display).includes("跳过"), `got: ${r.display}`);
    const batch = await new TaskBatchService(TEST_DIR).readBatch("u1", "b-off");
    assert.deepEqual(batch.tasks["task-1"]!.childIds, [], "不得新增 review 子任务");
  });

  it("auto → 派 generic(review-v2) 子任务并回填", async () => {
    await seedConfig("u2", "auto");
    await seedTarget("u2", "b-auto");
    // review-v2 子代理跑 mock 单轮文本（不碰盘：首轮即文本报告）。
    const subModel = createMockModel({ text: "✅ 审核通过" });
    const tools = makeOrchestrationTools(makeCtx("u2", "b-auto", subModel));
    const r = await tools.request_review.execute({ taskId: "task-1", problem: "细审" });
    assert.equal(r.success, true);
    const batch = await new TaskBatchService(TEST_DIR).readBatch("u2", "b-auto");
    const childIds = batch.tasks["task-1"]!.childIds;
    assert.equal(childIds.length, 1);
    const child = batch.tasks[childIds[0]]!;
    assert.equal(child.type, "generic");
    assert.equal((child.spec.inputs.constraints as Record<string, unknown>).skill, "review-v2");
    assert.equal(child.status, "completed");
  });
});

describe("runOrchestrator review 派发门禁 (P2)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("off + planner 写 review 任务 → 成功态跳过，子代理未被调用", async () => {
    await seedConfig("u1", "off");
    const plannerModel = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "write_subtask_spec", args: {
          taskId: "task-1", type: "review", description: "审 n1",
          acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "n1", htmlFilename: "n1.html" },
        } }] },
        { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
        { text: "已规划" },
      ],
      subsequentResponse: { toolCalls: [{ toolName: "finalize_batch", args: { summary: "ok" } }] },
    });
    const explodingSub = createMockModel({ error: { message: "MUST-NOT-CALL-SUBAGENT" } });
    const result = await runOrchestrator({
      userId: "u1", dataDir: TEST_DIR, userRequest: "审一下",
      parentSessionId: "sess-1", llmConfig: MOCK_LLM_CONFIG,
      plannerModelOverride: plannerModel, subAgentModelOverride: explodingSub,
      concurrency: 1,
    });
    assert.equal(result.status, "completed", `批次应完成，report: ${result.report}`);
    assert.equal(result.tasks["task-1"].status, "completed");
    assert.ok(
      (result.tasks["task-1"].result?.report ?? "").includes("跳过"),
      `review 任务应成功态跳过，report: ${result.tasks["task-1"].result?.report}`,
    );
  });
});
