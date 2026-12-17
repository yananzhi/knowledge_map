/**
 * orchestrator.test.ts — Orchestrator 状态机 + 串行派发单测（S6）。
 *
 * 用 createMockModel 模拟父 LLM（planner turn）+ 子 agent（runSubAgent），
 * 验证：planning→running→reviewing→completed 状态机 + 串行派发 + 编排工具调用 +
 * checkpoint 落盘 + 任务树结构。
 *
 * mock 策略：
 * - plannerModelOverride：父 LLM，Plan turn 调 write_subtask_spec×2 + dispatch_pending，
 *   Review turn 调 finalize_batch
 * - subAgentModelOverride：子 agent，直接返回文本报告（explore spec）
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { createMockModel } from "../mock-llm.js";
import { runOrchestrator } from "./orchestrator.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import { readTraceLog } from "../trace.js";
import {
  createBatchControl,
  getBatchControl,
  deleteBatchControl,
  __clearBatchControlRegistryForTests,
} from "./batch-control.js";
import type { LLMConfig } from "../../services/llm/llm.js";
import type { BatchProgressEvent } from "./progress-types.js";

const TEST_DIR = path.join(process.cwd(), `data-test-orchestrator-${process.pid}-${Date.now()}`);

const MOCK_LLM_CONFIG: LLMConfig = {
  protocol: "openai",
  provider: "mock",
  model: "mock-model",
  api_key: "mock-key",
  base_url: "http://mock",
  max_tokens: 4096,
};

const TEST_HTML = `<!DOCTYPE html><html><head><title>T</title></head>
<body><div id="anim-test"><canvas id="test-canvas"></canvas></div></body></html>`;

/** 造测试节点（含 HTML + node.json，让 explore 薄壳能预读） */
async function setupNode(userId: string, nodeId: string): Promise<void> {
  const nodeDir = path.join(TEST_DIR, userId, "nodes", nodeId);
  await fse.ensureDir(nodeDir);
  await fse.writeFile(path.join(nodeDir, `${nodeId}.html`), TEST_HTML);
  await fse.writeJson(path.join(nodeDir, "node.json"), {
    id: nodeId, label: nodeId, parent: "root", children: [],
    status: "need_review", node_type: "page", html_files: [`${nodeId}.html`],
  });
}

describe("Orchestrator (S6)", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    __clearBatchControlRegistryForTests();
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    __clearBatchControlRegistryForTests();
  });

  it("恢复旧批次时将未知 generic skill 和工具分类为能力缺失", async () => {
    const service = new TaskBatchService(TEST_DIR);
    const now = new Date().toISOString();
    await service.writeBatch("u-capability", {
      _version: 2, batchId: "batch-old-generic", userRequest: "旧任务", parentSessionId: "session", status: "running",
      concurrency: 1, rootTaskId: "root", createdAt: now, updatedAt: now, traceId: "trace",
      tasks: {
        root: { id: "root", parentId: null, type: "explore", status: "running", childIds: ["generic", "tool"], attempt: 0, createdAt: now, spec: { type: "explore", description: "root", acceptanceCriteria: [], inputs: {} } },
        generic: { id: "generic", parentId: "root", type: "generic", status: "pending", childIds: [], attempt: 0, createdAt: now, spec: { type: "generic", description: "旧任务", acceptanceCriteria: [], inputs: { constraints: { skill: "missing-skill" } } } },
        tool: { id: "tool", parentId: "root", type: "generic", status: "pending", childIds: [], attempt: 0, createdAt: now, spec: { type: "generic", description: "旧任务", acceptanceCriteria: [], inputs: { constraints: { skill: "review-v2", tools: ["delete_node"] } } } },
      },
    });
    const result = await runOrchestrator({ userId: "u-capability", dataDir: TEST_DIR, userRequest: "旧任务", parentSessionId: "session", llmConfig: MOCK_LLM_CONFIG,
      resumeFrom: { batchId: "batch-old-generic" }, plannerModelOverride: createMockModel({ toolCalls: [{ toolName: "finalize_batch", args: {} }] }) });
    assert.equal(result.tasks.generic.status, "failed");
    assert.equal(result.tasks.generic.result?.failureCode, "capability_missing");
    assert.equal((await service.readBatch("u-capability", "batch-old-generic")).tasks.generic.result?.failureCode, "capability_missing");
    assert.equal(result.tasks.tool.status, "failed");
    assert.equal(result.tasks.tool.result?.failureCode, "capability_missing");
  });

  it("Review 拒绝重试 capability_missing 后可改派 main-agent 并保留原失败任务", async () => {
    const userId = "u-capability-review";
    const batchId = "batch-capability-review";
    const service = new TaskBatchService(TEST_DIR);
    const now = new Date().toISOString();
    await service.writeBatch(userId, {
      _version: 2, batchId, userRequest: "完成需要未知能力的任务", parentSessionId: "session", status: "running",
      concurrency: 1, rootTaskId: "root", createdAt: now, updatedAt: now, traceId: "trace-capability-review",
      tasks: {
        root: { id: "root", parentId: null, type: "explore", status: "running", childIds: ["generic"], attempt: 0, createdAt: now, spec: { type: "explore", description: "root", acceptanceCriteria: [], inputs: {} } },
        generic: {
          id: "generic", parentId: "root", type: "generic", status: "failed", childIds: [], attempt: 1, createdAt: now,
          spec: { type: "generic", description: "能力缺失任务", acceptanceCriteria: [], inputs: { constraints: { skill: "review-v2" } } },
          result: { status: "failed", failureCode: "capability_missing", report: "原始能力缺失报告", artifacts: { updatedNodeIds: [], files: [] }, metrics: { steps: 0, durationMs: 0 } },
        },
      },
    });
    const planner = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "retry_task", args: { taskId: "generic" } }] },
        { toolCalls: [{ toolName: "write_subtask_spec", args: {
          taskId: "main-replacement", type: "main-agent", description: "使用主 Agent 执行受支持的地图操作", acceptanceCriteria: [],
          inputs: { constraints: { verification: { tool: "delete_node", args: { node_id: "old-page" } } } },
        } }] },
        { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
        { text: "已改派到主 Agent，等待该任务完成后再审核。" },
      ],
      subsequentResponse: { toolCalls: [{ toolName: "finalize_batch", args: { summary: "保留能力缺失记录" } }] },
    });
    let handoffRuns = 0;

    const result = await runOrchestrator({
      userId, dataDir: TEST_DIR, userRequest: "完成需要未知能力的任务", parentSessionId: "session", llmConfig: MOCK_LLM_CONFIG,
      resumeFrom: { batchId }, plannerModelOverride: planner,
      executeMainAgent: async () => {
        handoffRuns++;
        return { status: "completed", report: "已由主 Agent 完成受支持的地图操作" };
      },
    });

    assert.equal(result.status, "completed", "改派后 Review 应有限收敛");
    assert.equal(Object.keys(result.tasks).length, 3, "只能新增一个明确的替代执行任务，不能重复膨胀");
    assert.equal(result.tasks.generic.status, "failed");
    assert.equal(result.tasks.generic.attempt, 1);
    assert.equal(result.tasks.generic.result?.failureCode, "capability_missing");
    assert.equal(result.tasks.generic.result?.report, "原始能力缺失报告");
    assert.equal(result.tasks["main-replacement"].status, "completed");
    assert.equal(handoffRuns, 1, "替代主 Agent 操作只能执行一次");
  });

  it("后台任务与主 Agent 交接可按依赖交错执行", async () => {
    await setupNode("u-main-flow", "node-a");
    await setupNode("u-main-flow", "node-b");
    const plannerModel = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "write_subtask_spec", args: { taskId: "a", type: "explore", description: "探索 A", inputs: { nodeId: "node-a" }, acceptanceCriteria: [] } }] },
        { toolCalls: [{ toolName: "write_subtask_spec", args: { taskId: "main", type: "main-agent", description: "整理", inputs: { constraints: { verification: { tool: "delete_node", args: { node_id: "old" } } } }, acceptanceCriteria: ["整理完成"], dependsOn: ["a"] } }] },
        { toolCalls: [{ toolName: "write_subtask_spec", args: { taskId: "b", type: "explore", description: "探索 B", inputs: { nodeId: "node-b" }, acceptanceCriteria: [], dependsOn: ["main"] } }] },
        { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
        { text: "已规划" },
      ],
      subsequentResponse: { toolCalls: [{ toolName: "finalize_batch", args: {} }] },
    });
    const result = await runOrchestrator({
      userId: "u-main-flow", dataDir: TEST_DIR, userRequest: "先探索再整理再探索", parentSessionId: "s",
      llmConfig: MOCK_LLM_CONFIG, plannerModelOverride: plannerModel,
      subAgentModelOverride: createMockModel({ text: "已探索" }), concurrency: 1,
      executeMainAgent: async ({ task }) => ({ status: "completed", report: `完成 ${task.id}` }),
    });
    assert.equal(result.status, "completed");
    assert.equal(result.tasks.main.status, "completed");
    assert.equal(result.tasks.b.status, "completed");
    assert.ok(result.tasks.a.completedAt! <= result.tasks.main.startedAt!);
    assert.ok(result.tasks.main.completedAt! <= result.tasks.b.startedAt!);
  });

  it("节点操作能力链路：拆页后按 DAG 移动、建引用、删除且不派 generic", async () => {
    await setupNode("u-node-ops-dag", "math");
    const plannerModel = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "write_subtask_spec", args: {
          taskId: "summary-page", type: "page-gen", description: "生成汇总页", acceptanceCriteria: [],
          inputs: { parentId: "math", nodeId: "ops-summary", htmlFilename: "ops-summary.html" },
        } }] },
        { toolCalls: [{ toolName: "write_subtask_spec", args: {
          taskId: "detail-page", type: "page-gen", description: "生成详情页", acceptanceCriteria: [],
          inputs: { parentId: "math", nodeId: "ops-detail", htmlFilename: "ops-detail.html" }, dependsOn: ["summary-page"],
        } }] },
        { toolCalls: [{ toolName: "write_subtask_spec", args: {
          taskId: "move-detail", type: "main-agent", description: "将详情页移动到汇总页下", acceptanceCriteria: [],
          inputs: { constraints: { verification: { tool: "move_node", args: { node_id: "ops-detail", new_parent_id: "ops-summary" } } } },
          dependsOn: ["summary-page", "detail-page"],
        } }] },
        { toolCalls: [{ toolName: "write_subtask_spec", args: {
          taskId: "link-detail", type: "main-agent", description: "在汇总页下创建详情引用", acceptanceCriteria: [],
          inputs: { constraints: { verification: { tool: "create_link_node", args: { link_id: "ops-detail-link", parent_id: "ops-summary", target_id: "ops-detail" } } } },
          dependsOn: ["move-detail"],
        } }] },
        { toolCalls: [{ toolName: "write_subtask_spec", args: {
          taskId: "delete-old", type: "main-agent", description: "删除旧页面", acceptanceCriteria: [],
          inputs: { constraints: { verification: { tool: "delete_node", args: { node_id: "old-page" } } } },
          dependsOn: ["link-detail"],
        } }] },
        { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
        { text: "计划完成" },
      ],
      subsequentResponse: { toolCalls: [{ toolName: "finalize_batch", args: { summary: "页面和节点整理完成" } }] },
    });
    const operationOrder: string[] = [];
    const result = await runOrchestrator({
      userId: "u-node-ops-dag", dataDir: TEST_DIR, userRequest: "拆成汇总页和详情页，移动详情、创建引用并删除旧页", parentSessionId: "s",
      llmConfig: MOCK_LLM_CONFIG, plannerModelOverride: plannerModel,
      subAgentModelOverride: createMockModel({ multiRound: [{ text: "汇总页完成" }, { text: "详情页完成" }] }),
      concurrency: 3,
      executeMainAgent: async ({ task }) => {
        const verification = task.spec.inputs.constraints?.verification as { tool?: string } | undefined;
        operationOrder.push(task.id);
        return { status: "completed", report: `${verification?.tool ?? "unknown"} 已成功执行` };
      },
    });

    assert.equal(result.status, "completed");
    assert.equal(Object.keys(result.tasks).length, 6, "root + 两个页面 + 三个操作，无额外/重复任务");
    assert.equal(Object.values(result.tasks).filter((task) => task.type === "generic").length, 0, "地图写操作不得冒充 generic 能力");
    assert.deepEqual(operationOrder, ["move-detail", "link-detail", "delete-old"]);
    for (const taskId of ["summary-page", "detail-page", "move-detail", "link-detail", "delete-old"]) {
      assert.equal(result.tasks[taskId].status, "completed", `${taskId} 应完成`);
    }
    assert.ok(result.tasks["summary-page"].completedAt! <= result.tasks["move-detail"].startedAt!);
    assert.ok(result.tasks["detail-page"].completedAt! <= result.tasks["move-detail"].startedAt!);
    assert.ok(result.tasks["move-detail"].completedAt! <= result.tasks["link-detail"].startedAt!);
    assert.ok(result.tasks["link-detail"].completedAt! <= result.tasks["delete-old"].startedAt!);
  });

  it("同一批次的多个主 Agent 任务按父会话串行执行", async () => {
    const plannerModel = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "write_subtask_spec", args: { taskId: "main-a", type: "main-agent", description: "读取 A", inputs: { constraints: { verification: { tool: "get_node", args: { node_id: "a" } } } }, acceptanceCriteria: ["读取 A"] } }] },
        { toolCalls: [{ toolName: "write_subtask_spec", args: { taskId: "main-b", type: "main-agent", description: "读取 B", inputs: { constraints: { verification: { tool: "get_node", args: { node_id: "b" } } } }, acceptanceCriteria: ["读取 B"] } }] },
        { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
        { text: "已规划" },
      ],
      subsequentResponse: { toolCalls: [{ toolName: "finalize_batch", args: {} }] },
    });
    let active = 0;
    let maxActive = 0;
    const result = await runOrchestrator({
      userId: "u-main-serialized", dataDir: TEST_DIR, userRequest: "依次读取 A 和 B", parentSessionId: "s",
      llmConfig: MOCK_LLM_CONFIG, plannerModelOverride: plannerModel, concurrency: 2,
      executeMainAgent: async ({ task }) => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active--;
        return { status: "completed", report: `完成 ${task.id}` };
      },
    });
    assert.equal(result.status, "completed");
    assert.equal(result.tasks["main-a"].status, "completed");
    assert.equal(result.tasks["main-b"].status, "completed");
    assert.equal(maxActive, 1, "共享父会话不能同时运行两个主 Agent turn");
  });

  it("主 Agent 交接等待用户时，下游任务不能派发或宣称批次完成", async () => {
    await setupNode("u-main-wait", "node-b");
    const plannerModel = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "write_subtask_spec", args: { taskId: "main", type: "main-agent", description: "删除旧节点", inputs: { constraints: { verification: { tool: "delete_node", args: { node_id: "old" } } } }, acceptanceCriteria: [] } }] },
        { toolCalls: [{ toolName: "write_subtask_spec", args: { taskId: "b", type: "explore", description: "探索 B", inputs: { nodeId: "node-b" }, acceptanceCriteria: [], dependsOn: ["main"] } }] },
        { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
        { text: "已规划" },
      ],
    });
    const events: BatchProgressEvent[] = [];
    const result = await runOrchestrator({
      userId: "u-main-wait", dataDir: TEST_DIR, userRequest: "删除并探索", parentSessionId: "s",
      llmConfig: MOCK_LLM_CONFIG, plannerModelOverride: plannerModel,
      subAgentModelOverride: createMockModel({ text: "不应执行" }),
      executeMainAgent: async () => ({ status: "needs_user", report: "存在引用，需要用户确认" }),
      onProgress: (event) => events.push(event),
    });
    assert.notEqual(result.status, "completed");
    assert.equal(result.tasks.main.handoff?.state, "needs_user");
    assert.equal(result.tasks.b.status, "pending");
    assert.ok(!events.some((event) => event.type === "batch_done"), "等待处理时不能发送终态事件");
    assert.doesNotMatch(result.report, /批次完成（无子任务报告）/);
  });

  it("前置后台任务失败时不执行依赖它的主 Agent 操作", async () => {
    await setupNode("u-main-failure", "node-a");
    const plannerModel = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "write_subtask_spec", args: { taskId: "a", type: "explore", description: "探索 A", inputs: { nodeId: "node-a" }, acceptanceCriteria: [] } }] },
        { toolCalls: [{ toolName: "write_subtask_spec", args: { taskId: "main", type: "main-agent", description: "删除旧节点", inputs: { constraints: { verification: { tool: "delete_node", args: { node_id: "old" } } } }, acceptanceCriteria: [], dependsOn: ["a"] } }] },
        { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
        { text: "已规划" },
      ],
    });
    let executed = 0;
    const events: BatchProgressEvent[] = [];
    const result = await runOrchestrator({
      userId: "u-main-failure", dataDir: TEST_DIR, userRequest: "探索后删除", parentSessionId: "s",
      llmConfig: MOCK_LLM_CONFIG, plannerModelOverride: plannerModel,
      subAgentModelOverride: createMockModel({ error: { type: "provider_error", message: "不可用" } }),
      executeMainAgent: async () => { executed++; return { status: "completed", report: "不应执行" }; },
      onProgress: (event) => events.push(event),
    });
    assert.equal(result.tasks.a.status, "failed");
    assert.equal(result.tasks.main.status, "failed");
    assert.match(result.tasks.main.result?.report ?? "", /前置.*失败.*未执行/);
    const blocked = events.find((event) => event.type === "subtask_end" && event.taskId === "main");
    assert.ok(blocked?.type === "subtask_end");
    assert.equal(blocked.label, "删除旧节点");
    assert.equal(blocked.taskType, "main-agent");
    assert.ok(!events.some((event) => event.type === "subtask_start" && event.taskId === "main"));
    assert.equal(executed, 0);
    assert.notEqual(result.status, "completed");
  });

  it("会话忙后交接在有限退避内重试并继续下游任务", async () => {
    await setupNode("u-main-retry", "node-b");
    const plannerModel = createMockModel({ multiRound: [
      { toolCalls: [{ toolName: "write_subtask_spec", args: { taskId: "main", type: "main-agent", description: "操作", inputs: { constraints: { verification: { tool: "delete_node", args: { node_id: "old" } } } }, acceptanceCriteria: [] } }] },
      { toolCalls: [{ toolName: "write_subtask_spec", args: { taskId: "b", type: "explore", description: "探索", inputs: { nodeId: "node-b" }, acceptanceCriteria: [], dependsOn: ["main"] } }] },
      { toolCalls: [{ toolName: "dispatch_pending", args: {} }] }, { text: "已规划" },
    ], subsequentResponse: { toolCalls: [{ toolName: "finalize_batch", args: {} }] } });
    let calls = 0;
    const result = await runOrchestrator({
      userId: "u-main-retry", dataDir: TEST_DIR, userRequest: "操作后探索", parentSessionId: "s",
      llmConfig: MOCK_LLM_CONFIG, plannerModelOverride: plannerModel, subAgentModelOverride: createMockModel({ text: "完成" }),
      mainAgentRetryDelayMs: 1,
      executeMainAgent: async () => ++calls === 1 ? { status: "retry_wait", report: "会话忙" } : { status: "completed", report: "完成" },
    });
    assert.equal(calls, 2);
    assert.equal(result.status, "completed");
    assert.equal(result.tasks.b.status, "completed");
  });

  it("完整批次：planning→running→reviewing→completed，串行派发 2 子任务", async () => {
    await setupNode("u1", "node-a");
    await setupNode("u1", "node-b");

    // 父 LLM mock：
    // - Plan turn：调 write_subtask_spec×2（task-1/task-2）+ dispatch_pending
    // - Review turn：调 finalize_batch
    // mock-llm 的 multiRound 每轮是一个 doStream 调用。planner turn 内 streamText
    // 会多轮调 doStream（每步一次）。这里用 multiRound 模拟 Plan turn 的工具序列。
    const plannerModel = createMockModel({
      multiRound: [
        // Plan turn step 0: write_subtask_spec task-1
        { toolCalls: [{ toolName: "write_subtask_spec", args: {
          taskId: "task-1", type: "explore", description: "探索节点 A",
          acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-a" },
        } }] },
        // Plan turn step 1: write_subtask_spec task-2
        { toolCalls: [{ toolName: "write_subtask_spec", args: {
          taskId: "task-2", type: "explore", description: "探索节点 B",
          acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-b" },
        } }] },
        // Plan turn step 2: dispatch_pending
        { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
        // Plan turn step 3: 文本总结（结束 Plan）
        { text: "已规划 2 个子任务并触发派发" },
      ],
      // Review turn：Plan turn multiRound 用完后，Review turn 的 streamText 用 subsequentResponse。
      // subsequentResponse 是单轮 response（不含 multiRound），Review turn 第 1 步调 finalize_batch。
      subsequentResponse: {
        toolCalls: [{ toolName: "finalize_batch", args: { summary: "全部通过" } }],
      },
    });

    // 子 agent mock：直接返回文本报告（explore spec 走 runner）
    const subAgentModel = createMockModel({ text: "找到目标：line 5-10, id=anim-test" });

    const result = await runOrchestrator({
      userId: "u1",
      dataDir: TEST_DIR,
      userRequest: "探索两个节点",
      parentSessionId: "sess-1",
      llmConfig: MOCK_LLM_CONFIG,
      plannerModelOverride: plannerModel,
      subAgentModelOverride: subAgentModel,
      concurrency: 1, // S8b：测试确定性串行
    });

    assert.equal(result.status, "completed", `批次应完成，实际 status=${result.status}`);
    assert.ok(result.tasks["task-1"], "task-1 应存在");
    assert.ok(result.tasks["task-2"], "task-2 应存在");
    assert.equal(result.tasks["task-1"].status, "completed");
    assert.equal(result.tasks["task-2"].status, "completed");
    assert.ok(result.tasks["task-1"].result, "task-1 应有结果");
    assert.ok(result.report.includes("找到目标"), `report 应含子任务报告，实际: ${result.report}`);
  });

  it("checkpoint：批次落盘可读回（TaskBatchService）", async () => {
    await setupNode("u2", "node-c");
    const plannerModel = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "write_subtask_spec", args: {
          taskId: "t1", type: "explore", description: "d", acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-c" },
        } }] },
        { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
        { text: "done" },
      ],
      subsequentResponse: {
        toolCalls: [{ toolName: "finalize_batch", args: {} }],
      },
    });
    const subAgentModel = createMockModel({ text: "子任务报告" });

    const result = await runOrchestrator({
      userId: "u2", dataDir: TEST_DIR, userRequest: "r", parentSessionId: "s",
      llmConfig: MOCK_LLM_CONFIG, plannerModelOverride: plannerModel, subAgentModelOverride: subAgentModel,
      concurrency: 1, // S8b：测试确定性串行
    });

    // 落盘可读回
    const taskService = new TaskBatchService(TEST_DIR);
    const batch = await taskService.readBatch("u2", result.batchId);
    assert.equal(batch.status, "completed");
    assert.equal(batch.tasks["t1"].status, "completed");
    assert.equal(batch.tasks["t1"].result?.report, "子任务报告");
  });

  it("S8b：concurrency=1 时等价串行（2 子任务都完成）", async () => {
    await setupNode("u3", "node-d");
    await setupNode("u3", "node-e");
    const plannerModel = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "write_subtask_spec", args: { taskId: "a", type: "explore", description: "a", acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-d" } } }] },
        { toolCalls: [{ toolName: "write_subtask_spec", args: { taskId: "b", type: "explore", description: "b", acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-e" } } }] },
        { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
        { text: "done" },
      ],
      subsequentResponse: { toolCalls: [{ toolName: "finalize_batch", args: {} }] },
    });
    // 子 agent mock：multiRound 每次返回不同报告
    const subAgentModel = createMockModel({
      multiRound: [{ text: "报告-A" }, { text: "报告-B" }],
    });

    const result = await runOrchestrator({
      userId: "u3", dataDir: TEST_DIR, userRequest: "r", parentSessionId: "s",
      llmConfig: MOCK_LLM_CONFIG, plannerModelOverride: plannerModel, subAgentModelOverride: subAgentModel,
      concurrency: 1, // S8b：显式串行
    });

    assert.equal(result.status, "completed");
    assert.equal(result.tasks["a"].status, "completed");
    assert.equal(result.tasks["b"].status, "completed");
    // 串行下两份报告都保留（无丢更新）
    assert.ok(result.tasks["a"].result?.report, "a 应有报告");
    assert.ok(result.tasks["b"].result?.report, "b 应有报告");
  });

  it("S8b：concurrency=2 时 2 子任务都完成（并发派发不丢）", async () => {
    await setupNode("u4", "node-f");
    await setupNode("u4", "node-g");
    const plannerModel = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "write_subtask_spec", args: { taskId: "c", type: "explore", description: "c", acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-f" } } }] },
        { toolCalls: [{ toolName: "write_subtask_spec", args: { taskId: "d", type: "explore", description: "d", acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-g" } } }] },
        { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
        { text: "done" },
      ],
      subsequentResponse: { toolCalls: [{ toolName: "finalize_batch", args: {} }] },
    });
    // 2 个并发子任务需 2 份响应（mock-llm multiRound 按调用顺序消费，并发下 idx 不撞）
    const subAgentModel = createMockModel({
      multiRound: [{ text: "并发报告" }, { text: "并发报告" }],
    });

    const result = await runOrchestrator({
      userId: "u4", dataDir: TEST_DIR, userRequest: "r", parentSessionId: "s",
      llmConfig: MOCK_LLM_CONFIG, plannerModelOverride: plannerModel, subAgentModelOverride: subAgentModel,
      concurrency: 2,
    });

    assert.equal(result.status, "completed");
    assert.equal(result.tasks["c"].status, "completed");
    assert.equal(result.tasks["d"].status, "completed");
    assert.equal(result.tasks["c"].result?.report, "并发报告");
    assert.equal(result.tasks["d"].result?.report, "并发报告");
  });

  it("S11：onProgress 回调发出完整事件序列（batch_start→subtask_start×2→subtask_end×2→batch_review→batch_done）", async () => {
    await setupNode("u5", "node-h");
    await setupNode("u5", "node-i");
    const plannerModel = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "write_subtask_spec", args: { taskId: "p1", type: "explore", description: "探索 H", acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-h" } } }] },
        { toolCalls: [{ toolName: "write_subtask_spec", args: { taskId: "p2", type: "explore", description: "探索 I", acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-i" } } }] },
        { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
        { text: "done" },
      ],
      subsequentResponse: { toolCalls: [{ toolName: "finalize_batch", args: {} }] },
    });
    const subAgentModel = createMockModel({ text: "子报告" });

    const events: BatchProgressEvent[] = [];
    const result = await runOrchestrator({
      userId: "u5", dataDir: TEST_DIR, userRequest: "探索两节点", parentSessionId: "s",
      llmConfig: MOCK_LLM_CONFIG, plannerModelOverride: plannerModel, subAgentModelOverride: subAgentModel,
      concurrency: 1,
      onProgress: (e) => { events.push(e); },
    });

    assert.equal(result.status, "completed");

    // 事件序列骨架：batch_start → (subtask_start|subtask_end)×2 → batch_review → batch_done
    const types = events.map(e => e.type);
    assert.equal(types[0], "batch_start", `首个事件应为 batch_start，实际: ${types[0]}`);
    assert.equal(types[types.length - 1], "batch_done", `末尾事件应为 batch_done，实际: ${types[types.length - 1]}`);

    const startIdx = types.indexOf("batch_start");
    const reviewIdx = types.indexOf("batch_review");
    const doneIdx = types.lastIndexOf("batch_done");
    assert.ok(reviewIdx > startIdx, "batch_review 应在 batch_start 之后");
    assert.ok(doneIdx > reviewIdx, "batch_done 应在 batch_review 之后");

    // subtask_start/end 各 2 次，且 start 在前 end 在后（concurrency=1 串行）
    const subStarts = events.filter(e => e.type === "subtask_start");
    const subEnds = events.filter(e => e.type === "subtask_end");
    assert.equal(subStarts.length, 2, "应 2 次 subtask_start");
    assert.equal(subEnds.length, 2, "应 2 次 subtask_end");

    // batch_start payload
    const bs = events.find(e => e.type === "batch_start")!;
    assert.equal(bs.type, "batch_start");
    if (bs.type === "batch_start") {
      assert.equal(bs.taskCount, 2, "batch_start taskCount 应为 2（root 2 个子任务）");
      assert.equal(bs.rootRequest, "探索两节点");
      assert.equal(bs.concurrency, 1);
      assert.ok(bs.batchId.length > 0, "batchId 非空");
    }

    // subtask_start payload
    const ss0 = subStarts[0];
    if (ss0.type === "subtask_start") {
      assert.ok(["p1", "p2"].includes(ss0.taskId), `subtask_start taskId 应为 p1/p2，实际: ${ss0.taskId}`);
      assert.equal(ss0.taskType, "explore");
      assert.equal(ss0.parentId, "root");
      assert.ok(ss0.label.length > 0, "label 非空");
    }

    // subtask_end payload
    const se0 = subEnds[0];
    if (se0.type === "subtask_end") {
      assert.ok(["p1", "p2"].includes(se0.taskId));
      assert.equal(se0.status, "completed");
      assert.ok(se0.reportSummary.length > 0, "reportSummary 非空");
    }

    // batch_review payload
    const br = events.find(e => e.type === "batch_review")!;
    if (br.type === "batch_review") {
      assert.equal(br.phase, "reviewing");
      assert.equal(br.batchId, bs.type === "batch_start" ? bs.batchId : "", "batchId 一致");
    }

    // batch_done payload
    const bd = events.find(e => e.type === "batch_done")!;
    if (bd.type === "batch_done") {
      assert.equal(bd.status, "completed");
      assert.ok(bd.summary.length > 0, "batch_done summary 非空");
      assert.equal(bd.batchId, bs.type === "batch_start" ? bs.batchId : "", "batchId 一致");
    }
  });

  // ===========================================================================
  // A2：page-gen 缺 parentId/nodeId 时 dispatchSubAgent 直接 failed，不派发子 agent
  // 根因：planner 在 write_subtask_spec 里没填 inputs.parentId/nodeId（批次实证全 undefined），
  // orchestrator.ts 用 ?? "" 兜底成空串，子 agent create_node 的 parent_id/node_id 全靠 LLM 编，
  // 导致节点挂错位置（散落 root/平级）。修复：批次模式 fail-fast，不交给 LLM 自由发挥。
  // ===========================================================================

  it("A2: page-gen 缺 parentId 时 write_subtask_spec 工具层拒绝，不派发子 agent", async () => {
    // planner 写一个 page-gen 子任务，故意缺 inputs.parentId
    // 修复后：write_subtask_spec 工具层 fail-fast 拒绝（Bug 1 修复），pg-1 不进 batch，
    // orchestrator 层的 fail-fast 兜底（orchestrator.ts:99-113）仍保留作为第二道防线。
    const plannerModel = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "write_subtask_spec", args: {
          taskId: "pg-1", type: "page-gen", description: "生成水星页",
          acceptanceCriteria: [], parentId: "root",
          inputs: { nodeId: "mercury" }, // 缺 parentId
        } }] },
        { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
        { text: "已规划" },
      ],
      subsequentResponse: {
        toolCalls: [{ toolName: "finalize_batch", args: { summary: "完成" } }],
      },
    });

    // 子 agent mock：若被调用说明 fail-fast 没生效。用 onCallOptions 计数 doStream 调用。
    let subAgentCallCount = 0;
    const subAgentModel = createMockModel({
      text: "子 agent 不该被调用",
      onCallOptions: () => { subAgentCallCount++; },
    });

    const result = await runOrchestrator({
      userId: "u-a2-1", dataDir: TEST_DIR, userRequest: "生成水星页", parentSessionId: "s",
      llmConfig: MOCK_LLM_CONFIG, plannerModelOverride: plannerModel, subAgentModelOverride: subAgentModel,
      concurrency: 1,
    });

    assert.equal(subAgentCallCount, 0, "page-gen 缺 parentId 时子 agent 不应被调用（fail-fast）");
    // 修复后：工具层拒绝 → pg-1 不进 batch（工具返回 error，planner mock 不重试）
    const task = result.tasks["pg-1"];
    assert.equal(task, undefined, "pg-1 不应进 batch（write_subtask_spec 工具层已拒绝缺 parentId 的 page-gen）");
  });

  it("A2: page-gen 缺 nodeId 时直接标 failed", async () => {
    await setupNode("u-a2-2", "solar-system"); // 父节点已存在（V1-R3 存在性校验后必填前置）
    const plannerModel = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "write_subtask_spec", args: {
          taskId: "pg-2", type: "page-gen", description: "生成金星页",
          acceptanceCriteria: [], parentId: "root",
          inputs: { parentId: "solar-system" }, // 缺 nodeId
        } }] },
        { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
        { text: "已规划" },
      ],
      subsequentResponse: {
        toolCalls: [{ toolName: "finalize_batch", args: { summary: "完成" } }],
      },
    });
    let subAgentCallCount = 0;
    const subAgentModel = createMockModel({
      text: "不该被调用",
      onCallOptions: () => { subAgentCallCount++; },
    });

    const result = await runOrchestrator({
      userId: "u-a2-2", dataDir: TEST_DIR, userRequest: "生成金星页", parentSessionId: "s",
      llmConfig: MOCK_LLM_CONFIG, plannerModelOverride: plannerModel, subAgentModelOverride: subAgentModel,
      concurrency: 1,
    });

    assert.equal(subAgentCallCount, 0, "缺 nodeId 时子 agent 不应被调用");
    assert.equal(result.tasks["pg-2"].status, "failed");
    assert.ok(result.tasks["pg-2"].result?.report.includes("nodeId"));
  });

  it("A2: page-gen nodeId 格式非法（大写）时 write_subtask_spec 工具层拒绝，不派发", async () => {
    await setupNode("u-a2-3", "solar-system"); // 父节点已存在（V1-R3 存在性校验后必填前置）
    const plannerModel = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "write_subtask_spec", args: {
          taskId: "pg-3", type: "page-gen", description: "生成地球页",
          acceptanceCriteria: [], parentId: "root",
          inputs: { parentId: "solar-system", nodeId: "Earth" }, // 大写非法，不符 ^[a-z]+(-[a-z]+)*$
        } }] },
        { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
        { text: "已规划" },
      ],
      subsequentResponse: {
        toolCalls: [{ toolName: "finalize_batch", args: { summary: "完成" } }],
      },
    });
    let subAgentCallCount = 0;
    const subAgentModel = createMockModel({
      text: "不该被调用",
      onCallOptions: () => { subAgentCallCount++; },
    });

    const result = await runOrchestrator({
      userId: "u-a2-3", dataDir: TEST_DIR, userRequest: "生成地球页", parentSessionId: "s",
      llmConfig: MOCK_LLM_CONFIG, plannerModelOverride: plannerModel, subAgentModelOverride: subAgentModel,
      concurrency: 1,
    });

    assert.equal(subAgentCallCount, 0, "nodeId 非法时子 agent 不应被调用");
    // 修复后（batch-91470 同源）：格式非法在写入时就被拒，spec 不进 batch；
    // 修复前是「写时静默通过 → 派发时才标 failed」，精确复现线上 8 个任务秒败。
    assert.equal(result.tasks["pg-3"], undefined, "nodeId 非法的 spec 不应进 batch（write_subtask_spec 已拒绝）");
  });

  // batch-91470 生产事故回归（2026-11-04 线上 batch-91470_uqaydg）：
  // 用户要求把 intro10 拆成「按 1→8 顺序」的 8 个章节页，planner 把章节序号写进
  // nodeId 的连字符段（liq-atm-01-why-pressure … liq-atm-08-summary）。NODE_ID_RE
  // 要求每段以字母开头，"-01-" 非法。旧链路写时不校验 → 8 个 spec 静默入批，
  // 派发守卫逐个秒标 failed（attempt=0，用户看到 8 个失败任务），planner 要等整批
  // 进 Review 读到报告才重写，端到端白等约 9 分钟（15:08:41 → 15:22:52）。
  it("batch-91470 回归：8 个章节页用 -01- 数字段 nodeId → 写入即拒，0 子任务派发", async () => {
    await setupNode("u-liq-atm", "liq-atm"); // 父节点已存在（派发守卫的存在性校验前置）
    const sections: Array<[string, string]> = [
      ["page-liq-atm-01", "liq-atm-01-why-pressure"],
      ["page-liq-atm-02", "liq-atm-02-two-sources"],
      ["page-liq-atm-03", "liq-atm-03-gravity-pressure"],
      ["page-liq-atm-04", "liq-atm-04-confined-pressure"],
      ["page-liq-atm-05", "liq-atm-05-atmosphere"],
      ["page-liq-atm-06", "liq-atm-06-applications"],
      ["page-liq-atm-07", "liq-atm-07-comparison"],
      ["page-liq-atm-08", "liq-atm-08-summary"],
    ];
    const plannerModel = createMockModel({
      multiRound: [
        // 生产 trace 里这 8 个 write_subtask_spec 在同一 step 批量发出（15:08:32.342~.357）
        { toolCalls: sections.map(([taskId, nodeId], i) => ({
          toolName: "write_subtask_spec",
          args: {
            taskId, type: "page-gen", description: `第 ${i + 1} 节`,
            acceptanceCriteria: [], parentId: "root",
            inputs: { parentId: "liq-atm", nodeId, htmlFilename: `${nodeId}.html` },
          },
        })) },
        { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
        { text: "已规划" },
      ],
      subsequentResponse: { text: "无法规划：nodeId 全部非法。" },
    });
    let subAgentCallCount = 0;
    const subAgentModel = createMockModel({
      text: "不该被调用",
      onCallOptions: () => { subAgentCallCount++; },
    });

    const result = await runOrchestrator({
      userId: "u-liq-atm", dataDir: TEST_DIR, userRequest: "拆分 intro10", parentSessionId: "s",
      llmConfig: MOCK_LLM_CONFIG, plannerModelOverride: plannerModel,
      subAgentModelOverride: subAgentModel,
      concurrency: 1,
    });

    assert.equal(subAgentCallCount, 0, "nodeId 非法时一个子 agent 都不该被调用（旧链路会烧 8 次派发）");
    const written = Object.keys(result.tasks).filter((id) => id !== "root");
    assert.deepEqual(written, [], `8 个非法 nodeId 的 spec 都不应写入批次，实际写入: ${written.join(", ")}`);
  });

  it("A2: page-gen parentId 非法格式（含路径遍历）时直接标 failed", async () => {
    const plannerModel = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "write_subtask_spec", args: {
          taskId: "pg-5", type: "page-gen", description: "生成木星页",
          acceptanceCriteria: [], parentId: "root",
          inputs: { parentId: "../../etc", nodeId: "jupiter" }, // parentId 含路径遍历，非法
        } }] },
        { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
        { text: "已规划" },
      ],
      subsequentResponse: {
        toolCalls: [{ toolName: "finalize_batch", args: { summary: "完成" } }],
      },
    });
    let subAgentCallCount = 0;
    const subAgentModel = createMockModel({
      text: "不该被调用",
      onCallOptions: () => { subAgentCallCount++; },
    });

    const result = await runOrchestrator({
      userId: "u-a2-5", dataDir: TEST_DIR, userRequest: "生成木星页", parentSessionId: "s",
      llmConfig: MOCK_LLM_CONFIG, plannerModelOverride: plannerModel, subAgentModelOverride: subAgentModel,
      concurrency: 1,
    });

    assert.equal(subAgentCallCount, 0, "parentId 非法时子 agent 不应被调用");
    assert.equal(result.tasks["pg-5"].status, "failed");
    assert.ok(result.tasks["pg-5"].result?.report.includes("parentId"), `report 应含 parentId 字样: ${result.tasks["pg-5"].result?.report}`);
  });

  it("A2: page-gen parentId/nodeId 齐全且合法时正常派发子 agent", async () => {
    await setupNode("u-a2-4", "solar-system"); // 父节点已存在
    const plannerModel = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "write_subtask_spec", args: {
          taskId: "pg-4", type: "page-gen", description: "生成火星页",
          acceptanceCriteria: [], parentId: "root",
          inputs: { parentId: "solar-system", nodeId: "mars" },
        } }] },
        { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
        { text: "已规划" },
      ],
      subsequentResponse: {
        toolCalls: [{ toolName: "finalize_batch", args: { summary: "完成" } }],
      },
    });
    let subAgentCallCount = 0;
    const subAgentModel = createMockModel({
      text: "页面已生成",
      onCallOptions: () => { subAgentCallCount++; },
    });

    const result = await runOrchestrator({
      userId: "u-a2-4", dataDir: TEST_DIR, userRequest: "生成火星页", parentSessionId: "s",
      llmConfig: MOCK_LLM_CONFIG, plannerModelOverride: plannerModel, subAgentModelOverride: subAgentModel,
      concurrency: 1,
    });

    assert.ok(subAgentCallCount > 0, "字段齐全时子 agent 应被调用");
    assert.equal(result.tasks["pg-4"].status, "completed", `字段齐全应 completed，实际: ${result.tasks["pg-4"].status}`);
  });

  it("V1R3: page-gen parentId 编造（合法格式但不存在）时写时放行、派发时标 failed（不派发、不建占位）", async () => {
    // 写时不拦（保 planner 书写顺序自由）；派发时全量视角拦。u-a2-6 无任何 seed 节点。
    const plannerModel = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "write_subtask_spec", args: {
          taskId: "pg-6", type: "page-gen", description: "生成虚构父下的页",
          acceptanceCriteria: [], parentId: "root",
          inputs: { parentId: "science-x", nodeId: "mars" },
        } }] },
        { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
        { text: "已规划" },
      ],
      subsequentResponse: {
        toolCalls: [{ toolName: "finalize_batch", args: { summary: "完成" } }],
      },
    });
    let subAgentCallCount = 0;
    const subAgentModel = createMockModel({
      text: "不该被调用",
      onCallOptions: () => { subAgentCallCount++; },
    });

    const result = await runOrchestrator({
      userId: "u-a2-6", dataDir: TEST_DIR, userRequest: "生成页", parentSessionId: "s",
      llmConfig: MOCK_LLM_CONFIG, plannerModelOverride: plannerModel, subAgentModelOverride: subAgentModel,
      concurrency: 1,
    });

    assert.equal(subAgentCallCount, 0, "编造父节点时子 agent 不应被调用（不建占位）");
    assert.equal(result.tasks["pg-6"].status, "failed");
    assert.ok(result.tasks["pg-6"].result?.report.includes("science-x"), `report 应指名缺失父节点: ${result.tasks["pg-6"].result?.report}`);
  });

  // ===========================================================================
  // FB：Phase 4 终态收敛（R3-V1-R4 终态悬空）
  // review 耗尽未 finalize 时，run 结束不得把 reviewing/running 扔盘上。
  // ===========================================================================

  it("FB: review 未 finalize 且有成功任务 → completed-with-failures（root 同步终态）", async () => {
    await setupNode("u-fb-1", "node-a");
    const plannerModel = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "write_subtask_spec", args: {
          taskId: "fb-ok", type: "explore", description: "正常探索",
          acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-a" },
        } }] },
        { toolCalls: [{ toolName: "write_subtask_spec", args: {
          taskId: "fb-bad", type: "page-gen", description: "缺 nodeId 的页",
          acceptanceCriteria: [], parentId: "root", inputs: { parentId: "root" },
        } }] },
        { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
        { text: "已规划" },
      ],
      subsequentResponse: { text: "审核意见：部分失败，转人工处理。" },
    });
    const result = await runOrchestrator({
      userId: "u-fb-1", dataDir: TEST_DIR, userRequest: "FB 收敛", parentSessionId: "s",
      llmConfig: MOCK_LLM_CONFIG, plannerModelOverride: plannerModel,
      subAgentModelOverride: createMockModel({ text: "探索报告" }),
      concurrency: 1,
    });

    assert.equal(result.status, "completed", "有成功任务时应自动收尾为 completed");
    assert.equal(result.tasks["fb-ok"].status, "completed");
    assert.equal(result.tasks["fb-bad"].status, "failed", "失败任务保持 failed（不复活不掩盖）");
    const batch1 = await new TaskBatchService(TEST_DIR).readBatch("u-fb-1", result.batchId);
    assert.equal(batch1.tasks[batch1.rootTaskId].status, "completed", "root 应同步终态");
    assert.ok(result.report.includes("自动收尾"), `report 应有收尾说明: ${result.report.slice(0, 120)}`);
    const trace = await readTraceLog(TEST_DIR, "u-fb-1", result.traceId);
    assert.ok(trace.some((e) => e.event === "auto_settle"), "trace 应有 auto_settle（区别 finalize）");
  });

  it("FB: review 未 finalize 且全灭 → failed（root 同步 failed）", async () => {
    const plannerModel = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "write_subtask_spec", args: {
          taskId: "fb-dead", type: "page-gen", description: "缺 nodeId 的页",
          acceptanceCriteria: [], parentId: "root", inputs: { parentId: "root" },
        } }] },
        { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
        { text: "已规划" },
      ],
      subsequentResponse: { text: "审核意见：全灭，转人工处理。" },
    });
    const result = await runOrchestrator({
      userId: "u-fb-2", dataDir: TEST_DIR, userRequest: "FB 全灭", parentSessionId: "s",
      llmConfig: MOCK_LLM_CONFIG, plannerModelOverride: plannerModel,
      subAgentModelOverride: createMockModel({ text: "不该被调用" }),
      concurrency: 1,
    });

    assert.equal(result.status, "failed", "全灭时应自动收尾为 failed");
    assert.equal(result.tasks["fb-dead"].status, "failed");
    const batch = await new TaskBatchService(TEST_DIR).readBatch("u-fb-2", result.batchId);
    assert.equal(batch.tasks[batch.rootTaskId].status, "failed", "root 应同步 failed");
  });

  // ===========================================================================
  // A3：dispatchPendingTasks 按 dependsOn 拓扑排序派发
  // 根因：dispatchPendingTasks 的 find(t => t.status==="pending") 无序取 pending，
  // 不尊重 spec.dependsOn。若 task-b dependsOn task-a，并发/插入顺序使 task-b 先被 pick 时，
  // task-a 还没完成，task-b 的 create_node(parent_id=task-a 的 nodeId) 会因父节点不存在而失败。
  // 修复：find 谓词过滤依赖未完成的 pending；取不到 ready pending 但有 inflight 时等它们完成再循环。
  // ===========================================================================

  it("A3: dependsOn 未就绪的 pending 被跳过，先派发无依赖的任务", async () => {
    await setupNode("u-a3-1", "node-a");
    await setupNode("u-a3-1", "node-b");
    // planner 先写 task-b（带 dependsOn task-a）再写 task-a —— 让 Object.values 顺序 task-b 在前。
    // 修复前 bug：find(t => t.status==="pending") 无序 pick，先撞 task-b 直接派发（依赖未就绪）。
    // 修复后：find 谓词过滤依赖未完成的 pending，跳过 task-b，先取 task-a。
    const plannerModel = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "write_subtask_spec", args: {
          taskId: "task-b", type: "explore", description: "B 依赖 A",
          acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-b" },
          dependsOn: ["task-a"],
        } }] },
        { toolCalls: [{ toolName: "write_subtask_spec", args: {
          taskId: "task-a", type: "explore", description: "A 无依赖",
          acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-a" },
        } }] },
        { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
        { text: "已规划" },
      ],
      subsequentResponse: {
        toolCalls: [{ toolName: "finalize_batch", args: { summary: "完成" } }],
      },
    });
    const subAgentModel = createMockModel({
      multiRound: [{ text: "A 报告" }, { text: "B 报告" }],
    });

    const result = await runOrchestrator({
      userId: "u-a3-1", dataDir: TEST_DIR, userRequest: "r", parentSessionId: "s",
      llmConfig: MOCK_LLM_CONFIG, plannerModelOverride: plannerModel, subAgentModelOverride: subAgentModel,
      concurrency: 1,
    });

    assert.equal(result.status, "completed");
    assert.equal(result.tasks["task-a"].status, "completed");
    assert.equal(result.tasks["task-b"].status, "completed");

    // 核心断言（时序证据）：task-a 必须先于 task-b 派发完成——
    // task-a.completedAt <= task-b.startedAt（依赖就绪后才派 task-b）。
    // 修复前 bug：task-b 先被 pick（Object.values 顺序），task-b.startedAt < task-a.completedAt。
    const taskService = new TaskBatchService(TEST_DIR);
    const batch = await taskService.readBatch("u-a3-1", result.batchId);
    const a = batch.tasks["task-a"];
    const b = batch.tasks["task-b"];
    assert.ok(a.completedAt, "task-a 应有 completedAt");
    assert.ok(b.startedAt, "task-b 应有 startedAt");
    assert.ok(a.completedAt! <= b.startedAt!,
      `task-a 应先完成再派 task-b（拓扑序），实际 task-a.completedAt=${a.completedAt} > task-b.startedAt=${b.startedAt}`);
  });

  it("A3: 无 dependsOn 的多任务仍按原并发逻辑派发（不回归）", async () => {
    await setupNode("u-a3-2", "node-c");
    await setupNode("u-a3-2", "node-d");
    const plannerModel = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "write_subtask_spec", args: { taskId: "c", type: "explore", description: "c", acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-c" } } }] },
        { toolCalls: [{ toolName: "write_subtask_spec", args: { taskId: "d", type: "explore", description: "d", acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-d" } } }] },
        { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
        { text: "done" },
      ],
      subsequentResponse: { toolCalls: [{ toolName: "finalize_batch", args: {} }] },
    });
    const subAgentModel = createMockModel({
      multiRound: [{ text: "报告-c" }, { text: "报告-d" }],
    });

    const result = await runOrchestrator({
      userId: "u-a3-2", dataDir: TEST_DIR, userRequest: "r", parentSessionId: "s",
      llmConfig: MOCK_LLM_CONFIG, plannerModelOverride: plannerModel, subAgentModelOverride: subAgentModel,
      concurrency: 1,
    });

    assert.equal(result.status, "completed");
    assert.equal(result.tasks["c"].status, "completed");
    assert.equal(result.tasks["d"].status, "completed");
  });

  it("A3-selfloop: planner 写自依赖 dependsOn，写入即剥离且任务照常派发", async () => {
    // write_subtask_spec 收到 dependsOn 含 task 自身时（LLM 误写），不得原样落盘
    // （否则 dispatch 拓扑谓词永远判未就绪，批次 planning 假死，见 batch-36536）。
    // 修复后：自边写入即剥离 + logWarn，任务按无依赖照常派发。
    await setupNode("u-a3-self", "node-s");
    const plannerModel = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "write_subtask_spec", args: {
          taskId: "task-s", type: "explore", description: "自依赖任务",
          acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-s" },
          dependsOn: ["task-s"],
        } }] },
        { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
        { text: "done" },
      ],
      subsequentResponse: { toolCalls: [{ toolName: "finalize_batch", args: {} }] },
    });
    const subAgentModel = createMockModel({
      multiRound: [{ text: "报告-s" }],
    });

    const result = await runOrchestrator({
      userId: "u-a3-self", dataDir: TEST_DIR, userRequest: "r", parentSessionId: "s",
      llmConfig: MOCK_LLM_CONFIG, plannerModelOverride: plannerModel, subAgentModelOverride: subAgentModel,
      concurrency: 1,
    });

    assert.equal(result.status, "completed");
    assert.equal(result.tasks["task-s"].status, "completed");
    const stored = result.tasks["task-s"].spec.dependsOn ?? [];
    assert.ok(!stored.includes("task-s"), `落盘 spec 不得含自依赖边，实际: ${JSON.stringify(stored)}`);
  });

  // ===========================================================================
  // 集成测试 8：A+B 协同端到端
  // page-main（无依赖，styleSpec）+ page-sub（dependsOn page-main，styleReferenceNodeId=main 的 nodeId）。
  // 验证：main 先完成、sub 后完成（依赖排序 A3）；sub 的 spec 含 styleSpec+styleReferenceNodeId（B2+B3 透传）。
  // ===========================================================================

  it("集成8: main+sub（dependsOn+styleSpec+styleReferenceNodeId）协同端到端", async () => {
    await setupNode("u-int8", "solar-system"); // main 挂到 science 下，这里先造 science
    // 造 science 节点（main 的 parentId）
    const scienceDir = path.join(TEST_DIR, "u-int8", "nodes", "science");
    await fse.ensureDir(scienceDir);
    await fse.writeJson(path.join(scienceDir, "node.json"), {
      id: "science", label: "科学", parent: "root", children: [],
      status: "unvisited", node_type: "knowledge", html_files: [],
    });

    const styleSpec = "深色宇宙背景 #1a1a2e，行星卡片半透明玻璃态，顶部参数卡片";
    const plannerModel = createMockModel({
      multiRound: [
        // page-main：无依赖，parentId=science，nodeId=solar-system-planets，styleSpec
        { toolCalls: [{ toolName: "write_subtask_spec", args: {
          taskId: "page-main", type: "page-gen", description: "生成太阳系主地图页",
          acceptanceCriteria: ["5 行星节点可点击"], parentId: "root",
          inputs: { parentId: "science", nodeId: "solar-system-planets", htmlFilename: "solar-system-planets.html",
            constraints: { styleSpec } },
        } }] },
        // page-sub：dependsOn page-main，parentId=solar-system-planets，styleReferenceNodeId=solar-system-planets
        { toolCalls: [{ toolName: "write_subtask_spec", args: {
          taskId: "page-sub", type: "page-gen", description: "生成水星页",
          acceptanceCriteria: ["含参数卡片"], parentId: "root",
          inputs: { parentId: "solar-system-planets", nodeId: "mercury", htmlFilename: "mercury.html",
            constraints: { styleSpec, styleReferenceNodeId: "solar-system-planets" } },
          dependsOn: ["page-main"],
        } }] },
        { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
        { text: "已规划" },
      ],
      subsequentResponse: {
        toolCalls: [{ toolName: "finalize_batch", args: { summary: "完成" } }],
      },
    });

    // 子 agent mock：page-gen 子 agent 会调 create_node 等。mock 直接返回文本（不走真实工具流程）。
    // A2 校验通过（字段齐全），子 agent 会被调用，返回成功。
    const subAgentModel = createMockModel({
      multiRound: [{ text: "main 页面已生成" }, { text: "sub 页面已生成" }],
    });

    const result = await runOrchestrator({
      userId: "u-int8", dataDir: TEST_DIR, userRequest: "生成太阳系行星地图", parentSessionId: "s",
      llmConfig: MOCK_LLM_CONFIG, plannerModelOverride: plannerModel, subAgentModelOverride: subAgentModel,
      concurrency: 1,
    });

    assert.equal(result.status, "completed");
    assert.equal(result.tasks["page-main"].status, "completed", "main 应完成");
    assert.equal(result.tasks["page-sub"].status, "completed", "sub 应完成");

    // A3 依赖排序：main 先完成再派 sub
    const taskService = new TaskBatchService(TEST_DIR);
    const batch = await taskService.readBatch("u-int8", result.batchId);
    const main = batch.tasks["page-main"];
    const sub = batch.tasks["page-sub"];
    assert.ok(main.completedAt, "main 应有 completedAt");
    assert.ok(sub.startedAt, "sub 应有 startedAt");
    assert.ok(main.completedAt <= sub.startedAt,
      `main 应先完成再派 sub，实际 main.completedAt=${main.completedAt} > sub.startedAt=${sub.startedAt}`);

    // B2+B3 透传：sub 的 spec.constraints 含 styleSpec + styleReferenceNodeId
    const subConstraints = (sub.spec.inputs.constraints ?? {}) as Record<string, string>;
    assert.equal(subConstraints.styleSpec, styleSpec, "sub spec 应透传 styleSpec");
    assert.equal(subConstraints.styleReferenceNodeId, "solar-system-planets", "sub spec 应透传 styleReferenceNodeId");
  });

  // ===========================================================================
  // BUG 修复：planner turn LLM 失败时批次必须标 failed（不能卡死在 planning/running）
  //
  // 根因（实证 batch-32510）：planner turn 调 streamText 遇 authorization failed（本地代理
  // 127.0.0.1:11434 授权挂了），runPlannerTurn catch 块吞异常返回 { dispatchTriggered: false }，
  // orchestrator 走正常流程 Phase 4，发 batch_done status=planning，但 batch.status 停在
  // "planning"、root.status 停在 "running"、updatedAt 停在初始值。前端钉顶面板显示"执行中"不动，
  // 后端 trace 里 orchestrator_end status=planning（而非 failed）——批次假死。
  //
  // 修复：(1) runPlannerTurn catch 块 re-throw；(2) orchestrator 若 planResult.dispatchTriggered
  // 为 false 且非 resume，抛错让 catch 块标 failed。修复后：batch.status=failed、root.status=failed
  // （由 catch 块写）、onProgress 发 batch_done status=failed。
  // ===========================================================================

  it("BUG: planner turn LLM authorization failed 时批次标 failed + 发 batch_done status=failed", async () => {
    // planner model 第一轮 doStream 就抛 auth error（模拟本地代理授权失败）
    const plannerModel = createMockModel({
      error: { type: "auth_error", message: "authorization failed" },
    });
    // 子 agent mock（不应被调用——planner turn 就失败了，没进 dispatch）
    let subAgentCallCount = 0;
    const subAgentModel = createMockModel({
      text: "不该被调用",
      onCallOptions: () => { subAgentCallCount++; },
    });

    const events: BatchProgressEvent[] = [];
    const result = await runOrchestrator({
      userId: "u-bug-auth", dataDir: TEST_DIR, userRequest: "生成太阳系行星地图", parentSessionId: "s",
      llmConfig: MOCK_LLM_CONFIG, plannerModelOverride: plannerModel, subAgentModelOverride: subAgentModel,
      concurrency: 1,
      onProgress: (e) => { events.push(e); },
    });

    // 核心断言：批次标 failed（不能停在 planning）
    assert.equal(result.status, "failed", `批次应标 failed，实际 status=${result.status}`);

    // 子 agent 不应被调用（planner turn 失败，没进 dispatch）
    assert.equal(subAgentCallCount, 0, "planner turn 失败时子 agent 不应被调用");

    // batch_done 事件 status 应为 failed
    const doneEvent = events.find(e => e.type === "batch_done");
    assert.ok(doneEvent, "应发出 batch_done 事件");
    if (doneEvent && doneEvent.type === "batch_done") {
      assert.equal(doneEvent.status, "failed", `batch_done status 应为 failed，实际: ${doneEvent.status}`);
      assert.ok(
        (doneEvent.summary ?? "").includes("authorization failed"),
        `batch_done summary 应含 authorization failed，实际: ${doneEvent.summary}`,
      );
    }

    // 落盘的 TaskBatch 也应标 failed（不能停在 planning/running）
    const taskService = new TaskBatchService(TEST_DIR);
    const batch = await taskService.readBatch("u-bug-auth", result.batchId);
    assert.equal(batch.status, "failed", `落盘 batch.status 应为 failed，实际: ${batch.status}`);
    const root = batch.tasks[batch.rootTaskId];
    assert.ok(root, "root 任务应存在");
    assert.equal(
      root.status, "failed",
      `root.status 应为 failed（catch 块写），实际: ${root.status}`,
    );
  });

  it("BUG: planner turn 成功但没 dispatch_pending（空规划）时批次标 failed", async () => {
    // planner model 正常返回文本，但不调 write_subtask_spec 也不调 dispatch_pending
    // （模拟 planner 跑完了但没派发任何子任务——planning 失败的另一种形态）
    const plannerModel = createMockModel({
      multiRound: [
        { text: "我无法规划这个任务" }, // planner 跑完但没调任何工具
      ],
      subsequentResponse: {
        toolCalls: [{ toolName: "finalize_batch", args: {} }],
      },
    });
    let subAgentCallCount = 0;
    const subAgentModel = createMockModel({
      text: "不该被调用",
      onCallOptions: () => { subAgentCallCount++; },
    });

    const events: BatchProgressEvent[] = [];
    const result = await runOrchestrator({
      userId: "u-bug-nodispatch", dataDir: TEST_DIR, userRequest: "生成地图", parentSessionId: "s",
      llmConfig: MOCK_LLM_CONFIG, plannerModelOverride: plannerModel, subAgentModelOverride: subAgentModel,
      concurrency: 1,
      onProgress: (e) => { events.push(e); },
    });

    // planner 没派发 = planning 失败，批次应标 failed
    assert.equal(result.status, "failed", `planner 没派发时批次应标 failed，实际 status=${result.status}`);
    assert.equal(subAgentCallCount, 0, "planner 没派发时子 agent 不应被调用");

    const doneEvent = events.find(e => e.type === "batch_done");
    assert.ok(doneEvent, "应发出 batch_done 事件");
    if (doneEvent && doneEvent.type === "batch_done") {
      assert.equal(doneEvent.status, "failed", `batch_done status 应为 failed，实际: ${doneEvent.status}`);
    }

    // 落盘也应标 failed
    const taskService = new TaskBatchService(TEST_DIR);
    const batch = await taskService.readBatch("u-bug-nodispatch", result.batchId);
    assert.equal(batch.status, "failed", `落盘 batch.status 应为 failed，实际: ${batch.status}`);
  });
});

// ===========================================================================
// S12b：BatchControl 控制能力
// ===========================================================================

describe("BatchControl 状态机 (S12b)", () => {
  beforeEach(() => { __clearBatchControlRegistryForTests(); });
  afterEach(() => { __clearBatchControlRegistryForTests(); });

  it("createBatchControl 初始未暂停，getBatchControl 能拿回同一实例", () => {
    const ctrl = createBatchControl("batch-ctrl-1");
    assert.equal(ctrl.isPaused(), false, "新建批次初始不应暂停");
    const got = getBatchControl("batch-ctrl-1");
    assert.ok(got, "getBatchControl 应返回控制句柄");
    assert.equal(got!.isPaused(), false);
  });

  it("setPaused(true) 后 isPaused 返回 true；setPaused(false) 恢复", () => {
    const ctrl = createBatchControl("batch-ctrl-2");
    ctrl.setPaused(true);
    assert.equal(ctrl.isPaused(), true);
    ctrl.setPaused(false);
    assert.equal(ctrl.isPaused(), false);
  });

  it("getBatchControl 与 createBatchControl 操作同一状态（外部端点 setPaused 生效到 dispatch 循环读的句柄）", () => {
    const ctrl = createBatchControl("batch-ctrl-3");
    const external = getBatchControl("batch-ctrl-3")!;
    external.setPaused(true);
    // dispatch 循环读的是 ctrl.isPaused（同一 state 对象）
    assert.equal(ctrl.isPaused(), true, "外部 setPaused 应反映到 dispatch 侧 isPaused");
  });

  it("stepOnce：暂停态下放行一轮 isPaused 后回到暂停", () => {
    const ctrl = createBatchControl("batch-ctrl-4");
    ctrl.setPaused(true);
    assert.equal(ctrl.isPaused(), true, "暂停态");
    ctrl.stepOnce();
    // 第一次 isPaused 消费 stepRequested → 返回 false（放行一轮）
    assert.equal(ctrl.isPaused(), false, "stepOnce 后第一轮应放行");
    // 第二次 stepRequested 已消费 → 回到 paused
    assert.equal(ctrl.isPaused(), true, "放行一轮后应回到暂停");
  });

  it("stepOnce 在非暂停态是 no-op（本来就在派）", () => {
    const ctrl = createBatchControl("batch-ctrl-5");
    // 非暂停态
    ctrl.stepOnce();
    assert.equal(ctrl.isPaused(), false, "非暂停态 stepOnce 不改变 isPaused");
  });

  it("setPaused(false) 清掉残留的 stepRequested（避免解除暂停时误放行）", () => {
    const ctrl = createBatchControl("batch-ctrl-6");
    ctrl.setPaused(true);
    ctrl.stepOnce(); // 设 stepRequested
    ctrl.setPaused(false); // 解除暂停应清 stepRequested
    // isPaused 不会因残留 stepRequested 返回 false（paused 已是 false，但关键是 stepRequested
    // 不应残留导致下次 setPaused(true)+isPaused 时多放行一轮）
    ctrl.setPaused(true);
    assert.equal(ctrl.isPaused(), true, "重新暂停后应立即 true，不应误消费残留 stepRequested");
  });

  it("deleteBatchControl 后 getBatchControl 返回 null（防泄漏 + 批次结束不可控）", () => {
    createBatchControl("batch-ctrl-7");
    assert.ok(getBatchControl("batch-ctrl-7"));
    deleteBatchControl("batch-ctrl-7");
    assert.equal(getBatchControl("batch-ctrl-7"), null, "删除后应拿不到");
  });

  it("getBatchControl 对未注册批次返回 null", () => {
    assert.equal(getBatchControl("never-existed"), null);
  });

  it("重复 createBatchControl 覆盖旧状态（runOrchestrator 复用 batchId 时不脏读）", () => {
    const ctrl1 = createBatchControl("batch-ctrl-8");
    ctrl1.setPaused(true);
    // 重新创建（模拟新一轮 runOrchestrator，旧 control 已 delete 后重建）
    const ctrl2 = createBatchControl("batch-ctrl-8");
    assert.equal(ctrl2.isPaused(), false, "新 control 初始不应继承旧的 paused 状态");
  });
});

describe("Orchestrator 暂停/单步集成 (S12b)", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    __clearBatchControlRegistryForTests();
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    __clearBatchControlRegistryForTests();
  });

  it("运行中 setPaused(true)：第一个子任务完成后第二个不再派发（保持 pending）", async () => {
    await setupNode("u6", "node-pause1");
    await setupNode("u6", "node-pause2");

    const plannerModel = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "write_subtask_spec", args: { taskId: "t-pause-1", type: "explore", description: "探索 1", acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-pause1" } } }] },
        { toolCalls: [{ toolName: "write_subtask_spec", args: { taskId: "t-pause-2", type: "explore", description: "探索 2", acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-pause2" } } }] },
        { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
        { text: "done" },
      ],
      subsequentResponse: { toolCalls: [{ toolName: "finalize_batch", args: {} }] },
    });
    const subAgentModel = createMockModel({ text: "报告" });

    let pausedBatchId = "";
    const events: BatchProgressEvent[] = [];
    const result = await runOrchestrator({
      userId: "u6", dataDir: TEST_DIR, userRequest: "暂停测试", parentSessionId: "s",
      llmConfig: MOCK_LLM_CONFIG, plannerModelOverride: plannerModel, subAgentModelOverride: subAgentModel,
      concurrency: 1,
      onProgress: (e) => {
        events.push(e);
        // batch_start 先触发，拿到 batchId 存下
        if (e.type === "batch_start") pausedBatchId = e.batchId;
        // 拦截第一个 subtask_start：此时 batchId 已知，立即暂停挡住第二个 pending
        if (e.type === "subtask_start" && e.taskId === "t-pause-1") {
          const ctrl = getBatchControl(pausedBatchId);
          assert.ok(ctrl, "运行中批次应有 control 句柄");
          ctrl!.setPaused(true);
        }
      },
    });

    // 第一个子任务完成（inflight 已跑完），第二个未被派发
    assert.equal(result.tasks["t-pause-1"].status, "completed", "第一个应完成");
    assert.equal(result.tasks["t-pause-2"].status, "pending", "第二个应保持 pending（暂停挡住派发）");

    // 只发出 1 次 subtask_start（第二个没派）
    const starts = events.filter(e => e.type === "subtask_start");
    assert.equal(starts.length, 1, "应只 1 次 subtask_start");

    // 批次结束后 control 应被清理（finally 删除）
    assert.equal(getBatchControl(pausedBatchId), null, "批次结束后 control 应被 delete");
  });

  it("stepOnce：暂停态下派一个就停（多 pending 只派发 1 个）", async () => {
    await setupNode("u7", "node-step1");
    await setupNode("u7", "node-step2");
    await setupNode("u7", "node-step3");

    const plannerModel = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "write_subtask_spec", args: { taskId: "t-step-1", type: "explore", description: "1", acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-step1" } } }] },
        { toolCalls: [{ toolName: "write_subtask_spec", args: { taskId: "t-step-2", type: "explore", description: "2", acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-step2" } } }] },
        { toolCalls: [{ toolName: "write_subtask_spec", args: { taskId: "t-step-3", type: "explore", description: "3", acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-step3" } } }] },
        { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
        { text: "done" },
      ],
      subsequentResponse: { toolCalls: [{ toolName: "finalize_batch", args: {} }] },
    });
    const subAgentModel = createMockModel({ text: "报告" });

    let stepped = false;
    let pausedBatchId = "";
    const events: BatchProgressEvent[] = [];
    const result = await runOrchestrator({
      userId: "u7", dataDir: TEST_DIR, userRequest: "单步测试", parentSessionId: "s",
      llmConfig: MOCK_LLM_CONFIG, plannerModelOverride: plannerModel, subAgentModelOverride: subAgentModel,
      concurrency: 1,
      onProgress: (e) => {
        events.push(e);
        if (e.type === "batch_start") pausedBatchId = e.batchId;
        // 第一个 subtask_start 时暂停 + 立刻 stepOnce
        if (e.type === "subtask_start" && e.taskId === "t-step-1" && !stepped) {
          stepped = true;
          const ctrl = getBatchControl(pausedBatchId)!;
          ctrl.setPaused(true);
          // 立刻 stepOnce：放行一轮（第二个子任务会被派发），然后回暂停挡住第三个
          ctrl.stepOnce();
        }
      },
    });

    // 第一个完成（setPaused 前已 inflight）
    assert.equal(result.tasks["t-step-1"].status, "completed");
    // 第二个完成（stepOnce 放行的那一轮）
    assert.equal(result.tasks["t-step-2"].status, "completed");
    // 第三个保持 pending（stepOnce 只放行一轮后回暂停）
    assert.equal(result.tasks["t-step-3"].status, "pending");

    const starts = events.filter(e => e.type === "subtask_start");
    assert.equal(starts.length, 2, "应只 2 次 subtask_start（首轮 + stepOnce 一轮）");
  });

  it("强制重跑：withBatchWrite 把 completed 改回 pending，dispatchPendingTasks 下次 pick 它", async () => {
    await setupNode("u8", "node-rerun");

    const plannerModel = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "write_subtask_spec", args: { taskId: "t-rerun", type: "explore", description: "探索", acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-rerun" } } }] },
        { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
        { text: "done" },
      ],
      subsequentResponse: { toolCalls: [{ toolName: "finalize_batch", args: {} }] },
    });
    const subAgentModel = createMockModel({ text: "首轮报告" });

    const result = await runOrchestrator({
      userId: "u8", dataDir: TEST_DIR, userRequest: "重跑测试", parentSessionId: "s",
      llmConfig: MOCK_LLM_CONFIG, plannerModelOverride: plannerModel, subAgentModelOverride: subAgentModel,
      concurrency: 1,
    });

    assert.equal(result.status, "completed");
    assert.equal(result.tasks["t-rerun"].status, "completed");
    assert.equal(result.tasks["t-rerun"].result?.report, "首轮报告");
    const origAttempt = result.tasks["t-rerun"].attempt;

    // 模拟 batch-control-routes 的 rerun 端点逻辑：
    // 用 withBatchWrite 把 completed 节点改回 pending（清 result/startedAt/completedAt，attempt+1）
    const taskService = new TaskBatchService(TEST_DIR);
    await taskService.withBatchWrite("u8", result.batchId, async () => {
      const batch = await taskService.readBatch("u8", result.batchId);
      const t = batch.tasks["t-rerun"];
      batch.tasks["t-rerun"] = {
        ...t,
        status: "pending",
        result: undefined,
        startedAt: undefined,
        completedAt: undefined,
        attempt: t.attempt + 1,
      };
      batch.status = "running";
      await taskService.writeBatch("u8", batch);
    });

    // 验证改盘后状态正确
    const afterRerun = await taskService.readBatch("u8", result.batchId);
    assert.equal(afterRerun.tasks["t-rerun"].status, "pending", "改盘后应回 pending");
    assert.equal(afterRerun.tasks["t-rerun"].result, undefined, "旧 result 应被清除");
    assert.equal(afterRerun.tasks["t-rerun"].attempt, origAttempt + 1, "attempt 应 +1");
    assert.equal(afterRerun.status, "running");
  });
});
