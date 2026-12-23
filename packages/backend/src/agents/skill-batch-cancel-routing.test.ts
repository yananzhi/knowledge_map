/**
 * skill-batch-cancel-routing.test.ts — 取消意图选路 mock 用例（U3：多 batch 并存消歧）。
 *
 * U1/U2/U4/U5/U6 走真机（见 test-real/cancel-routing-real.test.ts）。
 * U3 用脚本化 mock（确定性）：2 个 running 批次 fixture + 同会话 turn
 * `把批量任务停一下` → 断言模型调 list_batches 后调 ask_user，且选项含两 batch_id。
 * 以前靠 short 档超时自动续跑，要真实等满 2 分钟；现在用 startAskAutoAnswer
 * 在 ask_user 挂起时模拟用户作答（真实工具 Promise 唤醒路径），seconds 级完成。
 * 超时路径本身由 ask-user-tool.test.ts 用注入短超时独立覆盖。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { executeAgentFlow, type AgentFlowInput } from "./agent-flow.js";
import { createMockModel } from "./mock-llm.js";
import { TestContext } from "./test-context.js";
import { TaskBatchService } from "../services/task-batch-service.js";
import { readTraceLog } from "./trace.js";
import { removeDirWithRetry } from "../_test-utils.js";
import { startAskAutoAnswer } from "../test-cases/_runner/ask-answer-harness.js";
import type { SSEEvent } from "@knowledge-world/shared";
import type { TaskBatch } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), `data-test-cancel-routing-${process.pid}-${Date.now()}`);

function llmConfig() {
  return {
    protocol: "openai",
    provider: "mock",
    model: "mock-model",
    api_key: "test-key",
    base_url: "http://localhost",
  };
}

async function setupUser(userId: string): Promise<TestContext> {
  const ctx = new TestContext(TEST_DIR);
  await ctx.initUser(userId, [{ id: "math", label: "数学" }]);
  const index = await ctx.chatService.readIndex(userId);
  if (!index.active_session_id) {
    await ctx.chatService.createSession(userId);
  }
  return ctx;
}

async function collectSSEEvents(
  generator: AsyncGenerator<SSEEvent>,
): Promise<SSEEvent[]> {
  const events: SSEEvent[] = [];
  for await (const e of generator) events.push(e);
  return events;
}

/** 直写 running 批次 fixture（不经过引擎：本用例只测选路不断言执行）。 */
async function seedRunningBatch(
  userId: string,
  batchId: string,
  parentSessionId: string,
): Promise<void> {
  const now = new Date().toISOString();
  const batch: TaskBatch = {
    _version: 1,
    batchId,
    userRequest: "批量测试页",
    parentSessionId,
    status: "running",
    concurrency: 2,
    rootTaskId: "root",
    tasks: {
      root: {
        id: "root",
        parentId: null,
        type: "explore",
        spec: { type: "explore", description: "根", acceptanceCriteria: [], inputs: {} },
        status: "running",
        childIds: ["task-1"],
        attempt: 0,
        createdAt: now,
      },
      "task-1": {
        id: "task-1",
        parentId: "root",
        type: "explore",
        spec: { type: "explore", description: "探索", acceptanceCriteria: [], inputs: { nodeId: "node-a" } },
        status: "running",
        childIds: [],
        attempt: 0,
        createdAt: now,
        startedAt: now,
      },
    },
    createdAt: now,
    updatedAt: now,
    traceId: `trace-${batchId}`,
  };
  await new TaskBatchService(TEST_DIR).writeBatch(userId, batch);
}

describe("取消选路 U3：多 running 批次必须 ask_user 消歧（mock）", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("2 个 running → list_batches 后调 ask_user，选项含两 batch_id", async () => {
    const ctx = await setupUser("u1");
    const index = await ctx.chatService.readIndex("u1");
    const sessionId = index.active_session_id!;
    await seedRunningBatch("u1", "batch-u3-a", sessionId);
    await seedRunningBatch("u1", "batch-u3-b", sessionId);

    // run1: activate_skill → 收尾文本；run2（同一 mock 续消费）：list_batches →
    // ask_user（挂起后由 startAskAutoAnswer 模拟用户作答）→ 收尾文本
    const model = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "activate_skill", args: { skill: "batch", reason: "用户要停下批量任务" } }] },
        { text: "收到，正在查询后台任务。" },
        { toolCalls: [{ toolName: "list_batches", args: {} }] },
        { toolCalls: [{ toolName: "ask_user", args: {
          question: "有两个正在运行的批量任务，停哪一个？",
          options: ["batch-u3-a", "batch-u3-b"],
          allow_free_text: true,
          timeout_mode: "short",
        } }] },
        { text: "已收到选择" },
      ],
    });
    const input = {
      userId: "u1", userMessage: "把批量任务停一下", dataDir: TEST_DIR,
      llmConfig: llmConfig(), modelOverride: model as never,
      skillBatch: true,
    } satisfies AgentFlowInput;
    // 挂起即用真实 ask-response 唤醒（不再等 short 档 120s 超时）。
    const auto = startAskAutoAnswer(TEST_DIR, "u1", (ask) => ({
      selected_options: [ask.options[0] ?? "batch-u3-a"],
    }));
    let events: SSEEvent[];
    try {
      events = await collectSSEEvents(executeAgentFlow(input));
    } finally {
      auto.stop();
    }
    assert.ok(auto.answered.length >= 1, "ask_user 应挂起并被应答后同 turn 续跑");
    assert.equal(events.filter((e) => e.type === "done").length, 1, "全局只能有 1 个 done");

    // 注意：list_batches 是 silent 工具，不发 SSE tool_call_start（agent-flow.ts
    // SILENT_TOOLS 过滤）。序列断言必须读 turn trace 的 stream_part（与 V1/V4b 同款），
    // 不能只看 SSE；ask_user 非 silent，参数从 SSE 取。
    const doneEvent = events.find((e) => e.type === "done") as { trace_id?: string } | undefined;
    assert.ok(doneEvent?.trace_id, "done 应带 trace_id");
    const turnTrace = await readTraceLog(TEST_DIR, "u1", doneEvent.trace_id!);
    const names = turnTrace
      .filter((e) => e.event === "stream_part" && (e as { part_type?: unknown }).part_type === "tool-call")
      .map((e) => (e as { tool_name?: unknown }).tool_name);
    console.log("U3 tool sequence (trace):", names.join(" → "));
    assert.ok(names.includes("activate_skill"), "应先激活 batch Skill");
    assert.ok(names.includes("list_batches"), "应先列出批次再决策");
    assert.ok(names.includes("ask_user"), "多 running 必须 ask_user 消歧，不得静默单停");
    assert.ok(
      names.indexOf("list_batches") < names.indexOf("ask_user"),
      "应先 list 再 ask（不能盲问）",
    );
    const askStart = (events.filter((e) => e.type === "tool_call_start") as Array<{ tool_name?: unknown; args?: unknown }>)
      .find((e) => e.tool_name === "ask_user");
    assert.ok(askStart, "ask_user 应有 SSE 记录");
    const optionsText = JSON.stringify((askStart.args as { options?: unknown } | undefined)?.options ?? []);
    assert.ok(optionsText.includes("batch-u3-a") && optionsText.includes("batch-u3-b"),
      `ask_user 选项必须含两 batch_id，实际: ${optionsText}`);

    // 消歧前不得动任何批次：两批次仍 running（零状态变更）
    const svc = new TaskBatchService(TEST_DIR);
    assert.equal((await svc.readBatch("u1", "batch-u3-a")).status, "running");
    assert.equal((await svc.readBatch("u1", "batch-u3-b")).status, "running");
  });
});
