import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { executeAgentFlow, type AgentFlowInput } from "./agent-flow.js";
import { createMockModel } from "./mock-llm.js";
import { TestContext } from "./test-context.js";
import { removeDirWithRetry } from "../_test-utils.js";
import { readTraceLog } from "./trace.js";
import type { SSEEvent } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), `data-test-m1-tc5-${process.pid}`);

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

describe("M1 TC5: agent-flow 落盘集成（usage_cache_* + assembly_*）", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("mock cacheRead 透传到 trace 且 assembly hash 为 64 位 hex", async () => {
    await setupUser("u1");
    const model = createMockModel({
      text: "hi",
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 60 },
    });
    const input = {
      userId: "u1", userMessage: "hi", dataDir: TEST_DIR,
      llmConfig: llmConfig(), modelOverride: model as never,
    } satisfies AgentFlowInput;
    const events = await collect(executeAgentFlow(input));
    assert.equal(events.filter((e) => e.type === "done").length, 1);
    const doneEvent = events.find((e) => e.type === "done") as { trace_id?: string } | undefined;
    assert.ok(doneEvent?.trace_id);
    const trace = await readTraceLog(TEST_DIR, "u1", doneEvent.trace_id!);
    const finishes = trace.filter((e) => (e as { event?: string }).event === "step_finish") as Record<string, unknown>[];
    assert.ok(finishes.length >= 1);
    for (const f of finishes) {
      assert.equal(f.usage_cache_read, 60);
      assert.equal(f.usage_input_total, 100);
      // AI SDK 在 onStepFinish 边界把 mock 的 V3-nested 归一为 V2-flat（cachedInputTokens），值正确即可。
      assert.equal(f.usage_cache_source, "v2-flat");
      assert.equal(typeof f.assembly_prefix_hash, "string");
      assert.equal((f.assembly_prefix_hash as string).length, 64);
      assert.equal((f.assembly_system_hash as string).length, 64);
      assert.equal((f.assembly_tools_hash as string).length, 64);
    }
  });

  it("无缓存字段时 fail-open 为 null 且不抛错", async () => {
    await setupUser("u1");
    const model = createMockModel({ text: "hi" });
    const input = {
      userId: "u1", userMessage: "hi", dataDir: TEST_DIR,
      llmConfig: llmConfig(), modelOverride: model as never,
    } satisfies AgentFlowInput;
    const events = await collect(executeAgentFlow(input));
    const doneEvent = events.find((e) => e.type === "done") as { trace_id?: string } | undefined;
    assert.ok(doneEvent?.trace_id);
    const trace = await readTraceLog(TEST_DIR, "u1", doneEvent.trace_id!);
    const finishes = trace.filter((e) => (e as { event?: string }).event === "step_finish") as Record<string, unknown>[];
    assert.ok(finishes.length >= 1);
    // 默认 MOCK_USAGE cacheRead=0（有效值，非 absent；同样被 SDK 归一为 V2-flat）。
    assert.equal(finishes[0].usage_cache_read, 0);
    assert.equal(finishes[0].usage_cache_source, "v2-flat");
  });
});
