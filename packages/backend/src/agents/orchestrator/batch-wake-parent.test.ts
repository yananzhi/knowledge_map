/**
 * batch-wake-parent.test.ts — M8 S-N2 通道 B（受控唤醒）测试（T12）。
 *
 * TC-M8-15..20 单测（fake seams：registry/configService/runFlow/mapService），
 * TC-M8-21..23 集成（真 registry/真锁/真 executeAgentFlow + mock LLM）。
 * 未决点结论（T10）：M8-D8 选项 A——合成 user 消息落盘，零共享层改动。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { ChatService } from "../../services/chat-service.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { MapService } from "../../services/map-service.js";
import { ConfigService } from "../../services/config-service.js";
import { LockAcquireTimeoutError } from "../../services/concurrency/write-lock.js";
import { ActiveTurnRegistry } from "../../services/debug/active-turn-registry.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import { createMockModel } from "../mock-llm.js";
import { executeAgentFlow, type AgentFlowInput } from "../agent-flow.js";
import { TestContext } from "../test-context.js";
import type { TaskBatch, TaskNode } from "@knowledge-world/shared";
import { buildBatchWakeFn } from "./batch-wake-parent.js";
import { reportBatchTerminal } from "./batch-terminal-followup.js";

const TEST_DIR = path.join(process.cwd(), `data-test-batch-wake-${process.pid}-${Date.now()}`);
const USER = "u-wake";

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

async function makeSessionWithId(userId: string): Promise<string> {
  return (await new ChatService(TEST_DIR).createSession(userId)).id;
}

function markerPath(userId: string, batchId: string): string {
  return path.join(TEST_DIR, userId, "tasks", `${batchId}.terminal-reported.json`);
}

async function writeFailedBatch(batchId: string, sessionId: string): Promise<void> {
  await new TaskBatchService(TEST_DIR).writeBatch(
    USER,
    makeBatch({
      batchId,
      status: "completed",
      parentSessionId: sessionId,
      tasks: [
        taskNode("root", "completed", { description: "根任务" }),
        taskNode("page-1", "completed", { description: "分数概念介绍页" }),
        taskNode("page-2", "failed", {
          description: "分数加减练习页",
          report: "HTML 校验失败：3 处未闭合标签",
        }),
      ],
    }),
  );
}

/** idle 注册表 fake（status 可调，register/abort 记调用）。 */
function fakeRegistry(status: "idle" | "running" | "queued" = "idle"): ActiveTurnRegistry & {
  disposed: number;
  aborted: number;
} {
  const fake = {
    disposed: 0,
    aborted: 0,
    statusByUserSession: () => status,
    register: () => ({
      dispose: () => { fake.disposed++; },
      attachTraceId: () => {},
      markRunning: () => {},
    }),
    abortByUserSession: () => { fake.aborted++; return { count: 1 }; },
  };
  return fake as unknown as ActiveTurnRegistry & { disposed: number; aborted: number };
}

function fakeConfigService(): ConfigService {
  return {
    getEffectiveLLMConfig: async () => ({
      protocol: "openai",
      provider: "mock",
      model: "mock-model",
      api_key: "mock-key",
      base_url: "http://mock",
    }),
  } as unknown as ConfigService;
}

describe("M8 S-N2 唤醒（TC-M8-15..20，单测）", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("TC-M8-15: 有失败 + idle + 抢到锁 → woke（marker channel:wake，无回推消息）", async () => {
    const sessionId = await makeSessionWithId(USER);
    const batchId = "batch-w15";
    await writeFailedBatch(batchId, sessionId);
    const ran: AgentFlowInput[] = [];
    const wake = buildBatchWakeFn({
      userId: USER, dataDir: TEST_DIR,
      mapService: new MapService(TEST_DIR),
      registry: fakeRegistry("idle"),
      configService: fakeConfigService(),
      runFlow: async (input) => { ran.push(input); },
    });
    const outcome = await reportBatchTerminal({ userId: USER, dataDir: TEST_DIR, wake }, batchId);
    assert.equal(outcome, "woke");
    assert.equal(ran.length, 1, "唤醒 turn 应起跑一次");
    assert.equal(ran[0].sessionId, sessionId);
    assert.equal(ran[0].skillBatch, true, "唤醒 turn 走 Skill 路径（run1 激活 batch）");
    assert.ok((ran[0].userMessage ?? "").includes(batchId), "合成消息应带 batch 上下文");
    const marker = await fse.readJson(markerPath(USER, batchId));
    assert.equal(marker.channel, "wake");
    const session = await new ChatService(TEST_DIR).readSession(USER, sessionId);
    assert.equal(session?.messages.length, 0, "已唤醒 ⇒ 不回推（避免双报）");
  });

  it("TC-M8-16: 有失败 + 非 idle → 退化回推 reported", async () => {
    const sessionId = await makeSessionWithId(USER);
    const batchId = "batch-w16";
    await writeFailedBatch(batchId, sessionId);
    let ran = 0;
    const wake = buildBatchWakeFn({
      userId: USER, dataDir: TEST_DIR,
      mapService: new MapService(TEST_DIR),
      registry: fakeRegistry("running"),
      configService: fakeConfigService(),
      runFlow: async () => { ran++; },
    });
    assert.equal(await reportBatchTerminal({ userId: USER, dataDir: TEST_DIR, wake }, batchId), "reported");
    assert.equal(ran, 0, "非 idle 不得起 turn");
    const session = await new ChatService(TEST_DIR).readSession(USER, sessionId);
    assert.equal(session?.messages.length, 1);
  });

  it("TC-M8-17: 抢锁超时 → 退化回推 reported", async () => {
    const sessionId = await makeSessionWithId(USER);
    const batchId = "batch-w17";
    await writeFailedBatch(batchId, sessionId);
    let ran = 0;
    const locking = {
      withWriteLockTimed: async (): Promise<never> => {
        throw new LockAcquireTimeoutError(USER, 5000, null);
      },
    };
    const wake = buildBatchWakeFn({
      userId: USER, dataDir: TEST_DIR,
      mapService: locking as unknown as MapService,
      registry: fakeRegistry("idle"),
      configService: fakeConfigService(),
      runFlow: async () => { ran++; },
    });
    assert.equal(await reportBatchTerminal({ userId: USER, dataDir: TEST_DIR, wake }, batchId), "reported");
    assert.equal(ran, 0);
  });

  it("TC-M8-18: wake 抛错 → fail-open 退化回推 reported", async () => {
    const sessionId = await makeSessionWithId(USER);
    const batchId = "batch-w18";
    await writeFailedBatch(batchId, sessionId);
    const wake = async (): Promise<boolean> => { throw new Error("wake boom"); };
    assert.equal(await reportBatchTerminal({ userId: USER, dataDir: TEST_DIR, wake }, batchId), "reported");
    const session = await new ChatService(TEST_DIR).readSession(USER, sessionId);
    assert.equal(session?.messages.length, 1);
  });

  it("TC-M8-19: 全成功 + idle → 不唤醒 reported（wake 未被调用）", async () => {
    const sessionId = await makeSessionWithId(USER);
    const batchId = "batch-w19";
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
    let called = 0;
    const wake = async (): Promise<boolean> => { called++; return true; };
    assert.equal(await reportBatchTerminal({ userId: USER, dataDir: TEST_DIR, wake }, batchId), "reported");
    assert.equal(called, 0, "全成功不得走唤醒分支（零 LLM 成本）");
  });

  it("TC-M8-20: 唤醒 turn 用的是传入的共享锁（withWriteLockTimed 被调且 holder 正确）", async () => {
    const sessionId = await makeSessionWithId(USER);
    const batchId = "batch-w20";
    await writeFailedBatch(batchId, sessionId);
    const mapService = new MapService(TEST_DIR);
    const calls: Array<{ userId: string; timeoutMs?: number }> = [];
    const orig = mapService.withWriteLockTimed.bind(mapService);
    mapService.withWriteLockTimed = (async (uId: string, fn: () => Promise<never>, opts?: { timeoutMs?: number }) => {
      calls.push({ userId: uId, timeoutMs: opts?.timeoutMs });
      return orig(uId, fn, opts);
    }) as typeof mapService.withWriteLockTimed;
    const wake = buildBatchWakeFn({
      userId: USER, dataDir: TEST_DIR, mapService,
      registry: fakeRegistry("idle"),
      configService: fakeConfigService(),
      runFlow: async () => {},
    });
    assert.equal(await wake({
      batchId, status: "completed", succeeded: 1,
      failed: [{ taskId: "page-2", label: "分数加减练习页" }],
      cancelled: 0, content: "x", wakePrompt: "y",
    }), true);
    assert.equal(calls.length, 1, "必须且只抢一次共享锁");
    assert.equal(calls[0].userId, USER);
    assert.equal(calls[0].timeoutMs, 5000, "短超时 5s 不排队");
  });
});

describe("M8 S-N2 唤醒（TC-M8-21..23，集成）", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("TC-M8-21: 唤醒 turn 注册进 registry，用户 abort 可中止且事后 dispose", async () => {
    const sessionId = await makeSessionWithId(USER);
    const batchId = "batch-w21";
    await writeFailedBatch(batchId, sessionId);
    const registry = new ActiveTurnRegistry();
    let sawAborted: boolean | undefined;
    const wake = buildBatchWakeFn({
      userId: USER, dataDir: TEST_DIR,
      mapService: new MapService(TEST_DIR),
      registry,
      configService: fakeConfigService(),
      runFlow: async (input) => {
        // 用户点"停止"：同通道 abort 唤醒 turn
        registry.abortByUserSession(USER, sessionId);
        sawAborted = input.abortSignal?.aborted;
      },
    });
    assert.equal(await wake({
      batchId, status: "completed", succeeded: 1,
      failed: [{ taskId: "page-2", label: "分数加减练习页" }],
      cancelled: 0, content: "x", wakePrompt: "y",
    }), true);
    assert.equal(sawAborted, true, "abort 信号应送达唤醒 turn");
    assert.equal(
      registry.statusByUserSession(USER, sessionId), "idle",
      "turn 结束必须 dispose（不残留 registry 条目）",
    );
  });

  it("TC-M8-22/23: 真 executeAgentFlow 唤醒 turn（mock LLM）：activate→query→汇总，合成 user 落盘", async () => {
    // flow 从 config.json 读 api_key（不认 input），经 TestContext 写地图 + 磁盘 LLM 配置。
    const ctx = new TestContext(TEST_DIR);
    await ctx.initUser(USER, [{ id: "math", label: "数学" }]);
    const sessionId = await makeSessionWithId(USER);
    const batchId = "batch-w22";
    await writeFailedBatch(batchId, sessionId);
    const captured: AgentFlowInput[] = [];
    const model = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "activate_skill", args: { skill: "batch", reason: "汇总终态" } }] },
        { toolCalls: [{ toolName: "query_batch", args: { batch_id: batchId } }] },
        { text: "后台任务已结束：1 页成功、1 页失败（分数加减练习页 page-2），说「修复 page-2」可重试。" },
      ],
    });
    const wake = buildBatchWakeFn({
      userId: USER, dataDir: TEST_DIR,
      mapService: new MapService(TEST_DIR),
      registry: new ActiveTurnRegistry(),
      configService: fakeConfigService(),
      modelOverride: model,
      runFlow: async (input) => {
        captured.push(input);
        for await (const _event of executeAgentFlow(input)) {
          // drain（无 SSE 客户端）
        }
      },
    });
    const outcome = await reportBatchTerminal({ userId: USER, dataDir: TEST_DIR, wake }, batchId);
    assert.equal(outcome, "woke");
    assert.equal(captured.length, 1);
    // TC-M8-22：唤醒 turn 与用户正常发起的 batch Turn 同形（Skill 路径）
    assert.equal(captured[0].skillBatch, true);
    assert.equal(captured[0].sessionId, sessionId);
    const session = await new ChatService(TEST_DIR).readSession(USER, sessionId);
    assert.ok(session);
    // TC-M8-23（选项 A）：合成 user 落盘 + assistant 汇总
    const users = (session?.messages ?? []).filter((m) => m.role === "user");
    const assistants = (session?.messages ?? []).filter((m) => m.role === "assistant");
    assert.equal(users.length, 1, "合成 user 消息应落盘 1 条");
    assert.ok(users[0].content.includes(batchId), "合成消息应带 batch 上下文");
    assert.ok(assistants.length >= 1, "唤醒 turn 应留下 assistant 汇总");
    assert.ok(
      assistants.some((m) => m.content.includes("page-2")),
      `汇总应点名失败页，实际: ${assistants.map((m) => m.content).join(" | ")}`,
    );
  });
});
