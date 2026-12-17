/**
 * p0b-p1-degrade.test.ts — P0-b 降级派发 + P1 拒绝可定位（TDD）。
 *
 * 来源：plan/bug追踪/bug-长程任务planner步数耗尽.md（线上 batch-27116_124xww：
 * 15 页 + 9 次拒绝重试 ≈ 26 步撞 20 步顶，dispatch_pending 从未触发，整批 failed 零交付）。
 *
 * P0-b：planner turn 未调 dispatch_pending，但任务树已有 pending 子任务 →
 *   强制派发（降级，不判死）；零任务时仍判 failed（真空规划）。
 * P1：write_subtask_spec 拒绝必须 logWarn 记 rawArgs（定位拒绝率）；
 *   拒绝信息给可照抄示例；顶层 parentId 是已存在地图节点时回退采用（防混用两种 parentId），
 *   否则仍拒绝（保嵌套 child-first 不乱挂）。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { createMockModel } from "../mock-llm.js";
import { runOrchestrator } from "./orchestrator.js";
import { makeOrchestrationTools } from "./orchestration-tools.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import { readTraceLog } from "../trace.js";
import { __clearBatchControlRegistryForTests } from "./batch-control.js";
import type { OrchestrationToolContext } from "./types.js";
import type { TaskBatch } from "@knowledge-world/shared";
import type { LLMConfig } from "../../services/llm/llm.js";

const TEST_DIR = path.join(process.cwd(), `data-test-p0b-p1-${process.pid}-${Date.now()}`);

const MOCK_LLM_CONFIG: LLMConfig = {
  protocol: "openai",
  provider: "mock",
  model: "mock-model",
  api_key: "mock-key",
  base_url: "http://mock",
  max_tokens: 4096,
};

/** 造一个初始 batch（含 root 占位，planning 状态），供 write_subtask_spec 往里写。 */
async function seedBatch(dataDir: string, userId: string, batchId: string): Promise<void> {
  const svc = new TaskBatchService(dataDir);
  const now = new Date().toISOString();
  const batch: TaskBatch = {
    _version: 1,
    batchId,
    userRequest: "测试请求",
    parentSessionId: "sess-1",
    status: "planning",
    concurrency: 2,
    rootTaskId: "root",
    tasks: {
      root: {
        id: "root", parentId: null, type: "explore",
        spec: { type: "explore", description: "测试请求", acceptanceCriteria: [], inputs: {} },
        status: "running", childIds: [], attempt: 0, createdAt: now,
      },
    },
    createdAt: now, updatedAt: now, traceId: "t-test",
  };
  await svc.writeBatch(userId, batch);
}

/** 直写一个已存在地图节点。 */
async function seedNode(dataDir: string, userId: string, nodeId: string): Promise<void> {
  const dir = path.join(dataDir, userId, "nodes", nodeId);
  await fse.ensureDir(dir);
  await fse.writeJson(path.join(dir, "node.json"), {
    id: nodeId, label: nodeId, parent: "root", children: [],
    status: "unvisited", node_type: "knowledge", html_files: [],
  });
}

function makeCtx(dataDir: string, userId: string, batchId: string): OrchestrationToolContext {
  return {
    userId, dataDir, batchId,
    model: {} as never,
    llmConfig: {} as never,
    llmConfigMeta: { protocol: "openai", model: "mock", baseUrl: "http://mock" },
    parentTraceCtx: undefined,
  };
}

/** 捕获 console.warn 输出（logWarn 走 console.warn JSON 行）。 */
async function captureWarn(fn: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const orig = console.warn;
  console.warn = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  try {
    await fn();
  } finally {
    console.warn = orig;
  }
  return lines;
}

describe("P0-b: 步数耗尽未 dispatch 但有 pending → 强制派发（不判死）", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); __clearBatchControlRegistryForTests(); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); __clearBatchControlRegistryForTests(); });

  it("planner 写了 specs 但未调 dispatch_pending → 批次 completed（零交付变部分交付）", async () => {
    // explore 子任务需真实节点（照 orchestrator.test.ts 既有 setup）
    for (const nodeId of ["node-a", "node-b"]) {
      const nodeDir = path.join(TEST_DIR, "u-p0b", "nodes", nodeId);
      await fse.ensureDir(nodeDir);
      await fse.writeFile(path.join(nodeDir, `${nodeId}.html`),
        `<!DOCTYPE html><html><head><title>T</title></head><body><p>hi</p></body></html>`);
      await fse.writeJson(path.join(nodeDir, "node.json"), {
        id: nodeId, label: nodeId, parent: "root", children: [],
        status: "need_review", node_type: "page", html_files: [`${nodeId}.html`],
      });
    }
    const plannerModel = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "write_subtask_spec", args: {
          taskId: "task-1", type: "explore", description: "探索 A",
          acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-a" },
        } }] },
        { toolCalls: [{ toolName: "write_subtask_spec", args: {
          taskId: "task-2", type: "explore", description: "探索 B",
          acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-b" },
        } }] },
        // 步数耗尽：直接文本收尾，从未调 dispatch_pending
        { text: "规划中途被打断，但已写好两个子任务" },
      ],
      subsequentResponse: {
        toolCalls: [{ toolName: "finalize_batch", args: { summary: "全部通过" } }],
      },
    });
    const subAgentModel = createMockModel({ text: "子任务报告：完成" });

    const result = await runOrchestrator({
      userId: "u-p0b",
      dataDir: TEST_DIR,
      userRequest: "探索两个节点",
      parentSessionId: "sess-1",
      llmConfig: MOCK_LLM_CONFIG,
      plannerModelOverride: plannerModel,
      subAgentModelOverride: subAgentModel,
      concurrency: 1,
    });

    assert.equal(result.status, "completed", `有 pending 时不应判死，实际 status=${result.status} report=${result.report.slice(0, 200)}`);
    assert.equal(result.tasks["task-1"]?.status, "completed");
    assert.equal(result.tasks["task-2"]?.status, "completed");
    // trace 留降级证据
    const events = await readTraceLog(TEST_DIR, "u-p0b", result.traceId);
    assert.ok(
      events.some((e) => e.event === "plan_dispatch_fallback"),
      "trace 应记 plan_dispatch_fallback 事件",
    );
  });

  it("planner 空规划（零任务）+ 未 dispatch → 仍判 failed（真空规划不派发）", async () => {
    const plannerModel = createMockModel({
      multiRound: [
        { text: "想不出要做什么" },
      ],
    });

    const result = await runOrchestrator({
      userId: "u-p0b-empty",
      dataDir: TEST_DIR,
      userRequest: "探索两个节点",
      parentSessionId: "sess-1",
      llmConfig: MOCK_LLM_CONFIG,
      plannerModelOverride: plannerModel,
      concurrency: 1,
    });

    assert.equal(result.status, "failed", "零任务时仍应判 failed");
  });
});

describe("P1: write_subtask_spec 拒绝可定位 + 回退", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("page-gen 缺 inputs.parentId 被拒时 logWarn 记 rawArgs（含 taskId）", async () => {
    const userId = "u-p1";
    const batchId = "b-p1";
    await seedBatch(TEST_DIR, userId, batchId);
    const tools = makeOrchestrationTools(makeCtx(TEST_DIR, userId, batchId));

    const lines = await captureWarn(() => tools.write_subtask_spec.execute({
      taskId: "page-no-parent", type: "page-gen", description: "缺 parentId",
      acceptanceCriteria: [], inputs: { nodeId: "page-no-parent" },
    }).then(() => undefined));

    const hit = lines.find((l) => l.includes("page-no-parent") && l.includes("write_subtask_spec"));
    assert.ok(hit, `拒绝应 logWarn 记 rawArgs（taskId 可定位），实际 warn 行: ${JSON.stringify(lines).slice(0, 500)}`);
  });

  it("拒绝信息给可照抄的修正示例", async () => {
    const userId = "u-p1b";
    const batchId = "b-p1b";
    await seedBatch(TEST_DIR, userId, batchId);
    const tools = makeOrchestrationTools(makeCtx(TEST_DIR, userId, batchId));

    const r = await tools.write_subtask_spec.execute({
      taskId: "page-no-parent", type: "page-gen", description: "缺 parentId",
      acceptanceCriteria: [], inputs: { nodeId: "page-no-parent" },
    });

    assert.equal(r.result, "error");
    assert.ok(
      r.display?.includes("inputs") && r.display?.includes("parentId"),
      `拒绝信息应提及 inputs.parentId，实际: ${r.display}`,
    );
  });

  it("顶层 parentId 是已存在地图节点 + 缺 inputs.parentId → 回退采用并挂 root", async () => {
    const userId = "u-p1c";
    const batchId = "b-p1c";
    await seedBatch(TEST_DIR, userId, batchId);
    await seedNode(TEST_DIR, userId, "science");
    const tools = makeOrchestrationTools(makeCtx(TEST_DIR, userId, batchId));

    // 模拟 planner 混用两种 parentId：节点 id 填到顶层 parentId，inputs.parentId 漏填
    const r = await tools.write_subtask_spec.execute({
      taskId: "page-fallback", type: "page-gen", description: "混用 parentId",
      acceptanceCriteria: [], parentId: "science", inputs: { nodeId: "page-fallback" },
    });

    assert.equal(r.result, "success", `应回退采用顶层 parentId，实际: ${r.display}`);
    const batch = await new TaskBatchService(TEST_DIR).readBatch(userId, batchId);
    const task = batch.tasks["page-fallback"];
    assert.equal((task.spec.inputs as Record<string, unknown>).parentId, "science", "inputs.parentId 应回退为 science");
    assert.equal(task.parentId, "root", "任务树仍挂 root（science 不是任务，不建嵌套）");
    assert.ok(batch.tasks.root.childIds.includes("page-fallback"));
  });

  it("顶层 parentId 是未来任务（地图无此节点）+ 缺 inputs → 仍拒绝（保嵌套不乱挂）", async () => {
    const userId = "u-p1d";
    const batchId = "b-p1d";
    await seedBatch(TEST_DIR, userId, batchId);
    const tools = makeOrchestrationTools(makeCtx(TEST_DIR, userId, batchId));

    const r = await tools.write_subtask_spec.execute({
      taskId: "page-nested", type: "page-gen", description: "child-first 嵌套",
      acceptanceCriteria: [], parentId: "future-task", inputs: { nodeId: "page-nested" },
    });

    assert.equal(r.result, "error", "未来任务名不得被偷作挂载节点，应拒绝让 planner 补 inputs");
    const batch = await new TaskBatchService(TEST_DIR).readBatch(userId, batchId);
    assert.equal(batch.tasks["page-nested"], undefined, "拒绝后不得落库半成品");
  });
});
