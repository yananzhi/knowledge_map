/**
 * recap-skill-flow.test.ts — C 第三 Skill 全链路 mock（TDD，0 token）。
 *
 * 证明平台化（C-大查表驱动）：run1 激活 recap → 委托 run2-recap →
 * 只读可调（search_nodes 成功）+ 写被拦（create_node rejected）→ 单 done。
 * batch+recap 双激活 → batch 优先（委托优先级 learning > batch > recap）。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { executeAgentFlow, type AgentFlowInput } from "./agent-flow.js";
import { createMockModel } from "./mock-llm.js";
import { ChatService } from "../services/chat-service.js";
import { TestContext } from "./test-context.js";
import { readTraceLog } from "./trace.js";
import { removeDirWithRetry } from "../_test-utils.js";
import type { SSEEvent } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), `data-test-recap-${process.pid}-${Date.now()}`);

function llmConfig() {
  return {
    protocol: "openai",
    provider: "mock",
    model: "mock-model",
    api_key: "test-key",
    base_url: "http://localhost",
  };
}

async function setupUser(userId: string): Promise<void> {
  const ctx = new TestContext(TEST_DIR);
  await ctx.initUser(userId, [{ id: "math", label: "数学" }]);
  const index = await ctx.chatService.readIndex(userId);
  if (!index.active_session_id) {
    await ctx.chatService.createSession(userId);
  }
}

async function collect(generator: AsyncGenerator<SSEEvent>): Promise<SSEEvent[]> {
  const events: SSEEvent[] = [];
  for await (const e of generator) events.push(e);
  return events;
}

function toolStarts(events: SSEEvent[]): string[] {
  return events.filter((e) => e.type === "tool_call_start")
    .map((e) => (e as { tool_name?: unknown }).tool_name as string);
}

/** tool_call_end 结果按 call_id 配对（start 顺序 ↔ end 结果）。 */
function endResultOf(
  events: SSEEvent[],
  toolName: string,
): Array<{ call_id: string; result?: unknown }> {
  const starts = (events.filter((e) => e.type === "tool_call_start") as Array<{ call_id: string; tool_name: string }>)
    .filter((e) => e.tool_name === toolName);
  const ends = new Map(
    (events.filter((e) => e.type === "tool_call_end") as Array<{ call_id: string; result: unknown }>)
      .map((e) => [e.call_id, e.result] as const),
  );
  return starts.map((s) => ({ call_id: s.call_id, result: ends.get(s.call_id) }));
}

describe("Recap skill flow (C)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("run1 激活 recap → run2 只读可调 + 写被拦（2 assistant + 单 done）", async () => {
    await setupUser("u1");
    const model = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "activate_skill", args: { skill: "recap", reason: "总结已学" } }] },
        { text: "已接单，转交执行轮" },
        { toolCalls: [{ toolName: "search_nodes", args: { label_contains: "数学" } }] },
        { toolCalls: [{ toolName: "create_node", args: { node_id: "sneaky", node_label: "偷建", parent_id: "math" } }] },
        { text: "总结完毕" },
      ],
    });
    const events = await collect(executeAgentFlow({
      userId: "u1", userMessage: "总结一下数学学了什么", dataDir: TEST_DIR,
      llmConfig: llmConfig(), modelOverride: model as never,
      skillBatch: true,
    } satisfies AgentFlowInput));
    const names = toolStarts(events);
    assert.ok(names.includes("activate_skill"), "应含 run1 的 activate_skill");
    // search_nodes 是 silent 工具（不发 SSE start/end，c2 同款）：走 turn trace 口径。
    // create_node 非 silent：SSE 可见，且 end 应为 rejected。
    assert.ok(names.includes("create_node"), "写尝试应发出（再被拦）");
    assert.equal(events.filter((e) => e.type === "done").length, 1, "全局只能有 1 个 done");

    const done = events.find((e) => e.type === "done") as { trace_id?: string } | undefined;
    assert.ok(done?.trace_id, "done 应带 trace_id");
    const trace = await readTraceLog(TEST_DIR, "u1", done.trace_id!);
    const traceCalls = trace
      .filter((e) => e.event === "stream_part" && (e as { part_type?: unknown }).part_type === "tool-call")
      .map((e) => (e as { tool_name?: unknown }).tool_name as string);
    assert.ok(traceCalls.includes("search_nodes"), "run2 只读工具可调（trace 口径）");
    assert.ok(traceCalls.includes("create_node"), "写尝试应进 trace");

    // 写拦截：create_node 有 skill_write_blocked，search_nodes 没有
    const blocked = trace
      .filter((e) => e.event === "skill_write_blocked")
      .map((e) => (e as { tool_name?: unknown }).tool_name as string);
    assert.ok(!blocked.includes("search_nodes"), "只读不得被拦");
    assert.ok(blocked.includes("create_node"), "recap run2 写操作一律被拦");

    // SSE end 口径复核（非 silent 才有 end）：create_node rejected
    const createEnds = endResultOf(events, "create_node");
    assert.ok(createEnds.length > 0, "应有 create_node 的 end");
    for (const r of createEnds) {
      assert.equal((r.result as { result?: unknown })?.result, "rejected", "recap run2 写操作一律被拒");
    }

    // run1+run2 各一条 assistant；委托经 recap
    const history = await new ChatService(TEST_DIR).readHistory("u1");
    assert.equal(history.filter((m) => m.role === "assistant").length, 2, "run1+run2 各一条 assistant");
    const continued = trace.find((e) => e.event === "skill_continue") as { skills?: unknown } | undefined;
    assert.deepEqual(continued?.skills, ["recap"], "应委托 recap run2");
  });

  it("batch+recap 双激活 → batch 优先（recap 不抢委托）", async () => {
    await setupUser("u1");
    const model = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "activate_skill", args: { skill: "recap", reason: "总结" } }] },
        { toolCalls: [{ toolName: "activate_skill", args: { skill: "batch", reason: "页面都要建好" } }] },
        { text: "已接单，转交执行轮" },
        // run2-batch：start_batch 存在即证明委托走了 batch（recap run2 无此工具）。
        // planner 纯文本无派发 → 后台 fast-fail（零子 agent，不烧时间）。
        { toolCalls: [{ toolName: "start_batch", args: { user_request: "批量探索" } }] },
        { text: "批量任务已在后台启动" },
      ],
    });
    const events = await collect(executeAgentFlow({
      userId: "u1", userMessage: "总结一下，页面都要建好", dataDir: TEST_DIR,
      llmConfig: llmConfig(), modelOverride: model as never,
      skillBatch: {
        plannerModelOverride: createMockModel({ text: "规划完毕（无派发）" }),
        subAgentModelOverride: createMockModel({ text: "report" }),
        // M8 测试隔离：关后台通知（生产恒开），防终态回推污染会话断言。
        skipTerminalFollowup: true,
        skipMilestones: true,
      },
    } satisfies AgentFlowInput));
    const names = toolStarts(events);
    assert.ok(names.includes("start_batch"), "双激活应委托 batch（start_batch 只在 batch run2 存在）");
    assert.equal(events.filter((e) => e.type === "done").length, 1, "全局只能有 1 个 done");
  });
});
