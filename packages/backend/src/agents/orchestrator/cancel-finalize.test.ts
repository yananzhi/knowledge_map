/**
 * cancel-finalize.test.ts — B2 cancel + 终态加固单测（TDD 先行）。
 *
 * 覆盖设计文档 plan/tmp/2026-09-08-b2-cancel-finalize.md 的 D1/D2/D3/D4/D5。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { createMockModel } from "../mock-llm.js";
import { runOrchestrator } from "./orchestrator.js";
import { makeOrchestrationTools } from "./orchestration-tools.js";
import { startBatchJob, queryBatchJob, cancelBatchJob } from "./background-batch.js";
import {
  makeBatchJobTools,
  CANCEL_BATCH_TOOL_NAME,
  START_BATCH_TOOL_NAME,
} from "./batch-job-tools.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import type { LLMConfig } from "../../services/llm/llm.js";
import type { OrchestrationToolContext } from "./types.js";

const TEST_DIR = path.join(process.cwd(), `data-test-b2-${process.pid}-${Date.now()}`);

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

function plannerMock() {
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

function toolCtx(batchId: string, extra?: Partial<OrchestrationToolContext>): OrchestrationToolContext {
  return {
    userId: "u1",
    dataDir: TEST_DIR,
    batchId,
    model: createMockModel({ text: "x" }),
    llmConfig: MOCK_LLM_CONFIG,
    llmConfigMeta: { protocol: "openai", model: "mock-model", baseUrl: "http://mock" },
    ...extra,
  } as OrchestrationToolContext;
}

describe("finalize_batch guard (D1)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("reviewing 成功：completed + root 终态", async () => {
    await setupNode("u1", "node-a");
    const { batchId } = await startBatchJob({
      userId: "u1", dataDir: TEST_DIR, userRequest: "探索", parentSessionId: "s",
      llmConfig: MOCK_LLM_CONFIG,
      plannerModelOverride: plannerMock(),
      subAgentModelOverride: createMockModel({ text: "report" }),
      concurrency: 1,
    });
    // 等后台跑完（reviewing 状态抓不住时差，轮询等终态再验 root；此处验最终一致性）
    for (let i = 0; i < 150; i++) {
      const q = await queryBatchJob("u1", TEST_DIR, batchId);
      if (q.status === "completed" || q.status === "failed") break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const batch = await new TaskBatchService(TEST_DIR).readBatch("u1", batchId);
    assert.equal(batch.status, "completed");
    assert.equal(batch.tasks[batch.rootTaskId].status, "completed");
  });

  it("failed 批次 finalize 被拒（禁 failed→completed）", async () => {
    const svc = new TaskBatchService(TEST_DIR);
    const now = new Date().toISOString();
    await svc.writeBatch("u1", {
      _version: 1, batchId: "b-failed", userRequest: "r", parentSessionId: "s",
      status: "failed", concurrency: 1, rootTaskId: "root",
      tasks: { root: { id: "root", parentId: null, type: "explore",
        spec: { type: "explore", description: "r", acceptanceCriteria: [], inputs: {} },
        status: "failed", childIds: [], attempt: 0, createdAt: now } },
      createdAt: now, updatedAt: now, traceId: "t",
    });
    const tools = makeOrchestrationTools(toolCtx("b-failed"));
    const result = await tools["finalize_batch"].execute({ summary: "强行收尾" });
    assert.equal(result.success, false);
    assert.equal((await svc.readBatch("u1", "b-failed")).status, "failed");
  });

  it("completed 批次 finalize 被拒（幂等保护）", async () => {
    const svc = new TaskBatchService(TEST_DIR);
    const now = new Date().toISOString();
    await svc.writeBatch("u1", {
      _version: 1, batchId: "b-done", userRequest: "r", parentSessionId: "s",
      status: "completed", concurrency: 1, rootTaskId: "root",
      tasks: { root: { id: "root", parentId: null, type: "explore",
        spec: { type: "explore", description: "r", acceptanceCriteria: [], inputs: {} },
        status: "completed", childIds: [], attempt: 0, createdAt: now } },
      createdAt: now, updatedAt: now, traceId: "t",
    });
    const tools = makeOrchestrationTools(toolCtx("b-done"));
    const result = await tools["finalize_batch"].execute({});
    assert.equal(result.success, false);
    assert.equal((await svc.readBatch("u1", "b-done")).status, "completed");
  });

  it("planning 批次 finalize 被拒（防空规划误收尾）", async () => {
    const svc = new TaskBatchService(TEST_DIR);
    const now = new Date().toISOString();
    await svc.writeBatch("u1", {
      _version: 1, batchId: "b-plan", userRequest: "r", parentSessionId: "s",
      status: "planning", concurrency: 1, rootTaskId: "root",
      tasks: { root: { id: "root", parentId: null, type: "explore",
        spec: { type: "explore", description: "r", acceptanceCriteria: [], inputs: {} },
        status: "running", childIds: [], attempt: 0, createdAt: now } },
      createdAt: now, updatedAt: now, traceId: "t",
    });
    const tools = makeOrchestrationTools(toolCtx("b-plan"));
    const result = await tools["finalize_batch"].execute({});
    assert.equal(result.success, false);
    assert.equal((await svc.readBatch("u1", "b-plan")).status, "planning");
  });

  it("abort 后 finalize 被拒（compare-and-swap 第一道）", async () => {
    const svc = new TaskBatchService(TEST_DIR);
    const now = new Date().toISOString();
    await svc.writeBatch("u1", {
      _version: 1, batchId: "b-rev", userRequest: "r", parentSessionId: "s",
      status: "reviewing", concurrency: 1, rootTaskId: "root",
      tasks: { root: { id: "root", parentId: null, type: "explore",
        spec: { type: "explore", description: "r", acceptanceCriteria: [], inputs: {} },
        status: "running", childIds: [], attempt: 0, createdAt: now } },
      createdAt: now, updatedAt: now, traceId: "t",
    });
    const controller = new AbortController();
    controller.abort();
    const tools = makeOrchestrationTools(toolCtx("b-rev", { abortSignal: controller.signal }));
    const result = await tools["finalize_batch"].execute({});
    assert.equal(result.success, false);
    assert.equal((await svc.readBatch("u1", "b-rev")).status, "reviewing");
  });
});

describe("cancelBatchJob (D2)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("运行中 cancel：failed + 非终态任务全 failed + 幂等第二次 alreadyTerminal", async () => {
    await setupNode("u1", "node-a");
    let releaseGate!: () => void;
    const gate = new Promise<void>((r) => { releaseGate = r; });
    const { batchId } = await startBatchJob({
      userId: "u1", dataDir: TEST_DIR, userRequest: "探索", parentSessionId: "s",
      llmConfig: MOCK_LLM_CONFIG,
      plannerModelOverride: plannerMock(),
      subAgentModelOverride: createMockModel({ text: "report", onBeforeStream: () => gate }),
      concurrency: 1,
    });
    await new Promise((r) => setTimeout(r, 500));
    const first = await cancelBatchJob("u1", TEST_DIR, batchId);
    assert.equal(first.alreadyTerminal, false);
    assert.equal(first.status, "failed");
    releaseGate();
    // 后台残余写回不得复活批次：等 1s 再查仍 failed
    await new Promise((r) => setTimeout(r, 1000));
    const batch = await new TaskBatchService(TEST_DIR).readBatch("u1", batchId);
    assert.equal(batch.status, "failed");
    for (const task of Object.values(batch.tasks)) {
      assert.ok(task.status === "failed" || task.status === "completed", `任务 ${task.id} 应终态，实际 ${task.status}`);
    }
    const second = await cancelBatchJob("u1", TEST_DIR, batchId);
    assert.equal(second.alreadyTerminal, true);
    assert.equal(second.status, "failed");
  });

  it("缺失批次 cancel 抛错", async () => {
    await assert.rejects(() => cancelBatchJob("u1", TEST_DIR, "batch-nope"), /batch-nope/);
  });

  it("cancel 后重启不复活（scanForResume 跳过 failed）", async () => {
    const svc = new TaskBatchService(TEST_DIR);
    await setupNode("u1", "node-a");
    const { batchId } = await startBatchJob({
      userId: "u1", dataDir: TEST_DIR, userRequest: "探索", parentSessionId: "s",
      llmConfig: MOCK_LLM_CONFIG,
      plannerModelOverride: plannerMock(),
      subAgentModelOverride: createMockModel({ text: "report" }),
      concurrency: 1,
    });
    await cancelBatchJob("u1", TEST_DIR, batchId);
    // 等后台残余结束
    await new Promise((r) => setTimeout(r, 1000));
    const scan = await svc.scanForResume("u1");
    assert.ok(!scan.some((s) => s.batchId === batchId), "cancel 的批次不得出现在 resume 扫描中");
  });
});

describe("scanForResume terminal skip (D3)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("failed 批次整批跳过", async () => {
    const svc = new TaskBatchService(TEST_DIR);
    const now = new Date().toISOString();
    await svc.writeBatch("u1", {
      _version: 1, batchId: "b-f", userRequest: "r", parentSessionId: "s",
      status: "failed", concurrency: 1, rootTaskId: "root",
      tasks: { root: { id: "root", parentId: null, type: "explore",
        spec: { type: "explore", description: "r", acceptanceCriteria: [], inputs: {} },
        status: "failed", childIds: [], attempt: 0, createdAt: now } },
      createdAt: now, updatedAt: now, traceId: "t",
    });
    const scan = await svc.scanForResume("u1");
    assert.ok(!scan.some((s) => s.batchId === "b-f"));
  });
});

describe("cancel_batch tool (D4)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("合法 cancel 成功；终态再 cancel 报 already_terminal", async () => {
    const tools = makeBatchJobTools({
      userId: "u1", dataDir: TEST_DIR, llmConfig: MOCK_LLM_CONFIG,
      defaultParentSessionId: "s",
      plannerModelOverride: plannerMock(),
      subAgentModelOverride: createMockModel({ text: "report" }),
    });
    const started = await tools[START_BATCH_TOOL_NAME].execute({ user_request: "探索" });
    const batchId = (started.data as { batch_id: string }).batch_id;
    const first = await tools[CANCEL_BATCH_TOOL_NAME].execute({ batch_id: batchId });
    assert.equal(first.success, true);
    assert.equal((first.data as { already_terminal?: unknown }).already_terminal, false);
    const second = await tools[CANCEL_BATCH_TOOL_NAME].execute({ batch_id: batchId });
    assert.equal(second.success, true);
    assert.equal((second.data as { already_terminal?: unknown }).already_terminal, true);
    await new Promise((r) => setTimeout(r, 800));
  });

  it("未知 id 返回 error", async () => {
    const tools = makeBatchJobTools({ userId: "u1", dataDir: TEST_DIR, llmConfig: MOCK_LLM_CONFIG });
    const result = await tools[CANCEL_BATCH_TOOL_NAME].execute({ batch_id: "batch-nope" });
    assert.equal(result.success, false);
    assert.ok((result.display ?? "").includes("batch-nope"));
  });

  it("空 id 返回 error；元数据正确", async () => {
    const tools = makeBatchJobTools({ userId: "u1", dataDir: TEST_DIR, llmConfig: MOCK_LLM_CONFIG });
    assert.equal((await tools[CANCEL_BATCH_TOOL_NAME].execute({ batch_id: "" })).success, false);
    assert.equal(tools[CANCEL_BATCH_TOOL_NAME].readOnly, false);
    assert.equal(tools[CANCEL_BATCH_TOOL_NAME].silent, false);
    assert.equal(tools[CANCEL_BATCH_TOOL_NAME].mapDirty, false);
  });
});

describe("abort determinism (D5)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("abort 3 次：内存恒 failed，落盘恒 failed（P1 flake 消灭）", async () => {
    for (let i = 0; i < 3; i++) {
      const userId = `u${i}`;
      await setupNode(userId, "node-a");
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      // 确定性同步点：等子代理真的进到 doStream（被 gate 卡住）再 abort。
      // 旧写法是固定 `setTimeout 300ms` 赌"此刻子代理已启动"：全量并发负载下 300ms 可能
      // 还没走完 planning/dispatch ⇒ abort 落在 planning 阶段（无子代理可中断）⇒
      // 终态是 planning 而非 failed，测试随机红（2026-10-13 pre-commit 实测）。
      // 改成等 onBeforeStream 回调（doStream 入口，见 mock-llm.ts）——与机器快慢无关。
      let markStarted!: () => void;
      const subagentStarted = new Promise<void>((r) => { markStarted = r; });
      const controller = new AbortController();
      const p = runOrchestrator({
        userId, dataDir: TEST_DIR, userRequest: "探索", parentSessionId: `s${i}`,
        llmConfig: MOCK_LLM_CONFIG,
        plannerModelOverride: plannerMock(),
        subAgentModelOverride: createMockModel({
          text: "report",
          onBeforeStream: () => { markStarted(); return gate; },
        }),
        concurrency: 1, abortSignal: controller.signal,
      });
      let mem = "";
      p.then((r) => { mem = r.status; }, () => { mem = "threw"; });
      const startedInTime = await new Promise<boolean>((resolve) => {
        // 兜底上限：子代理始终没起来时给出可读失败，而不是把测试挂死。
        // 用 clearTimeout 显式清理，避免 timer 把进程多拖 30s（本文件在 Smoke 圈内）。
        const timer = setTimeout(() => resolve(false), 30_000);
        void subagentStarted.then(() => { clearTimeout(timer); resolve(true); });
      });
      assert.ok(startedInTime, `第${i}次子代理未在 30s 内进入 doStream（abort 时机无法定位）`);
      controller.abort();
      release();
      await p.then(() => undefined, () => undefined);
      await new Promise((r) => setTimeout(r, 400));
      const ids = await new TaskBatchService(TEST_DIR).listBatches(userId);
      const disk = await new TaskBatchService(TEST_DIR).readBatch(userId, ids[0]);
      assert.equal(mem, "failed", `第${i}次内存应 failed`);
      assert.equal(disk.status, "failed", `第${i}次落盘应 failed`);
    }
  });
});
