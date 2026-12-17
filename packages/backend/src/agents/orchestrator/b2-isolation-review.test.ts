/**
 * b2-isolation-review.test.ts — B2 隔离评审怀疑点 TDD 确认。
 *
 * 每条 it 对应一条怀疑点，断言的都是“正确行为”（bug 存在时 FAIL，怀疑不成立时 PASS 保留为回归）。
 * 覆盖 6 类：(1)边界 S1 / (2)异常 S2 / (3)类型 S3 / (4)状态 S4a-S4e
 * / (5)并发 S5a-S5c / (6)一致性 S6。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { createMockModel } from "../mock-llm.js";
import { runOrchestrator } from "./orchestrator.js";
import { makeOrchestrationTools } from "./orchestration-tools.js";
import { cancelBatchJob } from "./background-batch.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import { CURRENT_TASK_BATCH_VERSION, type TaskBatch } from "@knowledge-world/shared";
import type { LLMConfig } from "../../services/llm/llm.js";
import type { OrchestrationToolContext } from "./types.js";

const TEST_DIR = path.join(process.cwd(), `data-test-b2-review-${process.pid}-${Date.now()}`);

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

/** batch 状态 → 合法 root 占位 TaskNodeStatus 映射（TaskNode 无 planning/reviewing）。 */
function rootStatusForBatch(status: TaskBatch["status"]): TaskBatch["tasks"][string]["status"] {
  switch (status) {
    case "planning": return "running";
    case "running": return "running";
    case "reviewing": return "running";
    case "completed": return "completed";
    case "failed": return "failed";
    case "interrupted": return "interrupted";
  }
}

function rootTask(status: TaskBatch["tasks"][string]["status"], childIds: string[] = []): TaskBatch["tasks"][string] {
  const now = new Date().toISOString();
  return {
    id: "root", parentId: null, type: "explore",
    spec: { type: "explore", description: "r", acceptanceCriteria: [], inputs: {} },
    status,
    childIds, attempt: 0, createdAt: now,
  };
}

async function seedBatch(
  userId: string,
  batchId: string,
  status: TaskBatch["status"],
  tasks?: TaskBatch["tasks"],
): Promise<void> {
  const svc = new TaskBatchService(TEST_DIR);
  const now = new Date().toISOString();
  await svc.writeBatch(userId, {
    _version: CURRENT_TASK_BATCH_VERSION, batchId, userRequest: "r", parentSessionId: "s",
    status, concurrency: 1, rootTaskId: "root",
    tasks: tasks ?? { root: rootTask(rootStatusForBatch(status)) },
    createdAt: now, updatedAt: now, traceId: "t",
  });
}

function exploreTask(id: string, status: TaskBatch["tasks"][string]["status"]): TaskBatch["tasks"][string] {
  const now = new Date().toISOString();
  return {
    id, parentId: "root", type: "explore",
    spec: { type: "explore", description: `探索 ${id}`, acceptanceCriteria: [], inputs: { nodeId: "node-a" } },
    status, childIds: [], attempt: 0, createdAt: now,
  };
}

describe("B2 isolation review", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("S1(边界): finalize 仅 running/reviewing 可收尾，其余一律拒绝且落盘不变", async () => {
    const svc = new TaskBatchService(TEST_DIR);
    const cases: Array<{ status: TaskBatch["status"]; expectOk: boolean }> = [
      { status: "planning", expectOk: false },
      { status: "interrupted", expectOk: false },
      { status: "completed", expectOk: false },
      { status: "failed", expectOk: false },
      { status: "running", expectOk: true },
      { status: "reviewing", expectOk: true },
    ];
    for (const c of cases) {
      const batchId = `b-s1-${c.status}`;
      await seedBatch("u1", batchId, c.status);
      const tools = makeOrchestrationTools(toolCtx(batchId));
      const r = await tools["finalize_batch"].execute({ summary: "s" });
      assert.equal(r.success, c.expectOk, `${c.status} finalize 应 ${c.expectOk ? "成功" : "被拒"}，实际: ${r.display}`);
      const after = await svc.readBatch("u1", batchId);
      if (!c.expectOk) {
        assert.equal(after.status, c.status, `${c.status} 被拒后落盘不应变`);
      } else {
        assert.equal(after.status, "completed", `${c.status} 成功后应 completed`);
        assert.equal(after.tasks[after.rootTaskId].status, "completed", "root 应同步终态 completed");
      }
    }
  });

  it("S2(异常): finalize 的 onFinalize 回调抛错不得翻转已落盘的 completed", async () => {
    await seedBatch("u1", "b-s2", "reviewing");
    const tools = makeOrchestrationTools(toolCtx("b-s2", {
      onFinalize: () => { throw new Error("boom-callback"); },
    }));
    const r = await tools["finalize_batch"].execute({ summary: "s" });
    assert.equal(r.success, true, `回调抛错也应返回成功（已落盘），实际: ${r.display}`);
    const after = await new TaskBatchService(TEST_DIR).readBatch("u1", "b-s2");
    assert.equal(after.status, "completed", "落盘应为 completed");
  });

  it("S3(类型): cancel 落盘的 TaskNode.result 满足 shared 必填结构", async () => {
    const now = new Date().toISOString();
    const svc = new TaskBatchService(TEST_DIR);
    await svc.writeBatch("u1", {
      _version: CURRENT_TASK_BATCH_VERSION, batchId: "b-s3", userRequest: "r", parentSessionId: "s",
      status: "running", concurrency: 1, rootTaskId: "root",
      tasks: {
        root: { ...rootTask("running", ["task-1"]), },
        "task-1": exploreTask("task-1", "running"),
      },
      createdAt: now, updatedAt: now, traceId: "t",
    });
    const r = await cancelBatchJob("u1", TEST_DIR, "b-s3");
    assert.equal(r.status, "failed");
    // readBatch 即做 TaskBatchSchema.parse：能读回即 schema 合法
    const after = await svc.readBatch("u1", "b-s3");
    for (const t of Object.values(after.tasks)) {
      if (t.status === "failed") {
        assert.ok(t.result, `failed 任务 ${t.id} 应有 result`);
        assert.equal(t.result!.status, "failed");
        assert.equal(typeof t.result!.report, "string");
        assert.ok(Array.isArray(t.result!.artifacts.updatedNodeIds));
        assert.ok(Array.isArray(t.result!.artifacts.files));
        assert.equal(typeof t.result!.metrics.steps, "number");
        assert.equal(typeof t.result!.metrics.durationMs, "number");
      }
    }
  });

  it("S4a(状态): cancel 后 inflight 子任务写回 completed 不得把 batch 带活", async () => {
    const svc = new TaskBatchService(TEST_DIR);
    const now = new Date().toISOString();
    await svc.writeBatch("u1", {
      _version: CURRENT_TASK_BATCH_VERSION, batchId: "b-s4a", userRequest: "r", parentSessionId: "s",
      status: "running", concurrency: 1, rootTaskId: "root",
      tasks: {
        root: { ...rootTask("running", ["task-1"]) },
        "task-1": { ...exploreTask("task-1", "running"), startedAt: now },
      },
      createdAt: now, updatedAt: now, traceId: "t",
    });
    await cancelBatchJob("u1", TEST_DIR, "b-s4a");
    // 模拟 dispatch 写回临界区（只碰任务，不碰 batch.status，与 orchestrator.ts 写回一致）
    await svc.withBatchWrite("u1", "b-s4a", async () => {
      const batch = await svc.readBatch("u1", "b-s4a");
      batch.tasks["task-1"] = {
        ...batch.tasks["task-1"],
        status: "completed",
        result: {
          status: "completed", report: "inflight 残余写回",
          artifacts: { updatedNodeIds: [], files: [] },
          metrics: { steps: 1, durationMs: 10 },
        },
        completedAt: new Date().toISOString(),
      };
      await svc.writeBatch("u1", batch);
    });
    const after = await svc.readBatch("u1", "b-s4a");
    assert.equal(after.status, "failed", "inflight 写回后 batch 仍应 failed（不复活）");
  });

  it("S4b(状态): reviewing 中 cancel 后 review turn 的 finalize 必须被守卫拦住", async () => {
    await seedBatch("u1", "b-s4b", "reviewing");
    const first = await cancelBatchJob("u1", TEST_DIR, "b-s4b");
    assert.equal(first.status, "failed");
    const tools = makeOrchestrationTools(toolCtx("b-s4b"));
    const r = await tools["finalize_batch"].execute({ summary: "review 继续收尾" });
    assert.equal(r.success, false, `cancel 后 finalize 应被拒，实际: ${r.display}`);
    assert.equal((await new TaskBatchService(TEST_DIR).readBatch("u1", "b-s4b")).status, "failed");
  });

  it("S4c(状态): cancel 覆盖 suspended（非终态全 failed，终态不动）", async () => {
    const svc = new TaskBatchService(TEST_DIR);
    const now = new Date().toISOString();
    const mk = (id: string, status: TaskBatch["tasks"][string]["status"]): TaskBatch["tasks"][string] => ({
      id, parentId: "root", type: "explore",
      spec: { type: "explore", description: "d", acceptanceCriteria: [], inputs: {} },
      status, childIds: [], attempt: 0, createdAt: now,
      ...(status === "completed" || status === "failed"
        ? { result: { status, report: "old", artifacts: { updatedNodeIds: [], files: [] }, metrics: { steps: 1, durationMs: 1 } } }
        : {}),
    });
    await svc.writeBatch("u1", {
      _version: CURRENT_TASK_BATCH_VERSION, batchId: "b-s4c", userRequest: "r", parentSessionId: "s",
      status: "running", concurrency: 1, rootTaskId: "root",
      tasks: {
        root: { ...rootTask("running", ["t-susp", "t-pend", "t-run", "t-int", "t-done", "t-fail"]) },
        "t-susp": mk("t-susp", "suspended"),
        "t-pend": mk("t-pend", "pending"),
        "t-run": mk("t-run", "running"),
        "t-int": mk("t-int", "interrupted"),
        "t-done": mk("t-done", "completed"),
        "t-fail": mk("t-fail", "failed"),
      },
      createdAt: now, updatedAt: now, traceId: "t",
    });
    const r = await cancelBatchJob("u1", TEST_DIR, "b-s4c");
    assert.equal(r.status, "failed");
    // root + susp/pend/run/int = 5 个被翻；done/fail 不动
    assert.equal(r.cancelledTasks, 5, `应翻 5 个任务，实际 ${r.cancelledTasks}`);
    const after = await svc.readBatch("u1", "b-s4c");
    for (const id of ["t-susp", "t-pend", "t-run", "t-int"]) {
      assert.equal(after.tasks[id].status, "failed", `${id} 应 failed`);
      assert.ok((after.tasks[id].result?.report ?? "").includes("取消"), `${id} report 应记取消`);
    }
    assert.equal(after.tasks["t-done"].status, "completed");
    assert.equal(after.tasks["t-done"].result?.report, "old", "completed 的旧 result 不得被覆盖");
    assert.equal(after.tasks["t-fail"].status, "failed");
  });

  it("S4d(状态): finalize 后 root completed，scan 跳过 completed，startFromBatchId 拒绝重跑", async () => {
    await seedBatch("u1", "b-s4d", "reviewing");
    const tools = makeOrchestrationTools(toolCtx("b-s4d"));
    const r = await tools["finalize_batch"].execute({ summary: "ok" });
    assert.equal(r.success, true);
    const svc = new TaskBatchService(TEST_DIR);
    const after = await svc.readBatch("u1", "b-s4d");
    assert.equal(after.status, "completed");
    assert.equal(after.tasks[after.rootTaskId].status, "completed");
    const scan = await svc.scanForResume("u1");
    assert.ok(!scan.some((s) => s.batchId === "b-s4d"), "completed 批次不得出现在 resume 扫描中");
    await assert.rejects(
      () => runOrchestrator({
        userId: "u1", dataDir: TEST_DIR, userRequest: "r", parentSessionId: "s",
        llmConfig: MOCK_LLM_CONFIG,
        plannerModelOverride: createMockModel({ text: "x" }),
        subAgentModelOverride: createMockModel({ text: "y" }),
        concurrency: 1, startFromBatchId: "b-s4d",
      }),
      /已终态/,
      "终态批次 startFromBatchId 应拒绝重跑",
    );
  });

  it("S4e(状态): review 追加 pending 经 retry 派发后必须回到 review（B2 不得掐断重审）", async () => {
    await setupNode("u1", "node-a");
    const planner = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "write_subtask_spec", args: {
          taskId: "task-1", type: "explore", description: "探索1",
          acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-a" },
        } }] },
        { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
        { text: "plan done" },
        { toolCalls: [{ toolName: "write_subtask_spec", args: {
          taskId: "task-2", type: "explore", description: "探索2",
          acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-a" },
        } }] },
        { text: "review1 replan done" },
        { toolCalls: [{ toolName: "finalize_batch", args: { summary: "all ok" } }] },
        { text: "ok" },
      ],
    });
    const subAgent = createMockModel({
      multiRound: [{ text: "report1" }, { text: "report2" }],
    });
    const { batchId } = await (async () => {
      const { createBatchRecord } = await import("./orchestrator.js");
      const { batchId: id } = await createBatchRecord({
        userId: "u1", dataDir: TEST_DIR, userRequest: "探索", parentSessionId: "s", concurrency: 1,
      });
      return { batchId: id };
    })();
    const result = await runOrchestrator({
      userId: "u1", dataDir: TEST_DIR, userRequest: "探索", parentSessionId: "s",
      llmConfig: MOCK_LLM_CONFIG,
      plannerModelOverride: planner, subAgentModelOverride: subAgent,
      concurrency: 1, startFromBatchId: batchId,
    });
    assert.equal(result.status, "completed", `retry 重审后应 completed，实际 ${result.status}`);
    assert.equal(result.tasks["task-2"]?.status, "completed", "task-2 应被 retry 派发到 completed");
  });

  it("S5a(并发): cancel 把 pending 清零后 dispatch 应无任务可 pick（串行即真相）", async () => {
    const svc = new TaskBatchService(TEST_DIR);
    const now = new Date().toISOString();
    await svc.writeBatch("u1", {
      _version: CURRENT_TASK_BATCH_VERSION, batchId: "b-s5a", userRequest: "r", parentSessionId: "s",
      status: "running", concurrency: 1, rootTaskId: "root",
      tasks: {
        root: { ...rootTask("running", ["task-1"]) },
        "task-1": exploreTask("task-1", "pending"),
      },
      createdAt: now, updatedAt: now, traceId: "t",
    });
    await cancelBatchJob("u1", TEST_DIR, "b-s5a");
    const after = await svc.readBatch("u1", "b-s5a");
    assert.equal(after.status, "failed");
    const pendings = Object.values(after.tasks).filter((t) => t.status === "pending");
    assert.equal(pendings.length, 0, "cancel 后不应残留 pending（dispatch 即便紧接着跑也 pick 不出）");
  });

  it("S5b(并发/状态): 已终态批次 resumeFrom 必须拒绝（不得复活 failed→running）", async () => {
    const svc = new TaskBatchService(TEST_DIR);
    const now = new Date().toISOString();
    await svc.writeBatch("u1", {
      _version: CURRENT_TASK_BATCH_VERSION, batchId: "b-s5b", userRequest: "r", parentSessionId: "s",
      status: "failed", concurrency: 1, rootTaskId: "root",
      tasks: {
        root: {
          id: "root", parentId: null, type: "explore",
          spec: { type: "explore", description: "r", acceptanceCriteria: [], inputs: {} },
          status: "failed", childIds: ["task-1", "task-2"], attempt: 0, createdAt: now,
        },
        "task-1": { ...exploreTask("task-1", "interrupted") },
        "task-2": { ...exploreTask("task-2", "pending") },
      },
      createdAt: now, updatedAt: now, traceId: "t",
    });
    await assert.rejects(
      () => runOrchestrator({
        userId: "u1", dataDir: TEST_DIR, userRequest: "r", parentSessionId: "s",
        llmConfig: MOCK_LLM_CONFIG,
        plannerModelOverride: createMockModel({ toolCalls: [{ toolName: "finalize_batch", args: {} }] }),
        subAgentModelOverride: createMockModel({ text: "report" }),
        concurrency: 1, resumeFrom: { batchId: "b-s5b" },
      }),
      /终态/,
      "failed 批次 resume 应拒绝",
    );
    const after = await svc.readBatch("u1", "b-s5b");
    assert.equal(after.status, "failed", "拒绝后落盘仍 failed");
    assert.equal(after.tasks["task-1"].status, "interrupted", "拒绝后 interrupted 不得被翻成 pending");
    assert.equal(after.tasks["task-2"].status, "pending", "拒绝后 pending 不得被派发");
  });

  it("S5c(并发/CAS): finalize 读写必须走 withBatchWrite 临界区（注释 CAS 要有实现）", async () => {
    await seedBatch("u1", "b-s5c", "reviewing");
    const proto = TaskBatchService.prototype;
    const orig = proto.withBatchWrite;
    let calls = 0;
    proto.withBatchWrite = async function <T>(userId: string, batchId: string, fn: () => Promise<T>): Promise<T> {
      calls++;
      return orig.call(this, userId, batchId, fn);
    };
    try {
      const tools = makeOrchestrationTools(toolCtx("b-s5c"));
      const r = await tools["finalize_batch"].execute({ summary: "s" });
      assert.equal(r.success, true);
      assert.ok(calls >= 1, `finalize 应进 withBatchWrite 临界区，实际 calls=${calls}`);
    } finally {
      proto.withBatchWrite = orig;
    }
  });

  it("S6(一致性): 旧语义不变——planning 仍可写 spec；running 仍被 scan 返回（仅 failed 新增跳过）", async () => {
    await seedBatch("u1", "b-s6-plan", "planning");
    const tools = makeOrchestrationTools(toolCtx("b-s6-plan"));
    const w = await tools["write_subtask_spec"].execute({
      taskId: "t1", type: "explore", description: "d",
      acceptanceCriteria: [], inputs: { nodeId: "node-a" },
    });
    assert.equal(w.success, true, `planning 写 spec 应成功（旧语义），实际: ${w.display}`);
    const svc = new TaskBatchService(TEST_DIR);
    const scan = await svc.scanForResume("u1");
    assert.ok(scan.some((s) => s.batchId === "b-s6-plan"), "planning/running 非终态批次仍应被 scan 返回");
    await seedBatch("u1", "b-s6-f", "failed");
    const scan2 = await svc.scanForResume("u1");
    assert.ok(!scan2.some((s) => s.batchId === "b-s6-f"), "failed 批次应跳过（B2 新增）");
  });
});
