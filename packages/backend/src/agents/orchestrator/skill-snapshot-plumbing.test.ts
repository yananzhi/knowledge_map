/**
 * skill-snapshot-plumbing.test.ts — S9：快照写入链路透传（只写不读，下游 S10 才读）。
 *
 * 三条生产链路 + 两个落盘点：
 *  start_batch 工具 → startBatchJob → createBatchRecord ─┐
 *  advance(prebuild) 工具 → startUnifiedBatch → planning ┤→ 记录含 skillSnapshot
 *  confirm 工具 → confirmBuildDecision → startPrebuildBatch ┘（legacy 落盘点）
 * 快照 thunk 在 execute 时读 live 状态冻结；缺席 ⇒ 老形状（下游 fail-open，S10 验）。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { createMockModel } from "../mock-llm.js";
import { createBatchRecord } from "./orchestrator.js";
import { runPlannerTurn } from "./planner-turn.js";
import { startBatchJob, queryBatchJob } from "./background-batch.js";
import { makeBatchJobTools, START_BATCH_TOOL_NAME } from "./batch-job-tools.js";
import { startUnifiedBatch } from "./unified-batch.js";
import { startPrebuildBatch } from "../../services/learning-prebuild-service.js";
import { createBuildDecision, confirmBuildDecision } from "../learning-to-batch.js";
import { makeBridgeTools, CONFIRM_BUILD_TOOL_NAME } from "../tools/bridge-tools.js";
import { makeLearningTools } from "../tools/learning-tools.js";
import { MapService } from "../../services/map-service.js";
import { LearningPlanService } from "../../services/learning-plan-service.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import type { LLMConfig } from "../../services/llm/llm.js";
import type { SkillSnapshot } from "@knowledge-world/shared";
import type { ToolContext } from "../tools/context.js";

const TEST_DIR = path.join(process.cwd(), `data-test-snap-plumb-${process.pid}-${Date.now()}`);
const USER = "u1";
const NOW = "2026-09-08T12:00:00.000Z";
const SLUGS = { "角度": "angle", "直角三角形": "right-triangle" };

const MOCK_LLM_CONFIG: LLMConfig = {
  protocol: "openai",
  provider: "mock",
  model: "mock-model",
  api_key: "mock-key",
  base_url: "http://mock",
  max_tokens: 4096,
};

const SNAP: SkillSnapshot = {
  version: 1,
  always: "## 常驻要求\n叫小帅哥。",
  inherited: [{ name: "timer", instructions: "加计时器。" }],
  manifest: [
    { name: "batch", description: "批量。" },
    { name: "timer", description: "计时器。" },
  ],
  manifestVersion: "abc123def456",
};

function plannerMock() {
  return createMockModel({
    multiRound: [
      // S12 起 Plan 先调 B2 分类器（有快照才调；本文件用例全带快照，故首轮恒为分类轮）
      { text: "[]" },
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

async function setupNode(nodeId: string): Promise<void> {
  const nodeDir = path.join(TEST_DIR, USER, "nodes", nodeId);
  await fse.ensureDir(nodeDir);
  await fse.writeFile(path.join(nodeDir, `${nodeId}.html`), "<!DOCTYPE html><html><body></body></html>");
  await fse.writeJson(path.join(nodeDir, "node.json"), {
    id: nodeId, label: nodeId, parent: "root", children: [],
    status: "need_review", node_type: "page", html_files: [`${nodeId}.html`],
  });
}

async function waitTerminal(batchId: string): Promise<string> {
  let status = "";
  for (let i = 0; i < 150; i++) {
    await new Promise((r) => setTimeout(r, 100));
    status = (await queryBatchJob(USER, TEST_DIR, batchId)).status;
    if (status === "completed" || status === "failed") break;
  }
  return status;
}

describe("S9 快照写入链路", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("createBatchRecord：带快照落盘 round-trip；不带=老形状（键缺席）", async () => {
    const withSnap = await createBatchRecord({
      userId: USER, dataDir: TEST_DIR, userRequest: "建页", parentSessionId: "s",
      skillSnapshot: SNAP,
    });
    const reread = await new TaskBatchService(TEST_DIR).readBatch(USER, withSnap.batchId);
    assert.deepEqual(reread.skillSnapshot, SNAP);

    const without = await createBatchRecord({
      userId: USER, dataDir: TEST_DIR, userRequest: "建页", parentSessionId: "s",
    });
    const rereadOld = await new TaskBatchService(TEST_DIR).readBatch(USER, without.batchId);
    assert.equal(rereadOld.skillSnapshot, undefined);
    assert.equal("skillSnapshot" in rereadOld, false);
  });

  it("startBatchJob：快照进记录（后台照常跑完，快照不断 run）", async () => {
    await setupNode("node-a");
    const { batchId } = await startBatchJob({
      userId: USER, dataDir: TEST_DIR, userRequest: "探索节点", parentSessionId: "sess-1",
      llmConfig: MOCK_LLM_CONFIG,
      plannerModelOverride: plannerMock(),
      subAgentModelOverride: createMockModel({ text: "探索报告" }),
      concurrency: 1,
      skipTerminalFollowup: true,
      skipMilestones: true,
      skillSnapshot: SNAP,
    });
    const mid = await new TaskBatchService(TEST_DIR).readBatch(USER, batchId);
    assert.deepEqual(mid.skillSnapshot, SNAP);
    assert.equal(await waitTerminal(batchId), "completed");
  });

  it("start_batch 工具：execute 时调 thunk 冻结（读 live 值，非 deps 构建时）", async () => {
    await setupNode("node-a");
    let liveInherited = "v1";
    const tools = makeBatchJobTools({
      userId: USER, dataDir: TEST_DIR, llmConfig: MOCK_LLM_CONFIG,
      plannerModelOverride: plannerMock(),
      subAgentModelOverride: createMockModel({ text: "探索报告" }),
      skipTerminalFollowup: true,
      skipMilestones: true,
      getSkillSnapshot: () => ({ ...SNAP, always: liveInherited }),
    });
    liveInherited = "v2-冻结时刻读数";
    const out = await tools[START_BATCH_TOOL_NAME].execute!({
      user_request: "探索节点", parent_session_id: "sess-1", concurrency: 1,
    });
    assert.equal(out.result, "success");
    const batchId = String((out.data as { batch_id?: unknown } | undefined)?.batch_id ?? out.display.match(/batch-[0-9a-f]+/)?.[0] ?? "");
    assert.ok(batchId.startsWith("batch-"), `应返回 batch_id，实际：${out.display.slice(0, 120)}`);
    const batch = await new TaskBatchService(TEST_DIR).readBatch(USER, batchId);
    assert.equal(batch.skillSnapshot?.always, "v2-冻结时刻读数");
    assert.equal(await waitTerminal(batchId), "completed");
  });
});

describe("S11 快照冻结（R10：跑飞中改 Skill 不影响批次）", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  function systemOf(options: Record<string, unknown>): string {
    if (typeof options.system === "string" && options.system.length > 0) return options.system;
    const prompt = options.prompt;
    if (!Array.isArray(prompt)) return "";
    return prompt
      .filter((m) => (m as { role?: string } | undefined)?.role === "system")
      .map((m) => {
        const content = (m as { content?: unknown }).content;
        return typeof content === "string" ? content : "";
      })
      .join("\n");
  }

  it("记录级：建批后改 Skill 文件/开关，重读快照逐字节不变", async () => {
    const { batchId } = await createBatchRecord({
      userId: USER, dataDir: TEST_DIR, userRequest: "建页", parentSessionId: "s",
      skillSnapshot: SNAP,
    });
    // 建批后大改 Skill：改文件内容 + 新增文件 + 写停用开关
    await fse.outputFile(
      path.join(TEST_DIR, USER, "skills", "timer", "SKILL.md"),
      "---\nname: timer\ndescription: \"改过的描述。\"\nversion: 99\n---\n改过的正文。",
      "utf8",
    );
    await fse.outputFile(
      path.join(TEST_DIR, USER, "skills", "late", "SKILL.md"),
      "---\nname: late\ndescription: \"建批后才来的。\"\nversion: 1\n---\n迟到正文。",
      "utf8",
    );
    await fse.writeJson(path.join(TEST_DIR, USER, "skills-state.json"), {
      version: 1,
      disabledSkillIds: ["timer"],
    });
    const reread = await new TaskBatchService(TEST_DIR).readBatch(USER, batchId);
    assert.deepEqual(reread.skillSnapshot, SNAP);
  });

  it("下游级：planner 读到的是冻结本（不是改后的活文件）", async () => {
    const { batchId } = await createBatchRecord({
      userId: USER, dataDir: TEST_DIR, userRequest: "建页", parentSessionId: "s",
      skillSnapshot: SNAP,
    });
    await fse.outputFile(
      path.join(TEST_DIR, USER, "skills", "timer", "SKILL.md"),
      "---\nname: timer\ndescription: \"改过的描述。\"\nversion: 99\n---\n改过的正文。",
      "utf8",
    );
    const captured: Array<Record<string, unknown>> = [];
    const model = createMockModel({
      // S12 起首轮是分类器（返回 [] 表无追补），次轮才是 planner turn
      multiRound: [{ text: "[]" }, { text: "ok" }],
      onCallOptions: (options) => captured.push(options as Record<string, unknown>),
    });
    const { rootSpan, generateTraceId } = await import("../trace.js");
    await runPlannerTurn(
      "plan",
      {
        userId: USER, dataDir: TEST_DIR, batchId,
        model: model as never, llmConfig: MOCK_LLM_CONFIG,
        llmConfigMeta: { protocol: "openai", model: "mock-model", baseUrl: "http://mock" },
      },
      model as never,
      rootSpan(generateTraceId(), batchId),
      "建页",
      { maxSteps: 1 },
    );
    // S12 起第 0 个是分类器调用（无 system），取首个非空 system
    const system = captured.map((o) => systemOf(o)).find((s) => s.length > 0) ?? "";
    assert.ok(system.includes("加计时器。"), "应含冻结时的正文");
    assert.ok(!system.includes("改过的正文"), "不得含建批后改的活文件内容");
  });
});

describe("S9 prebuild 两条链路", () => {
  let mapService: MapService;
  let plans: LearningPlanService;
  let tasks: TaskBatchService;
  let planId: string;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    mapService = new MapService(TEST_DIR);
    await mapService.initUser(USER, [{ id: "math", label: "数学" }]);
    plans = new LearningPlanService(mapService, { nowFn: () => NOW, idGen: () => "plan-1" });
    tasks = new TaskBatchService(TEST_DIR);
    const plan = await plans.createPlan(USER, {
      goal: "学习直角三角形",
      goal_concept: "直角三角形",
      overview: { purpose: "入门", status: "pending" },
      prerequisites: [],
      concepts: [
        { id: "c-angle", parent_id: null, concept: "角度", depends_on: [], tasks: [{ task_type: "intro", target_concept: "角度" }, { task_type: "quiz", target_concept: "角度" }] },
        { id: "c-right", parent_id: null, concept: "直角三角形", depends_on: ["c-angle"], tasks: [{ task_type: "intro", target_concept: "直角三角形" }, { task_type: "quiz", target_concept: "直角三角形" }] },
      ] as never,
      applications: [],
    });
    planId = plan.id;
  });

  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("startPrebuildBatch（legacy 落盘点）：deps 快照进记录", async () => {
    const out = await startPrebuildBatch(
      {
        dataDir: TEST_DIR, userId: USER, plans, mapService, taskService: tasks,
        sessionId: "s-1", selectedNodeId: "math", idGen: () => "batch-pre-1",
        runner: () => {},
        skillSnapshot: SNAP,
      },
      { planId, scope: "full", slugs: SLUGS },
    );
    const batch = await tasks.readBatch(USER, out.batch_id);
    assert.deepEqual(batch.skillSnapshot, SNAP);
  });

  it("confirmBuildDecision：deps 快照透传到记录", async () => {
    const decision = await createBuildDecision(TEST_DIR, USER, plans, planId, "full", SLUGS);
    const out = await confirmBuildDecision(
      {
        dataDir: TEST_DIR, userId: USER, plans, mapService, taskService: tasks,
        sessionId: "s-1", runner: () => {}, skillSnapshot: SNAP,
      },
      decision.id,
    );
    const batch = await tasks.readBatch(USER, out.batch_id);
    assert.deepEqual(batch.skillSnapshot, SNAP);
  });

  it("confirm 工具：execute 时调 ctx thunk 冻结", async () => {
    const decision = await createBuildDecision(TEST_DIR, USER, plans, planId, "full", SLUGS);
    const ctx = {
      userId: USER, dataDir: TEST_DIR, mapService,
      learningPlanService: plans,
      rawLog: { sessionId: "s-1", sessionTitle: null },
      prebuildRunner: (() => {}) as never,
      getSkillSnapshot: () => SNAP,
    } as unknown as ToolContext;
    const tools = makeBridgeTools(ctx);
    const out = await tools[CONFIRM_BUILD_TOOL_NAME].execute!({ decision_id: decision.id });
    assert.equal(out.result, "success");
    const batchId = String((out.data as { batch_id?: unknown })?.batch_id ?? "");
    assert.ok(batchId.length > 0);
    const batch = await tasks.readBatch(USER, batchId);
    assert.deepEqual(batch.skillSnapshot, SNAP);
  });

  it("startUnifiedBatch（planning 入口）：prebuild 快照进记录", async () => {
    const out = await startUnifiedBatch({
      kind: "prebuild",
      prebuild: {
        dataDir: TEST_DIR, userId: USER, plans, mapService, taskService: tasks,
        sessionId: "s-1", selectedNodeId: "math",
        planId, scope: "full", slugs: SLUGS,
        runner: () => {},
        skillSnapshot: SNAP,
      },
    });
    const batch = await tasks.readBatch(USER, out.batch_id);
    assert.deepEqual(batch.skillSnapshot, SNAP);
  });

  it("advance(prebuild) 工具：execute 时调 ctx thunk 冻结", async () => {
    const ctx = {
      userId: USER, dataDir: TEST_DIR, mapService,
      learningPlanService: plans,
      rawLog: { sessionId: "s-1", sessionTitle: null },
      prebuildRunner: (() => {}) as never,
      getSkillSnapshot: () => SNAP,
    } as unknown as ToolContext;
    const tools = makeLearningTools(ctx);
    const out = await tools["advance_learning_plan"].execute!({
      plan_id: planId,
      action: { type: "prebuild", scope: "full", slugs: SLUGS },
    });
    assert.equal(out.result, "success", `advance 应成功，实际：${out.display.slice(0, 200)}`);
    const batchId = String((out.data as { batch_id?: unknown })?.batch_id ?? "");
    assert.ok(batchId.length > 0);
    const batch = await tasks.readBatch(USER, batchId);
    assert.deepEqual(batch.skillSnapshot, SNAP);
  });
});
