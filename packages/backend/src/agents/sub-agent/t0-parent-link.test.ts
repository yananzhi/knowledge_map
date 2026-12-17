/**
 * T0-RED（M7 Phase A）：主 turn 派发的子 agent 不得是孤儿。
 *
 * 生产路径：executeAgentFlow run1/run2 → start_batch → orchestrator →
 * dispatchSubAgent → 薄壳 runExploreHtmlAgent（T0 前 ctx 无 parentTraceCtx）→
 * runSubAgentLoop 建 rootSpan（新 traceId、新文件、depth=0、无 parent_span_id）。
 * 实测：22/22 含 subagent 事件的 trace 文件全是此形态。
 *
 * 修法（见 plan/tmp/2026-09-16-m7-phase-a-orthogonal.md §0）：
 * 显式透传 parentTraceCtx（agent-flow flowSpan → batch deps → toolCtx →
 * orchestrator common → 薄壳 → runner childSpan）。不包 runSpan（generator
 * yield 边界 ALS 语义不可靠）。
 * 本用例修前应红（断言失败），修后应绿。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { executeAgentFlow, type AgentFlowInput } from "../agent-flow.js";
import { createMockModel } from "../mock-llm.js";
import { TestContext } from "../test-context.js";
import { MapService } from "../../services/map-service.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { queryBatchJob } from "../orchestrator/background-batch.js";
import { readTraceLog, readAgentFile, listAgentFiles } from "../trace.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import type { SSEEvent } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), `data-test-m7-t0-${process.pid}-${Date.now()}`);

function llmConfig() {
  return {
    protocol: "openai", provider: "mock", model: "mock-model",
    api_key: "test-key", base_url: "http://localhost",
  };
}

async function setupUser(userId: string): Promise<void> {
  const ctx = new TestContext(TEST_DIR);
  await ctx.initUser(userId, [{ id: "math", label: "数学" }]);
  const index = await ctx.chatService.readIndex(userId);
  if (!index.active_session_id) await ctx.chatService.createSession(userId);
  const mapService = new MapService(TEST_DIR);
  await mapService.addNode(userId, "math", { id: "node-a", label: "node-a" });
  await mapService.addHtmlFile(userId, "node-a", "node-a.html",
    `<!DOCTYPE html><html><head><title>T</title></head><body><div id="a"></div></body></html>`);
}

function plannerMock() {
  return createMockModel({
    multiRound: [
      // S12 起 Plan 先调 B2 分类器（本文件批次全带快照，首轮恒为分类轮；返回 [] 表无追补）
      { text: "[]" },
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

/** 扫新旧两种布局，找出全部 subagent_start 行（T1 后行住 agents/，legacy 文件无行）。 */
async function findSubagentStartRows(): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  const tracesDir = path.join(TEST_DIR, "u1", "traces");
  if (!(await fse.pathExists(tracesDir))) return out;
  for (const f of await fse.readdir(tracesDir)) {
    if (!f.endsWith(".jsonl") || f === "_index.jsonl") continue;
    for (const row of await readTraceLog(TEST_DIR, "u1", f.slice(0, -".jsonl".length))) {
      if (row["event"] === "subagent_start") out.push(row);
    }
  }
  for (const agentId of await listAgentFiles(TEST_DIR, "u1")) {
    for (const row of await readAgentFile(TEST_DIR, "u1", agentId)) {
      if (row["event"] === "subagent_start") out.push(row);
    }
  }
  return out;
}

describe("M7-T0：子 agent 谱系不断链", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("主 turn 批量派发的 explore 子 agent 行含 parent_span_id（非孤儿）", async () => {
    await setupUser("u1");
    const model = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "activate_skill", args: { skill: "batch", reason: "批量建页" } }] },
        { text: "正在为你启动批量任务" },
        { toolCalls: [{ toolName: "start_batch", args: { user_request: "批量探索" } }] },
        { text: "批量任务已在后台完成" },
      ],
    });
    const input = {
      userId: "u1", userMessage: "批量探索节点", dataDir: TEST_DIR,
      llmConfig: llmConfig(), modelOverride: model as never,
      skillBatch: {
        plannerModelOverride: plannerMock(),
        subAgentModelOverride: createMockModel({ text: "report" }),
      },
    } satisfies AgentFlowInput;
    const events: SSEEvent[] = [];
    for await (const e of executeAgentFlow(input)) events.push(e);
    assert.equal(events.filter((e) => e.type === "done").length, 1, "全局只能有 1 个 done");

    // 等后台批次完成
    const batches = await new TaskBatchService(TEST_DIR).listBatches("u1");
    assert.equal(batches.length, 1, "应建 1 个批次");
    let summary = await queryBatchJob("u1", TEST_DIR, batches[0]);
    for (let i = 0; i < 150 && summary.status !== "completed" && summary.status !== "failed"; i++) {
      await new Promise((r) => setTimeout(r, 100));
      summary = await queryBatchJob("u1", TEST_DIR, batches[0]);
    }
    assert.equal(summary.status, "completed", "批次应完成");

    const rows = await findSubagentStartRows();
    assert.ok(rows.length > 0, "应有 subagent_start 行落盘");
    for (const row of rows) {
      assert.ok(typeof row["parent_span_id"] === "string" && (row["parent_span_id"] as string).length > 0,
        `子 agent 行必须带 parent_span_id（孤儿即红），实际: ${JSON.stringify(row).slice(0, 300)}`);
      assert.ok(typeof row["depth"] === "number" && (row["depth"] as number) >= 1,
        `子 agent 行 depth 应 >= 1，实际: ${JSON.stringify(row).slice(0, 300)}`);
      // D4：turn(0) → batch 根(1) → 子(2)，explore 子行 depth 精确为 2
      assert.equal(row["depth"], 2,
        `explore 子 agent 行 depth 应精确为 2（turn0/batch1/子2），实际: ${JSON.stringify(row).slice(0, 300)}`);
      // T1：子行住自己的 agent 文件，且带归属字段
      assert.equal(row["agent_id"], "ag_explore-node-a");
      assert.equal(row["task_id"], "explore-node-a");
      assert.ok(typeof row["turn_trace_id"] === "string");
    }
  });

  it("T3：主 agent 文件的 step_finish/stream_start 行带归属四字段", async () => {
    await setupUser("u1");
    const model = createMockModel({ text: "ok" });
    const input = {
      userId: "u1", userMessage: "你好", dataDir: TEST_DIR,
      llmConfig: llmConfig(), modelOverride: model as never,
    } satisfies AgentFlowInput;
    for await (const _ of executeAgentFlow(input)) { /* drain */ }
    const index = await new TestContext(TEST_DIR).chatService.readIndex("u1");
    const sessionId = index.active_session_id!;
    assert.ok(sessionId, "应有活跃会话");
    const mainRows = await readAgentFile(TEST_DIR, "u1", sessionId);
    assert.ok(mainRows.length > 0, "主 agent 文件应有行");
    const stepRows = mainRows.filter((r) => r["event"] === "step_finish");
    assert.ok(stepRows.length > 0, "应有 step_finish 行");
    for (const row of stepRows) {
      assert.equal(row["session_id"], sessionId);
      assert.equal(row["agent_id"], sessionId);
      assert.equal(row["turn"], 1);
      assert.ok(typeof row["turn_trace_id"] === "string" && (row["turn_trace_id"] as string).startsWith("t_"));
    }
    const streamRows = mainRows.filter((r) => r["event"] === "stream_start");
    assert.ok(streamRows.length > 0, "应有 stream_start 行");
    for (const row of streamRows) {
      assert.equal(row["session_id"], sessionId);
      assert.equal(row["agent_id"], sessionId);
      assert.ok(typeof row["turn_trace_id"] === "string");
    }
    // Phase A 验收 3：新路由的行不住旧文件。turn 内允许 guidance 类
    // turn 外调用（M1 显式非目标，自带 traceId）留自己的 legacy 文件，
    // 但 legacy 文件里不得出现带 turn_trace_id 的新路由行。
    const turnIds = new Set(
      mainRows.map((r) => r["turn_trace_id"]).filter((t) => typeof t === "string"));
    assert.ok(turnIds.size > 0, "行应带 turn_trace_id");
    for (const tid of turnIds) {
      const legacyFile = path.join(TEST_DIR, "u1", "traces", `${tid}.jsonl`);
      if (!(await fse.pathExists(legacyFile))) continue;
      const lines = (await fse.readFile(legacyFile, "utf-8")).split("\n").filter(Boolean);
      for (const line of lines) {
        const row = JSON.parse(line) as Record<string, unknown>;
        assert.ok(!("turn_trace_id" in row), `legacy 文件不得含新路由行: ${tid}`);
      }
    }
  });
});
