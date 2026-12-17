/**
 * batch-job-tools.test.ts — B1 start_batch/query_batch 工具单测（TDD 先行）。
 *
 * 覆盖设计文档 plan/tmp/2026-09-08-b1-batch-job.md 的 D5/D6。
 * 后台执行用 mock 模型，零 token。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createMockModel } from "../mock-llm.js";
import {
  makeBatchJobTools,
  START_BATCH_TOOL_NAME,
  QUERY_BATCH_TOOL_NAME,
  CANCEL_BATCH_TOOL_NAME,
  LIST_BATCHES_TOOL_NAME,
  type BatchJobToolDeps,
} from "./batch-job-tools.js";
import { createBatchRecord, queryBatchJob, waitBatchTerminal } from "./background-batch.js";
import { MapService } from "../../services/map-service.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import type { LLMConfig } from "../../services/llm/llm.js";

const TEST_DIR = path.join(process.cwd(), `data-test-job-tools-${process.pid}-${Date.now()}`);

const MOCK_LLM_CONFIG: LLMConfig = {
  protocol: "openai",
  provider: "mock",
  model: "mock-model",
  api_key: "mock-key",
  base_url: "http://mock",
  max_tokens: 4096,
};

describe("系统学习物理精讲的批量入口", () => {
  it("学习计划和物理精讲同时激活时不绕过计划另起普通批次", async () => {
    const tools = makeBatchJobTools({ ...deps(), getSkillSnapshot: () => ({
      version: 1, always: "", manifest: [], manifestVersion: "test",
      inherited: [{ name: "learning", instructions: "" }, { name: "physics-station-teaching", instructions: "" }],
    }) });
    const result = await tools.start_batch.execute({ user_request: "系统学习力学并精讲各知识点" });
    assert.equal(result.success, false);
    assert.match(result.display ?? "", /学习计划/);
  });
  it("用户明确要求系统学习而模型漏激活 learning 时，也不绕过学习计划", async () => {
    const tools = makeBatchJobTools({ ...deps(), originalUserMessage: "我想系统学习力的概念与重力，并分别精讲", getSkillSnapshot: () => ({
      version: 1, always: "", manifest: [{ name: "learning", description: "系统学习" }], manifestVersion: "test",
      inherited: [{ name: "physics-station-teaching", instructions: "" }, { name: "batch", instructions: "" }],
    }) });
    const result = await tools.start_batch.execute({ user_request: "给力和重力建立精讲页面" });
    assert.equal(result.success, false);
    assert.match(result.display ?? "", /学习计划/);
  });
});

describe("等待用户确认的交接", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });
  it("用户核对结果不明的交接后可显式确认并继续", async () => {
    const { batchId } = await createBatchRecord({ userId: "u1", dataDir: TEST_DIR, userRequest: "整理地图", parentSessionId: "sess-1" });
    const service = new TaskBatchService(TEST_DIR);
    const batch = await service.readBatch("u1", batchId);
    batch.status = "running";
    batch.tasks.main = { id: "main", parentId: "root", type: "main-agent", status: "suspended", childIds: [], attempt: 1,
      createdAt: new Date().toISOString(), spec: { type: "main-agent", description: "整理节点", acceptanceCriteria: [], inputs: {} },
      handoff: { operationId: `${batchId}/main`, state: "uncertain", attemptId: "attempt-1", reason: "执行中断" } };
    batch.tasks.root.childIds.push("main");
    await service.writeBatch("u1", batch);
    let approved = false;
    let scheduled = 0;
    const tools = makeBatchJobTools({ ...deps(), mapService: new MapService(TEST_DIR),
      consumeHandoffConfirmation: () => approved, resumeHandoff: async () => { scheduled++; } });
    assert.equal((await tools.resume_batch_handoff.execute({ batch_id: batchId, task_id: "main" })).success, false);
    assert.equal((await service.readBatch("u1", batchId)).tasks.main.status, "suspended");
    approved = true;
    assert.equal((await tools.resume_batch_handoff.execute({ batch_id: batchId, task_id: "main" })).success, true);
    const resolved = (await service.readBatch("u1", batchId)).tasks.main;
    assert.equal(resolved.status, "completed");
    assert.match(resolved.result?.report ?? "", /用户.*核对/);
    assert.equal(scheduled, 1);
  });
  it("已确认删除后节点变化时提供人工处理入口", async () => {
    const { batchId } = await createBatchRecord({ userId: "u1", dataDir: TEST_DIR, userRequest: "删除旧页", parentSessionId: "sess-1" });
    const service = new TaskBatchService(TEST_DIR);
    const batch = await service.readBatch("u1", batchId);
    batch.status = "running";
    batch.tasks.main = { id: "main", parentId: "root", type: "main-agent", status: "suspended", childIds: [], attempt: 2,
      createdAt: new Date().toISOString(), spec: { type: "main-agent", description: "删除旧页", acceptanceCriteria: [], inputs: {} },
      handoff: { operationId: `${batchId}/main`, state: "needs_user", attemptId: "attempt-2", reason: "节点已变化", confirmation: {
        kind: "delete_referrers", nodeId: "old", nodeHash: "a".repeat(64), referrers: ["old-link"], approved: true,
      } } };
    batch.tasks.root.childIds.push("main");
    await service.writeBatch("u1", batch);
    const tools = makeBatchJobTools({ ...deps(), mapService: new MapService(TEST_DIR), consumeHandoffConfirmation: (_question, kind) => kind === "manual", resumeHandoff: async () => {} });
    assert.equal((await tools.resume_batch_handoff.execute({ batch_id: batchId, task_id: "main" })).success, true);
    assert.equal((await service.readBatch("u1", batchId)).tasks.main.handoff?.manualResolution?.attemptId, "attempt-2");
  });
  it("必须先在原会话完成 ask_user，之后才能恢复一次", async () => {
    const { batchId } = await createBatchRecord({ userId: "u1", dataDir: TEST_DIR, userRequest: "删除旧页", parentSessionId: "sess-1" });
    const service = new TaskBatchService(TEST_DIR);
    const batch = await service.readBatch("u1", batchId);
    batch.status = "running";
    batch.tasks.main = { id: "main", parentId: "root", type: "main-agent", status: "suspended", childIds: [], attempt: 1,
      createdAt: new Date().toISOString(), spec: { type: "main-agent", description: "删除旧页", acceptanceCriteria: [], inputs: {} },
      handoff: { operationId: `${batchId}/main`, state: "needs_user", reason: "需要确认", confirmation: {
        kind: "delete_referrers", nodeId: "old", nodeHash: "a".repeat(64), referrers: ["old-link"], approved: false,
      } } };
    batch.tasks.root.childIds.push("main");
    await service.writeBatch("u1", batch);
    let approved = false;
    let scheduled = 0;
    const tools = makeBatchJobTools({ ...deps(), mapService: new MapService(TEST_DIR),
      consumeHandoffConfirmation: () => approved,
      resumeHandoff: async () => { scheduled++; },
    });
    const first = await tools.resume_batch_handoff.execute({ batch_id: batchId, task_id: "main" });
    assert.equal(first.success, false);
    assert.equal((await service.readBatch("u1", batchId)).tasks.main.status, "suspended");
    approved = true;
    const next = await tools.resume_batch_handoff.execute({ batch_id: batchId, task_id: "main" });
    assert.equal(next.success, true, next.display);
    assert.equal(scheduled, 1);
    assert.equal((await service.readBatch("u1", batchId)).tasks.main.handoff?.confirmation?.approved, true);
  });
});

function deps(): BatchJobToolDeps {
  return {
    userId: "u1",
    dataDir: TEST_DIR,
    llmConfig: MOCK_LLM_CONFIG,
    defaultParentSessionId: "sess-1",
    plannerModelOverride: createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "write_subtask_spec", args: {
          taskId: "task-1", type: "explore", description: "探索",
          acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-a" },
        } }] },
        { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
        { text: "done" },
      ],
      subsequentResponse: { toolCalls: [{ toolName: "finalize_batch", args: { summary: "ok" } }] },
    }),
    subAgentModelOverride: createMockModel({ text: "report" }),
  };
}

/**
 * O8 收尾：等本文件起的后台批次到终态后再删目录。
 * 否则 afterEach 的删目录与 orchestrator 临界区 2 的迟到写回抢跑，撞出
 * `TaskBatch 不存在` 的 unhandledRejection（见 `plan/tmp/todo/2026-09-15-infra-open-items.md` O8；
 * `plan/tmp/2026-09-09-validation-loop-log.md:136` 同类）。
 * 只读盘轮询，不持有内存句柄（`background-batch.ts` 的 waitBatchTerminal）。
 */
async function drainBatchesToTerminal(): Promise<void> {
  const svc = new TaskBatchService(TEST_DIR);
  try {
    const ids = await svc.listBatches("u1");
    for (const id of ids) {
      try {
        await waitBatchTerminal("u1", TEST_DIR, id, { timeoutMs: 15_000 });
      } catch { /* 终态读失败不挡 teardown */ }
    }
  } catch { /* 目录已无批次不挡 teardown */ }
}

describe("start_batch tool (D5)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => {
    await drainBatchesToTerminal();
    await removeDirWithRetry(TEST_DIR);
  });

  it("合法调用成功：返回 batch_id，盘上为 planning，后台跑到 completed", async () => {
    const tools = makeBatchJobTools(deps());
    const result = await tools[START_BATCH_TOOL_NAME].execute({ user_request: "探索节点" });
    assert.equal(result.success, true);
    const batchId = (result.data as { batch_id?: unknown }).batch_id;
    assert.ok(typeof batchId === "string" && batchId.startsWith("batch-"));

    let summary = await queryBatchJob("u1", TEST_DIR, batchId as string);
    assert.ok(summary.status === "planning" || summary.status === "running" || summary.status === "completed");

    for (let i = 0; i < 150 && summary.status !== "completed" && summary.status !== "failed"; i++) {
      await new Promise((r) => setTimeout(r, 100));
      summary = await queryBatchJob("u1", TEST_DIR, batchId as string);
    }
    assert.equal(summary.status, "completed");
  });

  it("缺 user_request 返回 error", async () => {
    const tools = makeBatchJobTools(deps());
    const result = await tools[START_BATCH_TOOL_NAME].execute({});
    assert.equal(result.success, false);
    assert.equal(result.result, "error");
  });

  it("非法 concurrency 返回 error", async () => {
    const tools = makeBatchJobTools(deps());
    for (const bad of [0, 99]) {
      const result = await tools[START_BATCH_TOOL_NAME].execute({ user_request: "r", concurrency: bad });
      assert.equal(result.success, false, `concurrency=${bad} 应拒绝`);
    }
  });

  it("planner brief 省略本轮用户要求时，持久化请求仍保留完整原文", async () => {
    const originalUserMessage = "生成两个页面，随后创建引用、移动详解页并删除旧节点 intro10。";
    const tools = makeBatchJobTools({
      ...deps(),
      originalUserMessage,
      skipTerminalFollowup: true,
      skipMilestones: true,
    });
    const result = await tools[START_BATCH_TOOL_NAME].execute({ user_request: "只生成两个页面" });
    assert.equal(result.success, true, result.display);
    const batchId = (result.data as { batch_id: string }).batch_id;
    const batch = await new TaskBatchService(TEST_DIR).readBatch("u1", batchId);
    assert.match(batch.userRequest, /用户原始完整请求/);
    assert.ok(batch.userRequest.indexOf(originalUserMessage) < batch.userRequest.indexOf("主 Agent 批量摘要"));
    assert.ok(batch.userRequest.includes(originalUserMessage));
    assert.ok(batch.userRequest.includes("只生成两个页面"));
  });

  it("元数据：非 readOnly、不脏图", async () => {
    const tools = makeBatchJobTools(deps());
    assert.equal(tools[START_BATCH_TOOL_NAME].readOnly, false);
    assert.equal(tools[START_BATCH_TOOL_NAME].mapDirty, false);
  });
});

describe("query_batch tool (D6)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => {
    await drainBatchesToTerminal();
    await removeDirWithRetry(TEST_DIR);
  });

  it("命中成功：带 status 与计数", async () => {
    const tools = makeBatchJobTools({
      ...deps(),
      skipTerminalFollowup: true,
      skipMilestones: true,
    });
    const started = await tools[START_BATCH_TOOL_NAME].execute({ user_request: "探索节点" });
    const batchId = (started.data as { batch_id: string }).batch_id;
    const result = await tools[QUERY_BATCH_TOOL_NAME].execute({ batch_id: batchId });
    assert.equal(result.success, true);
    const data = result.data as { status?: unknown; total?: unknown };
    assert.ok(typeof data.status === "string");
    assert.ok(typeof data.total === "number" && (data.total as number) >= 1);
    const summary = await waitBatchTerminal("u1", TEST_DIR, batchId);
    assert.ok(summary.status === "completed" || summary.status === "failed", `后台批次应到终态，实际 ${summary.status}`);
  });

  it("未知 id 返回 error", async () => {
    const tools = makeBatchJobTools(deps());
    const result = await tools[QUERY_BATCH_TOOL_NAME].execute({ batch_id: "batch-nope" });
    assert.equal(result.success, false);
    assert.equal(result.result, "error");
    assert.ok((result.display ?? "").includes("batch-nope"));
  });

  it("空 id 返回 error", async () => {
    const tools = makeBatchJobTools(deps());
    const result = await tools[QUERY_BATCH_TOOL_NAME].execute({ batch_id: "" });
    assert.equal(result.success, false);
  });

  it("元数据：readOnly + 轮询静默", async () => {
    const tools = makeBatchJobTools(deps());
    assert.equal(tools[QUERY_BATCH_TOOL_NAME].readOnly, true);
    assert.equal(tools[QUERY_BATCH_TOOL_NAME].silent, true);
    assert.equal(tools[QUERY_BATCH_TOOL_NAME].mapDirty, false);
  });
});

describe("list_batches tool（取消选路：run2 定位活跃 batch）", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => {
    await drainBatchesToTerminal();
    await removeDirWithRetry(TEST_DIR);
  });

  it("空用户返回空列表（不报错、不捏造）", async () => {
    const tools = makeBatchJobTools(deps());
    const result = await tools[LIST_BATCHES_TOOL_NAME].execute({});
    assert.equal(result.success, true);
    assert.deepEqual((result.data as { batches?: unknown }).batches, []);
  });

  it("新建 batch 即出现在活跃列表；cancel 后只出现在全量列表", async () => {
    const tools = makeBatchJobTools(deps());
    const started = await tools[START_BATCH_TOOL_NAME].execute({ user_request: "探索节点" });
    const batchId = (started.data as { batch_id: string }).batch_id;

    const active = await tools[LIST_BATCHES_TOOL_NAME].execute({});
    const activeIds = ((active.data as { batches?: Array<{ batch_id: string }> }).batches ?? []).map((b) => b.batch_id);
    assert.ok(activeIds.includes(batchId), "新建 batch 应在活跃列表");

    await tools[CANCEL_BATCH_TOOL_NAME].execute({ batch_id: batchId });

    const active2 = await tools[LIST_BATCHES_TOOL_NAME].execute({});
    const activeIds2 = ((active2.data as { batches?: Array<{ batch_id: string }> }).batches ?? []).map((b) => b.batch_id);
    assert.ok(!activeIds2.includes(batchId), "终态 batch 应退出活跃列表");

    const all = await tools[LIST_BATCHES_TOOL_NAME].execute({ only_active: false });
    const allIds = ((all.data as { batches?: Array<{ batch_id: string }> }).batches ?? []).map((b) => b.batch_id);
    assert.ok(allIds.includes(batchId), "全量列表应含终态 batch");
  });

  it("元数据：readOnly + 静默（R3e 写保护天然放行）", async () => {
    const tools = makeBatchJobTools(deps());
    assert.equal(tools[LIST_BATCHES_TOOL_NAME].readOnly, true);
    assert.equal(tools[LIST_BATCHES_TOOL_NAME].silent, true);
    assert.equal(tools[LIST_BATCHES_TOOL_NAME].mapDirty, false);
  });
});

describe("start_batch grounding 护栏 (F-R1-13)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => {
    await drainBatchesToTerminal();
    await removeDirWithRetry(TEST_DIR);
  });

  async function seedTraceCall(traceId: string, toolName: string): Promise<void> {
    const { appendTraceLog } = await import("../trace.js");
    await appendTraceLog(TEST_DIR, "u1", traceId, {
      trace_id: traceId,
      event: "stream_part",
      part_type: "tool-call",
      tool_name: toolName,
      tool_call_id: `call-${toolName}`,
    } as never);
  }

  function tracedDeps(traceId: string): BatchJobToolDeps {
    return { ...deps(), traceId };
  }

  it("首建放行；存量下无 grounding 则拦截并指路 list", async () => {
    const r1 = await makeBatchJobTools(deps()).start_batch.execute({ user_request: "首建" } as never);
    assert.equal((r1 as { success: boolean }).success, true);
    const r2 = await makeBatchJobTools(tracedDeps("t-fresh")).start_batch.execute({ user_request: "首建2" } as never);
    // 存量已存在（r1 建的）但本 turn 无 grounding → 应拦
    assert.equal((r2 as { success: boolean }).success, false);
    assert.match(((r2 as { display?: string }).display ?? ""), /list_batches/);
  });

  it("存量存在 + 本 turn 已 list → 放行（建第二个）", async () => {
    await makeBatchJobTools(deps()).start_batch.execute({ user_request: "首建" } as never);
    await seedTraceCall("t-grounded", "list_batches");
    const r = await makeBatchJobTools(tracedDeps("t-grounded")).start_batch.execute({ user_request: "再建" } as never);
    assert.equal((r as { success: boolean }).success, true);
    assert.ok(((r as { data?: { batch_id?: unknown } }).data?.batch_id as string).startsWith("batch-"));
  });

  it("turnHasBatchGrounding：query 亦算 grounding，无关工具不算", async () => {
    const { turnHasBatchGrounding } = await import("./batch-job-tools.js");
    assert.equal(await turnHasBatchGrounding(TEST_DIR, "u1", "t-empty"), false);
    await seedTraceCall("t-q", "query_batch");
    assert.equal(await turnHasBatchGrounding(TEST_DIR, "u1", "t-q"), true);
    await seedTraceCall("t-other", "activate_skill");
    assert.equal(await turnHasBatchGrounding(TEST_DIR, "u1", "t-other"), false);
  });

  it("F-R1-14：默认空列表但有终态批次 → 提示二次查找（防查空重建）", async () => {
    const { TaskBatchService } = await import("../../services/task-batch-service.js");
    const svc = new TaskBatchService(TEST_DIR);
    const now = new Date().toISOString();
    await svc.writeBatch("u1", {
      _version: 1, batchId: "b-done", userRequest: "旧活", parentSessionId: "s",
      status: "completed", concurrency: 1, rootTaskId: "root",
      tasks: { root: { id: "root", parentId: null, type: "explore",
        spec: { type: "explore", description: "r", acceptanceCriteria: [], inputs: {} },
        status: "completed", childIds: [], attempt: 0, createdAt: now } },
      createdAt: now, updatedAt: now, traceId: "t",
    } as never);
    const tools = makeBatchJobTools(deps());
    const def = await tools[LIST_BATCHES_TOOL_NAME].execute({});
    assert.equal(def.success, true);
    assert.ok(
      ((def as { display?: string }).display ?? "").includes("only_active=false"),
      `默认空列表应指路二次查找，实际：${(def as { display?: string }).display}`,
    );
    const all = await tools[LIST_BATCHES_TOOL_NAME].execute({ only_active: false });
    assert.ok((((all as { data?: { batches?: unknown[] } }).data?.batches ?? []).length ?? 0) >= 1);
  });
});

describe("start_batch parent_node_id 透传（E-plumbing）", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => {
    await drainBatchesToTerminal();
    await removeDirWithRetry(TEST_DIR);
  });

  /** planner mock：抓首轮 prompt（含 system 合并体），写 1 spec + dispatch + finalize（沿 D5 体例）。 */
  function plumbingDeps(extra: Record<string, unknown>) {
    const prompts: string[] = [];
    const base = deps();
    return {
      tools: makeBatchJobTools({
        ...base,
        ...extra,
        plannerModelOverride: createMockModel({
          multiRound: [
            { toolCalls: [{ toolName: "write_subtask_spec", args: {
              taskId: "task-1", type: "explore", description: "探索",
              acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-a" },
            } }] },
            { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
            { text: "done" },
          ],
          subsequentResponse: { toolCalls: [{ toolName: "finalize_batch", args: { summary: "ok" } }] },
          // streamText 不把 system 透进 doStream options（合并进 prompt 首条）→ 抓 prompt 全文查。
          onCallOptions: (opts) => {
            try { prompts.push(JSON.stringify((opts as { prompt?: unknown }).prompt ?? "")); } catch { /* ignore */ }
          },
        }),
      }),
      systems: prompts,
    };
  }

  async function runToTerminal(batchId: string) {
    let summary = await queryBatchJob("u1", TEST_DIR, batchId);
    for (let i = 0; i < 150 && summary.status !== "completed" && summary.status !== "failed"; i++) {
      await new Promise((r) => setTimeout(r, 100));
      summary = await queryBatchJob("u1", TEST_DIR, batchId);
    }
    return summary;
  }

  it("显式 parent_node_id → planner system 含可信父节", async () => {
    const { tools, systems } = plumbingDeps({});
    const r = await tools[START_BATCH_TOOL_NAME].execute({ user_request: "探索节点", parent_node_id: "math-qe" });
    assert.equal(r.success, true);
    const batchId = (r.data as { batch_id: string }).batch_id;
    assert.equal((await runToTerminal(batchId)).status, "completed");
    assert.ok(systems.length > 0, "planner 应被调用");
    assert.ok(systems.some((x) => x.includes("math-qe")), "plan prompt 应含可信父 id");
    assert.ok(systems.some((x) => x.includes("禁止自建父 hub")), "plan prompt 应禁自建 hub");
  });

  it("deps.selectedNodeId → 缺省挂载（未显式传时）", async () => {
    const { tools, systems } = plumbingDeps({ selectedNodeId: "math-qe" });
    const r = await tools[START_BATCH_TOOL_NAME].execute({ user_request: "探索节点" });
    assert.equal(r.success, true);
    const batchId = (r.data as { batch_id: string }).batch_id;
    assert.equal((await runToTerminal(batchId)).status, "completed");
    assert.ok(systems.some((x) => x.includes("math-qe")), "selected 应成缺省挂载父");
  });

  it("显式优先于 selected；两者皆无 → 旧路无可信节", async () => {
    const exp = plumbingDeps({ selectedNodeId: "math-other" });
    const r1 = await exp.tools[START_BATCH_TOOL_NAME].execute({ user_request: "探索节点", parent_node_id: "math-qe" });
    assert.equal(r1.success, true);
    assert.equal((await runToTerminal((r1.data as { batch_id: string }).batch_id)).status, "completed");
    assert.ok(exp.systems.some((x) => x.includes("math-qe")), "显式胜");
    assert.ok(!exp.systems.some((x) => x.includes("math-other")), "selected 不得覆盖显式");

    const none = plumbingDeps({});
    const r2 = await none.tools[START_BATCH_TOOL_NAME].execute({ user_request: "探索节点" });
    assert.equal(r2.success, true);
    assert.equal((await runToTerminal((r2.data as { batch_id: string }).batch_id)).status, "completed");
    assert.ok(!none.systems.some((x) => x.includes("禁止自建父 hub")), "无选中走旧路");
  });
});
