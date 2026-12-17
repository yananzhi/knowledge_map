/**
 * batch-terminal-followup.test.ts — M8 S-N1 通道 A（终态回推）失败测试先行（T0）。
 *
 * 对应 M8 详细设计 §5.1 TC-M8-1..TC-M8-9。当前 `batch-terminal-followup.ts`
 * 尚未实现，本文件运行应为红（模块缺失 / 无回推消息）。
 *
 * 文案模板锁定 M8 §2.2.3；决策流锁定 §2.2.2；marker 锁定 §2.2.4。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { ChatService } from "../../services/chat-service.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { MapService } from "../../services/map-service.js";
import { LearningPlanService } from "../../services/learning-plan-service.js";
import { CANCEL_TASK_REPORT, startBatchJob, queryBatchJob } from "./background-batch.js";
import { runOrchestrator, createBatchRecord } from "./orchestrator.js";
import { handlePrebuildBatchDone } from "../prebuild-followup.js";
import { createMockModel } from "../mock-llm.js";
import type { LLMConfig } from "../../services/llm/llm.js";
import type { TaskBatch, TaskNode } from "@knowledge-world/shared";
import { removeDirWithRetry } from "../../_test-utils.js";
// S-N1 实现落点（当前不存在 → 红）
import {
  buildBatchTerminalSummary,
  reportBatchTerminal,
  reportBatchMilestone,
} from "./batch-terminal-followup.js";

const TEST_DIR = path.join(process.cwd(), `data-test-batch-terminal-${process.pid}-${Date.now()}`);
const USER = "u-terminal";

function taskNode(
  taskId: string,
  status: TaskNode["status"],
  opts?: { description?: string; report?: string },
): TaskNode {
  return {
    id: taskId,
    parentId: taskId === "root" ? null : "root",
    type: "explore",
    spec: {
      type: "explore",
      description: opts?.description ?? `任务${taskId}`,
      acceptanceCriteria: [],
      inputs: {},
    },
    status,
    ...(opts?.report
      ? {
          result: {
            status: "failed",
            report: opts.report,
            artifacts: { updatedNodeIds: [], files: [] },
            metrics: { steps: 1, durationMs: 1 },
          },
        }
      : {}),
    childIds: [],
    attempt: 1,
    createdAt: new Date().toISOString(),
    completedAt: new Date().toISOString(),
  };
}

function makeBatch(args: {
  batchId: string;
  status: TaskBatch["status"];
  parentSessionId: string;
  tasks: TaskNode[];
}): TaskBatch {
  const now = new Date().toISOString();
  const records: Record<string, TaskNode> = {};
  for (const t of args.tasks) records[t.id] = t;
  // root.childIds = 顶层任务（M1 规划清单与 N 计数以此为准）。
  const topIds = args.tasks.map((t) => t.id).filter((id) => id !== "root");
  if (records["root"]) records["root"] = { ...records["root"], childIds: topIds };
  return {
    _version: 1,
    batchId: args.batchId,
    userRequest: "把这几页都建好",
    parentSessionId: args.parentSessionId,
    status: args.status,
    concurrency: 2,
    rootTaskId: "root",
    tasks: records,
    createdAt: now,
    updatedAt: now,
    traceId: `t-${args.batchId}`,
  };
}

it("包含主 Agent 交接的终态摘要按任务计数而不是把交接算成页面", () => {
  const main = taskNode("main", "completed");
  main.type = "main-agent";
  main.spec.type = "main-agent";
  const summary = buildBatchTerminalSummary(makeBatch({ batchId: "batch-handoff-summary", status: "completed", parentSessionId: "s", tasks: [taskNode("root", "completed"), taskNode("page", "completed"), main] }));
  assert.ok(summary);
  assert.match(summary.content, /2.*任务/);
  assert.doesNotMatch(summary.content, /2 页/);
});

it("能力缺失的终态摘要明确列出交给主 Agent 处理的动作和缺失原因", () => {
  const failed = taskNode("legacy-delete", "failed", {
    description: "删除旧节点 intro10",
    report: "当前执行器缺少 delete_node 工具，无法删除 intro10",
  });
  failed.result = {
    status: "failed",
    failureCode: "capability_missing",
    report: "当前执行器缺少 delete_node 工具，无法删除 intro10",
    artifacts: { updatedNodeIds: [], files: [] },
    metrics: { steps: 1, durationMs: 1 },
  };
  const summary = buildBatchTerminalSummary(makeBatch({
    batchId: "batch-capability-gap",
    status: "failed",
    parentSessionId: "s",
    tasks: [taskNode("root", "failed"), failed],
  }));
  assert.ok(summary);
  assert.match(summary.content, /需要主 Agent 处理的动作/);
  assert.match(summary.content, /删除旧节点 intro10/);
  assert.match(summary.content, /缺少 delete_node/);
  assert.doesNotMatch(summary.content, /可重试/);
  assert.match(summary.wakePrompt, /删除旧节点 intro10/);
});

async function makeSessionWithId(userId: string): Promise<string> {
  const chat = new ChatService(TEST_DIR);
  const session = await chat.createSession(userId);
  return session.id;
}

const TEST_HTML = `<!DOCTYPE html><html><head><title>T</title></head>
<body><div id="anim-test"><canvas id="test-canvas"></canvas></div></body></html>`;

const MOCK_LLM_CONFIG: LLMConfig = {
  protocol: "openai",
  provider: "mock",
  model: "mock-model",
  api_key: "mock-key",
  base_url: "http://mock",
  max_tokens: 4096,
};

async function setupNode(userId: string, nodeId: string): Promise<void> {
  const nodeDir = path.join(TEST_DIR, userId, "nodes", nodeId);
  await fse.ensureDir(nodeDir);
  await fse.writeFile(path.join(nodeDir, `${nodeId}.html`), TEST_HTML);
  await fse.writeJson(path.join(nodeDir, "node.json"), {
    id: nodeId, label: nodeId, parent: "root", children: [],
    status: "need_review", node_type: "page", html_files: [`${nodeId}.html`],
  });
}

function plannerMock(): ReturnType<typeof createMockModel> {
  return createMockModel({
    multiRound: [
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

/** 轮询直到 cond 为真（集成用例等后台 fire-and-forget 落定），超时抛错。 */
async function waitFor(cond: () => Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await cond()) return;
    if (Date.now() > deadline) throw new Error(`waitFor 超时: ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function waitBatchTerminal(userId: string, batchId: string): Promise<void> {
  await waitFor(async () => {
    const s = await queryBatchJob(userId, TEST_DIR, batchId);
    return s.status === "completed" || s.status === "failed";
  }, 30000, `批次 ${batchId} 到终态`);
}

function markerPath(userId: string, batchId: string): string {
  return path.join(TEST_DIR, userId, "tasks", `${batchId}.terminal-reported.json`);
}

describe("M8 S-N1 终态回推（TC-M8-1..9）", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("TC-M8-1: 3 页全 completed → reported + 情形 1 文案", async () => {
    const sessionId = await makeSessionWithId(USER);
    const batchId = "batch-m8-1";
    await new TaskBatchService(TEST_DIR).writeBatch(
      USER,
      makeBatch({
        batchId,
        status: "completed",
        parentSessionId: sessionId,
        tasks: [
          taskNode("root", "completed", { description: "根任务" }),
          taskNode("page-1", "completed", { description: "分数概念介绍页" }),
          taskNode("page-2", "completed", { description: "分数加减练习页" }),
          taskNode("page-3", "completed", { description: "分数练习页" }),
        ],
      }),
    );
    const summary = buildBatchTerminalSummary(
      await new TaskBatchService(TEST_DIR).readBatch(USER, batchId),
    );
    assert.ok(summary, "全成功应有摘要");
    assert.equal(summary?.failed.length, 0);
    const outcome = await reportBatchTerminal({ userId: USER, dataDir: TEST_DIR }, batchId);
    assert.equal(outcome, "reported");
    const session = await new ChatService(TEST_DIR).readSession(USER, sessionId);
    assert.ok(session);
    assert.equal(session?.messages.length, 1);
    assert.equal(session?.messages[0].role, "assistant");
    assert.ok(
      (session?.messages[0].content ?? "").includes("3 页全部生成成功"),
      `情形 1 文案应含"3 页全部生成成功"，实际: ${session?.messages[0].content}`,
    );
    assert.ok(
      (session?.messages[0].content ?? "").includes(`batch_id=${batchId}`),
      "文案应带 batch_id",
    );
  });

  it("TC-M8-2: 2 completed + 1 failed → reported + 失败清单可重试", async () => {
    const sessionId = await makeSessionWithId(USER);
    const batchId = "batch-m8-2";
    await new TaskBatchService(TEST_DIR).writeBatch(
      USER,
      makeBatch({
        batchId,
        status: "completed",
        parentSessionId: sessionId,
        tasks: [
          taskNode("root", "completed", { description: "根任务" }),
          taskNode("page-1", "completed", { description: "分数概念介绍页" }),
          taskNode("page-2", "completed", { description: "分数加减练习页" }),
          taskNode("page-3", "failed", {
            description: "分数练习页",
            report: "HTML 校验失败：3 处未闭合标签",
          }),
        ],
      }),
    );
    const outcome = await reportBatchTerminal({ userId: USER, dataDir: TEST_DIR }, batchId);
    assert.equal(outcome, "reported");
    const session = await new ChatService(TEST_DIR).readSession(USER, sessionId);
    const content = session?.messages[0]?.content ?? "";
    assert.ok(content.includes("2 页成功、1 页失败"), `应含成功/失败计数，实际: ${content}`);
    assert.ok(content.includes("分数练习页（page-3）"), `应含失败 label + id，实际: ${content}`);
    assert.ok(content.includes("说「修复 page-3」可重试"), `应含重试指引，实际: ${content}`);
  });

  it("TC-M8-3: 纯取消 → 零消息 + skipped-pure-cancel", async () => {
    const sessionId = await makeSessionWithId(USER);
    const batchId = "batch-m8-3";
    await new TaskBatchService(TEST_DIR).writeBatch(
      USER,
      makeBatch({
        batchId,
        status: "failed",
        parentSessionId: sessionId,
        tasks: [
          taskNode("root", "failed", { description: "根任务", report: CANCEL_TASK_REPORT }),
          taskNode("page-1", "failed", { description: "页1", report: CANCEL_TASK_REPORT }),
          taskNode("page-2", "failed", { description: "页2", report: `${CANCEL_TASK_REPORT}（附加）` }),
        ],
      }),
    );
    const summary = buildBatchTerminalSummary(
      await new TaskBatchService(TEST_DIR).readBatch(USER, batchId),
    );
    assert.equal(summary, null, "纯取消应返回 null（不通知）");
    const outcome = await reportBatchTerminal({ userId: USER, dataDir: TEST_DIR }, batchId);
    assert.equal(outcome, "skipped-pure-cancel");
    const session = await new ChatService(TEST_DIR).readSession(USER, sessionId);
    assert.equal(session?.messages.length, 0, "纯取消不得追加任何消息");
  });

  it("TC-M8-4: 部分取消（1 completed + 1 cancelled，无真失败）→ reported + 含取消计数", async () => {
    const sessionId = await makeSessionWithId(USER);
    const batchId = "batch-m8-4";
    await new TaskBatchService(TEST_DIR).writeBatch(
      USER,
      makeBatch({
        batchId,
        status: "completed",
        parentSessionId: sessionId,
        tasks: [
          taskNode("root", "completed", { description: "根任务" }),
          taskNode("page-1", "completed", { description: "页1" }),
          taskNode("page-2", "failed", { description: "页2", report: CANCEL_TASK_REPORT }),
        ],
      }),
    );
    const outcome = await reportBatchTerminal({ userId: USER, dataDir: TEST_DIR }, batchId);
    assert.equal(outcome, "reported");
    const session = await new ChatService(TEST_DIR).readSession(USER, sessionId);
    const content = session?.messages[0]?.content ?? "";
    assert.ok(
      content.includes("1 页已取消"),
      `应含取消计数，实际: ${content}`,
    );
  });

  it("TC-M8-5: 同 batch 调两次 → 只有 1 条消息 + skipped-already", async () => {
    const sessionId = await makeSessionWithId(USER);
    const batchId = "batch-m8-5";
    await new TaskBatchService(TEST_DIR).writeBatch(
      USER,
      makeBatch({
        batchId,
        status: "completed",
        parentSessionId: sessionId,
        tasks: [
          taskNode("root", "completed", { description: "根任务" }),
          taskNode("page-1", "completed", { description: "页1" }),
        ],
      }),
    );
    assert.equal(await reportBatchTerminal({ userId: USER, dataDir: TEST_DIR }, batchId), "reported");
    assert.equal(
      await reportBatchTerminal({ userId: USER, dataDir: TEST_DIR }, batchId),
      "skipped-already",
    );
    const session = await new ChatService(TEST_DIR).readSession(USER, sessionId);
    assert.equal(session?.messages.length, 1, "幂等：只应有 1 条消息");
    assert.ok(await fse.pathExists(markerPath(USER, batchId)), "marker 应存在");
  });

  it("TC-M8-6: 非终态（running）→ skipped-not-terminal + 不写 marker", async () => {
    const sessionId = await makeSessionWithId(USER);
    const batchId = "batch-m8-6";
    await new TaskBatchService(TEST_DIR).writeBatch(
      USER,
      makeBatch({
        batchId,
        status: "running",
        parentSessionId: sessionId,
        tasks: [
          taskNode("root", "running", { description: "根任务" }),
          taskNode("page-1", "running", { description: "页1" }),
        ],
      }),
    );
    assert.equal(
      await reportBatchTerminal({ userId: USER, dataDir: TEST_DIR }, batchId),
      "skipped-not-terminal",
    );
    assert.ok(!(await fse.pathExists(markerPath(USER, batchId))), "非终态不得写 marker");
  });

  it("TC-M8-7: parentSessionId 为空 → skipped-no-session + 不写 marker", async () => {
    const batchId = "batch-m8-7";
    await new TaskBatchService(TEST_DIR).writeBatch(
      USER,
      makeBatch({
        batchId,
        status: "completed",
        parentSessionId: "",
        tasks: [
          taskNode("root", "completed", { description: "根任务" }),
          taskNode("page-1", "completed", { description: "页1" }),
        ],
      }),
    );
    assert.equal(
      await reportBatchTerminal({ userId: USER, dataDir: TEST_DIR }, batchId),
      "skipped-no-session",
    );
    assert.ok(!(await fse.pathExists(markerPath(USER, batchId))), "无会话不得写 marker（允许后续补报）");
  });

  it("TC-M8-8: 批次文件不存在 → skipped-missing，不抛", async () => {
    const outcome = await reportBatchTerminal({ userId: USER, dataDir: TEST_DIR }, "batch-not-exist");
    assert.equal(outcome, "skipped-missing");
  });

  it("TC-M8-9: appendMessage 抛错 → failed + marker 被删除（可重试）", async () => {
    const sessionId = await makeSessionWithId(USER);
    const batchId = "batch-m8-9";
    await new TaskBatchService(TEST_DIR).writeBatch(
      USER,
      makeBatch({
        batchId,
        status: "completed",
        parentSessionId: sessionId,
        tasks: [
          taskNode("root", "completed", { description: "根任务" }),
          taskNode("page-1", "completed", { description: "页1" }),
        ],
      }),
    );
    const failingChat = new ChatService(TEST_DIR);
    failingChat.appendMessage = async () => {
      throw new Error("append boom");
    };
    const outcome = await reportBatchTerminal(
      { userId: USER, dataDir: TEST_DIR, chatService: failingChat },
      batchId,
    );
    assert.equal(outcome, "failed");
    assert.ok(!(await fse.pathExists(markerPath(USER, batchId))), "append 失败应删 marker");
    // 重试（正常 chatService）可成功补报
    assert.equal(await reportBatchTerminal({ userId: USER, dataDir: TEST_DIR }, batchId), "reported");
    const session = await new ChatService(TEST_DIR).readSession(USER, sessionId);
    assert.equal(session?.messages.length, 1);
  });
});

describe("M8 S-N1 接线（TC-M8-10/11/13，集成）", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("TC-M8-10: startBatchJob 成功分支触发 onTerminal（spy 计数 1）", async () => {
    await setupNode(USER, "node-a");
    const sessionId = await makeSessionWithId(USER);
    const calls: string[] = [];
    const { batchId } = await startBatchJob({
      userId: USER, dataDir: TEST_DIR, userRequest: "探索节点", parentSessionId: sessionId,
      llmConfig: MOCK_LLM_CONFIG,
      plannerModelOverride: plannerMock(),
      subAgentModelOverride: createMockModel({ text: "找到目标" }),
      concurrency: 1,
      onTerminal: (r) => { calls.push(r.batchId); },
    });
    await waitBatchTerminal(USER, batchId);
    await waitFor(async () => calls.length >= 1, 10000, "onTerminal 被调用");
    assert.deepEqual(calls, [batchId], "成功分支应调 onTerminal 恰一次");
  });

  it("TC-M8-10e2e/28: 缺省 followup → 终态后会话自动多 3 条消息（规划→审核→终态，顺序正确）", async () => {
    await setupNode(USER, "node-a");
    const sessionId = await makeSessionWithId(USER);
    const { batchId } = await startBatchJob({
      userId: USER, dataDir: TEST_DIR, userRequest: "探索节点", parentSessionId: sessionId,
      llmConfig: MOCK_LLM_CONFIG,
      plannerModelOverride: plannerMock(),
      subAgentModelOverride: createMockModel({ text: "找到目标" }),
      concurrency: 1,
    });
    await waitFor(
      async () => (await new ChatService(TEST_DIR).readSession(USER, sessionId))?.messages.length === 3,
      30000, "会话出现规划→审核→终态 3 条消息",
    );
    assert.ok(await fse.pathExists(markerPath(USER, batchId)), "终态 marker 应落盘");
    const session = await new ChatService(TEST_DIR).readSession(USER, sessionId);
    // 典型一批次共 3 条：M1 规划 → M2 审核 → M3 终态（M8-D11/D12）。
    assert.equal(session?.messages.length, 3, "应有规划→审核→终态 3 条消息（用户零追问）");
    const [m1, m2, m3] = session?.messages.map((m) => m.content ?? "") ?? [];
    assert.ok(m1.includes("📋 批量任务已规划"), `M1 规划消息，实际: ${m1}`);
    assert.ok(m2.includes("🔍 批量任务审核中"), `M2 审核消息，实际: ${m2}`);
    assert.ok(m3.includes(`batch_id=${batchId}`), `M3 终态消息带 batch_id，实际: ${m3}`);
    const marker = await fse.readJson(markerPath(USER, batchId));
    assert.ok(marker.milestones?.planned, "marker 应含 milestones.planned");
    assert.equal(marker.milestones?.reviewing?.length, 1, "marker 应含 1 个 reviewing hash");
    assert.equal(marker.channel, "push", "终态通道应为 push");
  });

  it("TC-M8-11: skipTerminalFollowup + skipMilestones → 全静默（不调 followup、不写 marker）", async () => {
    await setupNode(USER, "node-a");
    const sessionId = await makeSessionWithId(USER);
    const { batchId } = await startBatchJob({
      userId: USER, dataDir: TEST_DIR, userRequest: "探索节点", parentSessionId: sessionId,
      llmConfig: MOCK_LLM_CONFIG,
      plannerModelOverride: plannerMock(),
      subAgentModelOverride: createMockModel({ text: "找到目标" }),
      concurrency: 1,
      skipTerminalFollowup: true,
      skipMilestones: true,
    });
    await waitBatchTerminal(USER, batchId);
    await new Promise((r) => setTimeout(r, 500));
    assert.ok(!(await fse.pathExists(markerPath(USER, batchId))), "skip 时不得写 marker");
    const session = await new ChatService(TEST_DIR).readSession(USER, sessionId);
    assert.equal(session?.messages.length, 0, "skip 时不得有任何通道消息");
  });

  it("TC-M8-13: prebuild 批次只走 prebuild-followup（1 条），不碰 S-N1 marker", async () => {    // 物理隔离（M8-D10）：prebuild 走 prebuild-runner 直调 runOrchestrator，
    // 从不经过 startBatchJob ⇒ S-N1 通道天然不触发。本用例 pin 住可观测行为。
    const sessionId = await makeSessionWithId(USER);
    const batchId = "batch-prebuild-1";
    await new TaskBatchService(TEST_DIR).writeBatch(
      USER,
      makeBatch({
        batchId,
        status: "failed",
        parentSessionId: sessionId,
        tasks: [
          taskNode("root", "failed", { description: "根任务", report: "批收尾" }),
          taskNode("node-x", "failed", { description: "预构建页", report: "子代理失败" }),
        ],
      }),
    );
    await fse.writeJson(path.join(TEST_DIR, USER, "tasks", `${batchId}.prebuild.json`), {
      plan_id: "plan-missing",
      scope: "full",
      slots: [{ node_id: "node-x", kind: "application", application_id: "app-1", label: "预构建页" }],
    });
    const mapService = new MapService(TEST_DIR);
    await handlePrebuildBatchDone(
      {
        dataDir: TEST_DIR, userId: USER,
        plans: new LearningPlanService(mapService),
        taskService: new TaskBatchService(TEST_DIR),
        chatService: new ChatService(TEST_DIR),
        sessionId,
      },
      batchId,
    );
    const session = await new ChatService(TEST_DIR).readSession(USER, sessionId);
    assert.equal(session?.messages.length, 1, "prebuild 收尾应恰发 1 条（不双报）");
    assert.ok(
      (session?.messages[0]?.content ?? "").startsWith("预构建收尾"),
      "该消息应来自 prebuild-followup 通道",
    );
    assert.ok(!(await fse.pathExists(markerPath(USER, batchId))), "S-N1 marker 不得被触碰");
  });
});

describe("M8 S-N1b 里程碑消息（TC-M8-24..27）", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("终态和里程碑同时写入时不丢失通知或 marker", async () => {
    for (let i = 0; i < 8; i++) {
      const sessionId = await makeSessionWithId(USER);
      const batchId = `batch-marker-race-${i}`;
      await new TaskBatchService(TEST_DIR).writeBatch(USER, makeBatch({ batchId, status: "completed", parentSessionId: sessionId,
        tasks: [taskNode("root", "completed"), taskNode("page", "completed")] }));
      const deps = { userId: USER, dataDir: TEST_DIR };
      const [terminal, milestone] = await Promise.all([reportBatchTerminal(deps, batchId), reportBatchMilestone(deps, batchId, "planned")]);
      assert.equal(terminal, "reported");
      assert.equal(milestone, "reported");
      const marker = await fse.readJson(markerPath(USER, batchId));
      assert.equal(marker.channel, "push");
      assert.ok(marker.milestones?.planned);
    }
  });

  it("TC-M8-24: planning 完成 → M1 规划消息 + marker 记 planned（重复不补发）", async () => {
    const sessionId = await makeSessionWithId(USER);
    const batchId = "batch-m24";
    await new TaskBatchService(TEST_DIR).writeBatch(
      USER,
      makeBatch({
        batchId,
        status: "running",
        parentSessionId: sessionId,
        tasks: [
          taskNode("root", "running", { description: "根任务" }),
          taskNode("page-1", "running", { description: "分数概念介绍页" }),
          taskNode("page-2", "running", { description: "分数加减练习页" }),
        ],
      }),
    );
    assert.equal(
      await reportBatchMilestone({ userId: USER, dataDir: TEST_DIR }, batchId, "planned"),
      "reported",
    );
    const session = await new ChatService(TEST_DIR).readSession(USER, sessionId);
    assert.equal(session?.messages.length, 1);
    const content = session?.messages[0]?.content ?? "";
    assert.ok(content.includes("📋 批量任务已规划：共 2 个子任务"), `M1 头行，实际: ${content}`);
    assert.ok(content.includes("1. 分数概念介绍页（page-1）"), `M1 清单行，实际: ${content}`);
    assert.ok(content.includes(`batch_id=${batchId}`));
    assert.equal(
      await reportBatchMilestone({ userId: USER, dataDir: TEST_DIR }, batchId, "planned"),
      "skipped-duplicate",
      "planned 已发送不得重发（at-most-once）",
    );
    const session2 = await new ChatService(TEST_DIR).readSession(USER, sessionId);
    assert.equal(session2?.messages.length, 1);
  });

  it("TC-M8-25: 首轮 review 结束 → M2 消息（含🔎深审行）+ marker 记 hash", async () => {
    const sessionId = await makeSessionWithId(USER);
    const batchId = "batch-m25";
    await new TaskBatchService(TEST_DIR).writeBatch(
      USER,
      makeBatch({
        batchId,
        status: "reviewing",
        parentSessionId: sessionId,
        tasks: [
          taskNode("root", "completed", { description: "根任务" }),
          taskNode("page-1", "completed", { description: "分数概念介绍页" }),
          {
            ...taskNode("page-2", "failed", {
              description: "分数加减练习页",
              report: "HTML 校验失败：3 处未闭合标签\n第二行细节",
            }),
            type: "review",
            spec: {
              type: "review",
              description: "分数加减练习页",
              acceptanceCriteria: [],
              inputs: {},
            },
          } as TaskNode,
        ],
      }),
    );
    assert.equal(
      await reportBatchMilestone({ userId: USER, dataDir: TEST_DIR }, batchId, "reviewing"),
      "reported",
    );
    const session = await new ChatService(TEST_DIR).readSession(USER, sessionId);
    const content = session?.messages[session.messages.length - 1]?.content ?? "";
    assert.ok(content.includes("🔍 批量任务审核中：1 页通过、1 页需重做"), `M2 头行（首轮无"第 N 轮"），实际: ${content}`);
    assert.ok(!content.includes("第 1 轮"), "首轮不得带轮次后缀");
    assert.ok(content.includes("✅ 通过：page-1"), `M2 通过行，实际: ${content}`);
    assert.ok(
      content.includes("🔁 需重做：分数加减练习页（page-2）：HTML 校验失败：3 处未闭合标签"),
      `M2 重做行（原因取首行≤60字），实际: ${content}`,
    );
    assert.ok(content.includes("🔎 深度审查：page-2 →"), `M2 深审行，实际: ${content}`);
  });

  it("P2: generic(review-v2) 审核任务同样单列🔎深审行；generic(其它)不列", async () => {
    const sessionId = await makeSessionWithId(USER);
    const batchId = "batch-p2-followup";
    await new TaskBatchService(TEST_DIR).writeBatch(
      USER,
      makeBatch({
        batchId,
        status: "reviewing",
        parentSessionId: sessionId,
        tasks: [
          taskNode("root", "completed", { description: "根任务" }),
          {
            ...taskNode("rev-new", "completed", { description: "审页", report: "✅ 审核通过" }),
            type: "generic",
            spec: {
              type: "generic",
              description: "审页",
              acceptanceCriteria: [],
              inputs: { constraints: { skill: "review-v2" } },
            },
          } as TaskNode,
          {
            ...taskNode("gen-other", "completed", { description: "其它", report: "ok" }),
            type: "generic",
            spec: {
              type: "generic",
              description: "其它",
              acceptanceCriteria: [],
              inputs: { constraints: { skill: "other" } },
            },
          } as TaskNode,
        ],
      }),
    );
    assert.equal(
      await reportBatchMilestone({ userId: USER, dataDir: TEST_DIR }, batchId, "reviewing"),
      "reported",
    );
    const session = await new ChatService(TEST_DIR).readSession(USER, sessionId);
    const content = session?.messages[session.messages.length - 1]?.content ?? "";
    assert.ok(content.includes("🔎 深度审查：rev-new →"), `review-v2 应单列，实际: ${content}`);
    assert.ok(!content.includes("gen-other →"), "非审核 generic 不得单列深审行");
  });

  it("TC-M8-26: 第二轮 review 内容逐字相同 → 不追加（内容去重阀）", async () => {
    const sessionId = await makeSessionWithId(USER);
    const batchId = "batch-m26";
    const svc = new TaskBatchService(TEST_DIR);
    await svc.writeBatch(
      USER,
      makeBatch({
        batchId,
        status: "reviewing",
        parentSessionId: sessionId,
        tasks: [
          taskNode("root", "completed", { description: "根任务" }),
          taskNode("page-1", "completed", { description: "页1" }),
        ],
      }),
    );
    assert.equal(
      await reportBatchMilestone({ userId: USER, dataDir: TEST_DIR }, batchId, "reviewing"),
      "reported",
    );
    assert.equal(
      await reportBatchMilestone({ userId: USER, dataDir: TEST_DIR }, batchId, "reviewing"),
      "skipped-duplicate",
      "同内容 hash 已发送则跳过",
    );
    const session = await new ChatService(TEST_DIR).readSession(USER, sessionId);
    assert.equal(session?.messages.length, 1);
  });

  it("TC-M8-27: 第二轮 review 内容变化（有 retry）→ 追加第 2 条 M2（含第 2 轮）", async () => {
    const sessionId = await makeSessionWithId(USER);
    const batchId = "batch-m27";
    const svc = new TaskBatchService(TEST_DIR);
    await svc.writeBatch(
      USER,
      makeBatch({
        batchId,
        status: "reviewing",
        parentSessionId: sessionId,
        tasks: [
          taskNode("root", "completed", { description: "根任务" }),
          taskNode("page-1", "completed", { description: "页1" }),
          taskNode("page-2", "failed", { description: "页2", report: "首轮失败原因" }),
        ],
      }),
    );
    assert.equal(
      await reportBatchMilestone({ userId: USER, dataDir: TEST_DIR }, batchId, "reviewing"),
      "reported",
    );
    // retry 后 page-2 通过：快照变化
    const batch = await svc.readBatch(USER, batchId);
    await svc.writeBatch(USER, {
      ...batch,
      tasks: {
        ...batch.tasks,
        "page-2": taskNode("page-2", "completed", { description: "页2" }),
      },
    });
    assert.equal(
      await reportBatchMilestone({ userId: USER, dataDir: TEST_DIR }, batchId, "reviewing"),
      "reported",
    );
    const session = await new ChatService(TEST_DIR).readSession(USER, sessionId);
    assert.equal(session?.messages.length, 2);
    const second = session?.messages[1]?.content ?? "";
    assert.ok(second.includes("第 2 轮"), `变化轮次应标轮次，实际: ${second}`);
    assert.ok(second.includes("2 页通过、0 页需重做"), `实际: ${second}`);
  });

  it("TC-M8-30: resume 续跑同值里程碑 → planned/reviewing 均 skipped-duplicate 且会话不追加", async () => {
    const sessionId = await makeSessionWithId(USER);
    const batchId = "batch-m30";
    const svc = new TaskBatchService(TEST_DIR);
    await svc.writeBatch(
      USER,
      makeBatch({
        batchId,
        status: "running",
        parentSessionId: sessionId,
        tasks: [
          taskNode("root", "running", { description: "根任务" }),
          taskNode("page-1", "running", { description: "页1" }),
          taskNode("page-2", "running", { description: "页2" }),
        ],
      }),
    );
    // 首轮：planned + reviewing 各写一次 marker
    assert.equal(
      await reportBatchMilestone({ userId: USER, dataDir: TEST_DIR }, batchId, "planned"),
      "reported",
    );
    assert.equal(
      await reportBatchMilestone({ userId: USER, dataDir: TEST_DIR }, batchId, "reviewing"),
      "reported",
    );
    const session = await new ChatService(TEST_DIR).readSession(USER, sessionId);
    assert.equal(session?.messages.length, 2);
    // 模拟 resume 续跑：同值再调 → 去重阀命中，会话不追加
    assert.equal(
      await reportBatchMilestone({ userId: USER, dataDir: TEST_DIR }, batchId, "planned"),
      "skipped-duplicate",
    );
    assert.equal(
      await reportBatchMilestone({ userId: USER, dataDir: TEST_DIR }, batchId, "reviewing"),
      "skipped-duplicate",
    );
    const session2 = await new ChatService(TEST_DIR).readSession(USER, sessionId);
    assert.equal(session2?.messages.length, 2, "resume 续跑同值里程碑不得追加消息");
  });

  it("TC-M8-29: onMilestone 未传入（旧调用方）→ orchestrator 照常跑，无任何消息", async () => {
    await setupNode(USER, "node-a");
    const sessionId = await makeSessionWithId(USER);
    const { batchId } = await createBatchRecord({
      userId: USER, dataDir: TEST_DIR, userRequest: "探索节点", parentSessionId: sessionId,
    });
    const result = await runOrchestrator({
      userId: USER, dataDir: TEST_DIR, userRequest: "探索节点", parentSessionId: sessionId,
      llmConfig: MOCK_LLM_CONFIG,
      plannerModelOverride: plannerMock(),
      subAgentModelOverride: createMockModel({ text: "找到目标" }),
      concurrency: 1, startFromBatchId: batchId,
      // 旧调用方：不传 onMilestone（`?.` 空安全）
    });
    assert.equal(result.status, "completed");
    const session = await new ChatService(TEST_DIR).readSession(USER, sessionId);
    assert.equal(session?.messages.length, 0, "无 onMilestone 时不得有任何里程碑消息");
    assert.ok(!(await fse.pathExists(markerPath(USER, batchId))), "无 reporter 时不得写 marker");
  });

  it("TC-M8-31: parentSessionId 为空 → 里程碑与终态一律跳过", async () => {
    const batchId = "batch-m31";
    await new TaskBatchService(TEST_DIR).writeBatch(
      USER,
      makeBatch({
        batchId,
        status: "running",
        parentSessionId: "",
        tasks: [
          taskNode("root", "running", { description: "根任务" }),
          taskNode("page-1", "running", { description: "页1" }),
        ],
      }),
    );
    assert.equal(
      await reportBatchMilestone({ userId: USER, dataDir: TEST_DIR }, batchId, "planned"),
      "skipped-no-session",
    );
    assert.equal(
      await reportBatchMilestone({ userId: USER, dataDir: TEST_DIR }, batchId, "reviewing"),
      "skipped-no-session",
    );
    assert.ok(!(await fse.pathExists(markerPath(USER, batchId))), "无会话不得写 marker");
  });
});
