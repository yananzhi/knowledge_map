/**
 * b1-isolation-review.test.ts — B1 隔离评审怀疑点 TDD 确认（只新增，不改旧断言）。
 *
 * 6 类覆盖：S1 边界 / S2 遗漏异常路径 / S3 类型安全 / S4 状态转移 /
 *           S5 并发时序 / S6 与现有代码不一致。
 * 每条先断言正确行为：FAIL=bug 真实（随后修源码），PASS=怀疑不成立（留作回归）。
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { createMockModel } from "../mock-llm.js";
import { makeBatchJobTools, START_BATCH_TOOL_NAME, QUERY_BATCH_TOOL_NAME } from "./batch-job-tools.js";
import { createBatchRecord, startBatchJob, queryBatchJob } from "./background-batch.js";
import { runOrchestrator } from "./orchestrator.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import type { LLMConfig } from "../../services/llm/llm.js";
import type { TaskNode } from "@knowledge-world/shared";

const TEST_ROOT = path.join(process.cwd(), `data-test-b1-review-${process.pid}-${Date.now()}`);

const MOCK_LLM_CONFIG: LLMConfig = {
  protocol: "openai",
  provider: "mock",
  model: "mock-model",
  api_key: "mock-key",
  base_url: "http://mock",
  max_tokens: 4096,
};

function mockPlanner() {
  return createMockModel({
    multiRound: [
      { toolCalls: [{ toolName: "write_subtask_spec", args: {
        taskId: "task-1", type: "explore", description: "探索",
        acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-a" },
      } }] },
      { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
      { text: "done" },
    ],
    subsequentResponse: { toolCalls: [{ toolName: "finalize_batch", args: { summary: "ok" } }] },
  });
}

function makeNode(id: string, status: TaskNode["status"]): TaskNode {
  const now = new Date().toISOString();
  return {
    id,
    parentId: "root",
    type: "explore",
    spec: { type: "explore", description: id, acceptanceCriteria: [], inputs: {} },
    status,
    ...(status === "completed"
      ? { result: { status: "completed", report: "r", artifacts: { updatedNodeIds: [], files: [] }, metrics: { steps: 0, durationMs: 1 } } }
      : {}),
    childIds: [],
    attempt: 0,
    createdAt: now,
  };
}

before(async () => { await removeDirWithRetry(TEST_ROOT); });
after(async () => { await removeDirWithRetry(TEST_ROOT); });

describe("S1 边界条件", () => {
  it("T1a: query 非法 batchId（穿越/空串）拒绝且不泄漏数据", async () => {
    const d = path.join(TEST_ROOT, "s1a");
    // B-fix T1守卫先行：非法 ID 在碰文件系统前即拒（防路径穿越），不再走到“不存在”分支
    await assert.rejects(() => queryBatchJob("u1", d, "../escape"), /非法 batchId/);
    await assert.rejects(() => queryBatchJob("u1", d, ""), /非法 batchId/);
  });

  it("T1b: start_batch 非整数/字符串/负数 concurrency 一律 error", async () => {
    const d = path.join(TEST_ROOT, "s1b");
    const tools = makeBatchJobTools({
      userId: "u1", dataDir: d, llmConfig: MOCK_LLM_CONFIG, defaultParentSessionId: "s",
      plannerModelOverride: mockPlanner(), subAgentModelOverride: createMockModel({ text: "r" }),
    });
    for (const bad of [2.5, "2", -1, Number.NaN]) {
      const r = await tools[START_BATCH_TOOL_NAME].execute({ user_request: "r", concurrency: bad });
      assert.equal(r.success, false, `concurrency=${String(bad)} 应拒绝`);
      assert.equal(r.result, "error");
    }
  });
});

describe("S2 遗漏的异常/错误路径", () => {
  it("T2a: startFrom 指向 schema 非法文件时抛错且不建孤儿批次", async () => {
    const d = path.join(TEST_ROOT, "s2a");
    await fse.ensureDir(path.join(d, "u1", "tasks"));
    await fse.writeJson(path.join(d, "u1", "tasks", "bad.json"), { bogus: 1 });
    await assert.rejects(
      () => runOrchestrator({
        userId: "u1", dataDir: d, userRequest: "r", parentSessionId: "s",
        llmConfig: MOCK_LLM_CONFIG, startFromBatchId: "bad",
      }),
    );
    const files = await fse.readdir(path.join(d, "u1", "tasks"));
    assert.deepEqual(files, ["bad.json"]);
  });

  it("T2b: query 坏文件抛错（不崩、不误计数）", async () => {
    const d = path.join(TEST_ROOT, "s2b");
    await fse.ensureDir(path.join(d, "u1", "tasks"));
    await fse.writeJson(path.join(d, "u1", "tasks", "bad.json"), { bogus: 1 });
    await assert.rejects(() => queryBatchJob("u1", d, "bad"));
  });
});

describe("S3 类型安全（number 松类型直达 schema）", () => {
  it("T3: createBatchRecord 非法 concurrency 应抛 orchestrator 前缀错，合法值照常", async () => {
    const d = path.join(TEST_ROOT, "s3");
    for (const bad of [0, -2, 1.5, Number.NaN]) {
      await assert.rejects(
        () => createBatchRecord({ userId: "u1", dataDir: d, userRequest: "r", parentSessionId: "s", concurrency: bad }),
        /orchestrator: createBatchRecord/,
        `concurrency=${String(bad)} 应被参数层拒绝`,
      );
    }
    const { batchId } = await createBatchRecord({
      userId: "u1", dataDir: d, userRequest: "r", parentSessionId: "s", concurrency: 3,
    });
    assert.equal((await new TaskBatchService(d).readBatch("u1", batchId)).concurrency, 3);
  });
});

describe("S4 状态转移（startFrom 复用 vs resume；终态完备）", () => {
  it("T4a: running 批次 startFrom 应拒绝（须走 resume），不得重进 planning", async () => {
    const d = path.join(TEST_ROOT, "s4a");
    const { batchId } = await createBatchRecord({ userId: "u1", dataDir: d, userRequest: "r", parentSessionId: "s" });
    const svc = new TaskBatchService(d);
    const b = await svc.readBatch("u1", batchId);
    b.status = "running";
    await svc.writeBatch("u1", b);
    await assert.rejects(
      () => runOrchestrator({
        userId: "u1", dataDir: d, userRequest: "r", parentSessionId: "s",
        llmConfig: MOCK_LLM_CONFIG,
        // mock 覆盖：若守卫漏判，planning 照常跑完（resolve）而非挂起，测试仍 FAIL
        plannerModelOverride: mockPlanner(),
        subAgentModelOverride: createMockModel({ text: "r" }),
        startFromBatchId: batchId,
      }),
      /拒绝/,
    );
  });

  it("T4b: interrupted 批次 startFrom 应拒绝（终态/续跑语义，不得重规划）", async () => {
    const d = path.join(TEST_ROOT, "s4b");
    const { batchId } = await createBatchRecord({ userId: "u1", dataDir: d, userRequest: "r", parentSessionId: "s" });
    const svc = new TaskBatchService(d);
    const b = await svc.readBatch("u1", batchId);
    b.status = "interrupted";
    await svc.writeBatch("u1", b);
    await assert.rejects(
      () => runOrchestrator({
        userId: "u1", dataDir: d, userRequest: "r", parentSessionId: "s",
        llmConfig: MOCK_LLM_CONFIG,
        plannerModelOverride: mockPlanner(),
        subAgentModelOverride: createMockModel({ text: "r" }),
        startFromBatchId: batchId,
      }),
      /拒绝/,
    );
  });
});

describe("S5 并发/时序", () => {
  it("T5a: 100 次连建 batchId 全唯一且均可读（无重复建号）", async () => {
    const d = path.join(TEST_ROOT, "s5a");
    const ids = new Set<string>();
    for (let i = 0; i < 100; i++) {
      const { batchId } = await createBatchRecord({ userId: "u1", dataDir: d, userRequest: `r${i}`, parentSessionId: "s" });
      ids.add(batchId);
    }
    assert.equal(ids.size, 100);
    for (const id of [...ids].slice(0, 5)) {
      assert.equal((await new TaskBatchService(d).readBatch("u1", id)).status, "planning");
    }
  });

  it("T5b: teardown 先删目录，后台 reject 被吞不触发 unhandledRejection", async () => {
    const d = path.join(TEST_ROOT, "s5b");
    const seen: unknown[] = [];
    const onUnhandled = (e: unknown) => { seen.push(e); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const { batchId } = await startBatchJob({
        userId: "u1", dataDir: d, userRequest: "探索节点", parentSessionId: "s",
        llmConfig: MOCK_LLM_CONFIG,
        plannerModelOverride: mockPlanner(),
        subAgentModelOverride: createMockModel({ text: "r" }),
        concurrency: 1,
      });
      assert.ok(batchId.startsWith("batch-"));
      await removeDirWithRetry(d);
      await new Promise((r) => setTimeout(r, 2500));
      assert.equal(seen.length, 0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("S6 与现有代码不一致", () => {
  it("T6a: query_batch 展示不得丢 interrupted 计数（与 data 一致）", async () => {
    const d = path.join(TEST_ROOT, "s6a");
    const { batchId } = await createBatchRecord({ userId: "u1", dataDir: d, userRequest: "r", parentSessionId: "s" });
    const svc = new TaskBatchService(d);
    const b = await svc.readBatch("u1", batchId);
    b.status = "running";
    b.tasks["t-done"] = makeNode("t-done", "completed");
    b.tasks["t-int"] = makeNode("t-int", "interrupted");
    b.tasks["t-sus"] = makeNode("t-sus", "suspended");
    b.tasks["root"] = { ...b.tasks["root"], childIds: ["t-done", "t-int", "t-sus"] };
    await svc.writeBatch("u1", b);
    const summary = await queryBatchJob("u1", d, batchId);
    assert.equal(summary.interrupted, 1);
    assert.equal(summary.pending, 1);
    const tools = makeBatchJobTools({ userId: "u1", dataDir: d, llmConfig: MOCK_LLM_CONFIG, defaultParentSessionId: "s" });
    const r = await tools[QUERY_BATCH_TOOL_NAME].execute({ batch_id: batchId });
    assert.equal(r.success, true);
    assert.ok((r.display ?? "").includes("中断1"), `display 应含中断计数，实际: ${r.display}`);
  });

  it("T6b: 空 userRequest 报错文案与中文惯例一致（含 非空）", async () => {
    const d = path.join(TEST_ROOT, "s6b");
    await assert.rejects(
      () => createBatchRecord({ userId: "u1", dataDir: d, userRequest: "  ", parentSessionId: "s" }),
      /非空/,
    );
  });
});
