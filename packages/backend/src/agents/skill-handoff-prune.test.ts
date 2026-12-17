/**
 * skill-handoff-prune.test.ts — run内委托handoff剪枝（TDD）。
 *
 * run1 收尾按协议恒为纯 handoff prose；run2 看到它会鹦鹉学舌（"转交下一阶段"）然后零工具。
 * 修法：runN 发模型的消息里剔除 run1 的 assistant 文本（工具记录/用户消息保留；
 * 会话落盘不受影响）。断言经 mock onCallOptions 直取发模型的 prompt。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { executeAgentFlow, type AgentFlowInput } from "./agent-flow.js";
import { createMockModel } from "./mock-llm.js";
import { TestContext } from "./test-context.js";
import { removeDirWithRetry } from "../_test-utils.js";
import type { SSEEvent } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), `data-test-prune-${process.pid}-${Date.now()}`);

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

describe("C5-handoff prune", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("run2 发模型的 prompt 不含 run1 收尾文本，但含用户消息与会话落盘完整", async () => {
    await setupUser("u1");
    const seenPrompts: Array<Array<{ role?: unknown; content?: unknown }>> = [];
    const model = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "activate_skill", args: { skill: "batch", reason: "批量" } }] },
        { text: "RUN1HANDOFF-MARKER-转交执行轮" },
        { text: "run2 收尾" },
      ],
      onCallOptions: (opts) => {
        const prompt = (opts as { prompt?: Array<{ role?: unknown; content?: unknown }> }).prompt;
        if (Array.isArray(prompt)) seenPrompts.push(prompt);
      },
    });
    const events: SSEEvent[] = [];
    for await (const e of executeAgentFlow({
      userId: "u1", userMessage: "批量建两页", dataDir: TEST_DIR,
      llmConfig: llmConfig(), modelOverride: model as never,
      skillBatch: true,
    } satisfies AgentFlowInput)) {
      events.push(e);
    }
    assert.equal(events.filter((e) => e.type === "done").length, 1);
    // run1 首轮 prompt（2 条）→ run2 首轮 prompt：含用户消息，不含 MARKER
    assert.ok(seenPrompts.length >= 3, `应至少 3 次 doStream，实际 ${seenPrompts.length}`);
    const run2First = seenPrompts[2];
    // AI SDK v6 content 是对象数组（[{type:"text",text}…]），提文本后断言
    const textOf = (m: { content?: unknown }): string => {
      const c = m.content;
      if (typeof c === "string") return c;
      if (Array.isArray(c)) {
        return c.map((p) => (typeof p === "object" && p !== null && "text" in p ? String((p as { text: unknown }).text) : "")).join("");
      }
      return "";
    };
    const texts = run2First.map(textOf);
    assert.ok(texts.some((t) => t.includes("批量建两页")), "run2 应看到用户消息");
    assert.ok(!texts.some((t) => t.includes("RUN1HANDOFF-MARKER")), "run2 不得看到 run1 收尾文本");
    // 会话落盘完整（剪枝只影响发模型的 prompt，不影响持久化）
    const { ChatService } = await import("../services/chat-service.js");
    const history = await new ChatService(TEST_DIR).readHistory("u1");
    const allText = history.map((m) => m.content).join("\n");
    assert.ok(allText.includes("RUN1HANDOFF-MARKER"), "落盘须保留 run1 收尾");
    assert.ok(allText.includes("run2 收尾"), "落盘须保留 run2 收尾");
  });
});
