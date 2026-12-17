/**
 * usage-capture.test.ts — M7 Phase B（T4）：子 agent + planner 的 usage 落盘。
 *
 * - TC-M7-7a：runner 收尾写 step_finish（与主流程同构字段）进**自己**的 agent 文件
 * - TC-M7-7b：planner turn 写 step_finish 进**主** agent 文件（planner 无独立 agent 文件）
 * - 失败路径：无 usage 不硬造 step_finish 行（usage_recorded 保持 false 语义）
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createMockModel } from "../mock-llm.js";
import { runSubAgentLoop } from "./runner.js";
import { runPlannerTurn } from "../orchestrator/planner-turn.js";
import { executeAgentFlow } from "../agent-flow.js";
import { TestContext } from "../test-context.js";
import { MapService } from "../../services/map-service.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { queryBatchJob } from "../orchestrator/background-batch.js";
import { rootSpan, generateTraceId } from "../trace.js";
import { readAgentFile, listAgentFiles } from "../trace.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import type { SubAgentSpec, SubAgentRunInput } from "./types.js";
import type { LanguageModelV3 } from "@ai-sdk/provider";

const TEST_DIR = path.join(process.cwd(), `data-test-m7-t4-${process.pid}-${Date.now()}`);
const USER = "u1";

function echoSpec(): SubAgentSpec {
  return {
    type: "explore",
    buildSystemPrompt: () => "you are an echo sub-agent",
    buildTools: () => ({}),
    maxSteps: 3,
    allowNesting: false,
    thinkingMode: "disabled",
    readOnly: true,
  };
}

function subInput(model: LanguageModelV3, extra?: Partial<SubAgentRunInput>): SubAgentRunInput {
  return {
    taskId: "task-cap",
    type: "explore",
    description: "capture usage",
    inputs: {},
    ctx: { userId: USER, dataDir: TEST_DIR, sessionId: "s_cap", parentAgentId: "s_cap" },
    model,
    ...extra,
  };
}

function llmConfig() {
  return {
    protocol: "openai", provider: "mock", model: "mock-model",
    api_key: "test-key", base_url: "http://localhost",
  };
}

describe("M7-T4：子 agent + planner usage 落盘", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("TC-M7-7a：runner step_finish 进自己文件（字段与主流程同构）", async () => {
    const model = createMockModel({
      text: "done",
      usage: { inputTokens: 200, outputTokens: 40, cacheReadTokens: 150 },
    });
    const r = await runSubAgentLoop(subInput(model as never), echoSpec());
    assert.equal(r.status, "completed");
    const rows = await readAgentFile(TEST_DIR, USER, "ag_task-cap");
    const finishes = rows.filter((row) => row["event"] === "step_finish");
    assert.equal(finishes.length, 1, "子 agent 每 turn 应有 1 行 step_finish");
    const f = finishes[0];
    assert.equal(f["usage_cache_read"], 150);
    assert.equal(f["usage_input_total"], 200);
    // streamText 返回的是 AI SDK 归一后的 V2-flat 形状（inputTokens 数字 +
    // cachedInputTokens），extract 走 v2-flat 分支，值与 mock 设定一致
    assert.equal(f["usage_cache_source"], "v2-flat");
    assert.equal(f["usage_input"], 200);
    assert.equal(f["usage_output"], 40);
    // 主流程同构字段（聚合侧零分支）
    for (const k of ["usage_total", "usage_raw_keys", "usage_inputTokens",
      "usage_outputTokens", "assembly_system_hash", "assembly_tools_hash", "assembly_prefix_hash"]) {
      assert.ok(f[k] !== undefined, `同构字段缺失: ${k}`);
    }
    assert.ok(typeof f["assembly_system_hash"] === "string" && (f["assembly_system_hash"] as string).length > 0);
    // 归属：行在自己文件里，且 agent_id 指向自己
    assert.equal(f["agent_id"], "ag_task-cap");
    assert.equal(f["session_id"], "s_cap");
  });

  it("TC-M7-7b：planner step_finish 进主 agent 文件", async () => {
    const model = createMockModel({
      text: "plan text",
      usage: { inputTokens: 300, outputTokens: 50, cacheReadTokens: 100 },
    });
    const toolCtx = {
      userId: USER,
      dataDir: TEST_DIR,
      batchId: "batch-cap",
      model: model as never,
      llmConfig: llmConfig() as never,
      llmConfigMeta: { protocol: "openai", model: "mock-model", baseUrl: "http://localhost" },
      sessionId: "s_cap",
    };
    const res = await runPlannerTurn(
      "plan", toolCtx, model as never,
      rootSpan(generateTraceId(), "batch-cap"), "做点什么",
      { maxSteps: 3 },
    );
    assert.ok(res.text.length > 0);
    const rows = await readAgentFile(TEST_DIR, USER, "s_cap");
    const finishes = rows.filter((row) => row["event"] === "step_finish");
    assert.equal(finishes.length, 1, "planner 每 turn 应有 1 行 step_finish（进主文件）");
    const f = finishes[0];
    assert.equal(f["agent_id"], "s_cap");
    assert.equal(f["usage_cache_read"], 100);
    assert.equal(f["usage_input_total"], 300);
    assert.equal(f["usage_cache_source"], "v2-flat"); // 同 7a：归一后形状
    assert.ok(typeof f["assembly_system_hash"] === "string");
  });

  it("失败路径：runner 抛错 → 无 step_finish（无 usage 不硬造）", async () => {
    const model = createMockModel({
      text: "never",
      onBeforeStream: async () => { throw new Error("boom"); },
    });
    const r = await runSubAgentLoop(subInput(model as never), echoSpec());
    assert.equal(r.status, "failed");
    const rows = await readAgentFile(TEST_DIR, USER, "ag_task-cap");
    assert.equal(rows.filter((row) => row["event"] === "step_finish").length, 0);
    assert.ok(rows.some((row) => row["event"] === "subagent_end" && row["status"] === "failed"));
  });

  it("验收3：mock 批量全链路 → 子 agent 文件有 step_finish（requests > 0）", async () => {
    const ctx = new TestContext(TEST_DIR);
    await ctx.initUser(USER, [{ id: "math", label: "数学" }]);
    const mapService = new MapService(TEST_DIR);
    await mapService.addNode(USER, "math", { id: "node-a", label: "node-a" });
    await mapService.addHtmlFile(USER, "node-a", "node-a.html",
      `<!DOCTYPE html><html><head><title>T</title></head><body><div id="a"></div></body></html>`);
    const plannerModel = createMockModel({
      multiRound: [
        // S12 起 Plan 先调 B2 分类器（本文件批次全带快照，首轮恒为分类轮；返回 [] 表无追补）
        { text: "[]" },
        { toolCalls: [{ toolName: "write_subtask_spec", args: {
          taskId: "task-1", type: "explore", description: "探索",
          acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-a" },
        } }], usage: { inputTokens: 300, outputTokens: 50, cacheReadTokens: 100 } },
        { toolCalls: [{ toolName: "dispatch_pending", args: {} }],
          usage: { inputTokens: 300, outputTokens: 50, cacheReadTokens: 100 } },
        { text: "done" },
      ],
      subsequentResponse: { toolCalls: [{ toolName: "finalize_batch", args: { summary: "ok" } }] },
    });
    const mainModel = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "activate_skill", args: { skill: "batch", reason: "批量" } }] },
        { text: "正在启动批量" },
        { toolCalls: [{ toolName: "start_batch", args: { user_request: "批量探索" } }] },
        { text: "批量已在后台完成" },
      ],
    });
    for await (const _e of executeAgentFlow({
      userId: USER, userMessage: "批量探索节点", dataDir: TEST_DIR,
      llmConfig: llmConfig() as never, modelOverride: mainModel as never,
      skillBatch: {
        plannerModelOverride: plannerModel as never,
        subAgentModelOverride: createMockModel({
          text: "report",
          usage: { inputTokens: 200, outputTokens: 40, cacheReadTokens: 150 },
        }) as never,
      },
    })) { /* consume */ }
    const batches = await new TaskBatchService(TEST_DIR).listBatches(USER);
    assert.equal(batches.length, 1);
    let summary = await queryBatchJob(USER, TEST_DIR, batches[0]);
    for (let i = 0; i < 150 && summary.status !== "completed" && summary.status !== "failed"; i++) {
      await new Promise((r) => setTimeout(r, 100));
      summary = await queryBatchJob(USER, TEST_DIR, batches[0]);
    }
    assert.equal(summary.status, "completed");
    // 子 agent 文件的 step_finish 行：usage 真带账单
    const agentFiles = await listAgentFiles(TEST_DIR, USER);
    const subFiles = agentFiles.filter((f) => f.startsWith("ag_"));
    assert.ok(subFiles.length > 0, "批量应产生子 agent 文件");
    let subFinish = 0;
    for (const f of subFiles) {
      const rows = await readAgentFile(TEST_DIR, USER, f.replace(/\.jsonl$/, ""));
      subFinish += rows.filter((row) =>
        row["event"] === "step_finish" && typeof row["usage_cache_read"] === "number").length;
    }
    assert.ok(subFinish > 0, "子 agent 节点 requests > 0 且带 usage");
  });
});
