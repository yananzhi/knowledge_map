import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { MockLanguageModelV3 } from "ai/test";
import { APICallError, type LanguageModelV3GenerateResult } from "@ai-sdk/provider";
import { ChatMessageSchema } from "@knowledge-world/shared";
import { prepareCompaction } from "./chat-compaction.js";
import { COMPACTION_OUTPUT_TOKENS, COMPACTION_TIMEOUT_MS, generateCompactionSummary } from "./chat-compaction-summary.js";
import type { LLMConfig } from "./llm/llm.js";

const config: LLMConfig = { protocol: "openai", provider: "test", model: "gpt-5.2", api_key: "test", base_url: "https://example.invalid/v1", thinking_effort: "high" };
const messages = Array.from({ length: 3 }, (_, index) => [
  ChatMessageSchema.parse({ id: `u${index}`, role: "user", content: "old user requirements ".repeat(30), ts: "2026-12-25T00:00:00.000Z" }),
  ChatMessageSchema.parse({ id: `a${index}`, role: "assistant", content: "confirmed reply ".repeat(30), ts: "2026-12-25T00:00:00.000Z" }),
]).flat();
const plan = prepareCompaction(messages)!;

function generated(reason: LanguageModelV3GenerateResult["finishReason"]["unified"] = "stop", text = "early facts"): LanguageModelV3GenerateResult {
  return {
    content: [{ type: "text", text }],
    finishReason: { unified: reason, raw: reason },
    usage: { inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 10, text: 10, reasoning: 0 } },
    warnings: [],
  };
}

describe("compaction summary generation", () => {
  it("generates once without tools and returns provider usage on stop", async () => {
    const model = new MockLanguageModelV3({ doGenerate: generated() });
    assert.deepEqual(await generateCompactionSummary(config, plan, { modelOverride: model }), { text: "early facts", inputTokens: 100, outputTokens: 10 });
    assert.equal(model.doGenerateCalls.length, 1);
    assert.equal(model.doGenerateCalls[0]?.maxOutputTokens, COMPACTION_OUTPUT_TOKENS);
    assert.deepEqual(model.doGenerateCalls[0]?.tools ?? [], []);
    assert.ok(model.doGenerateCalls[0]?.prompt.some((message) => message.role === "system"));
  });

  it("rejects truncated, errored and nonterminal responses", async () => {
    for (const reason of ["length", "error", "tool-calls", "content-filter", "other"] as const) {
      const model = new MockLanguageModelV3({ doGenerate: generated(reason) });
      await assert.rejects(generateCompactionSummary(config, plan, { modelOverride: model }), new RegExp(`compact-summary-incomplete:${reason}`));
      assert.equal(model.doGenerateCalls.length, 1);
    }
  });

  it("does not retry a retryable provider error", async () => {
    const model = new MockLanguageModelV3({ doGenerate: async () => {
      throw new APICallError({ message: "provider unavailable", url: "https://example.invalid", requestBodyValues: {}, statusCode: 503, isRetryable: true });
    } });
    await assert.rejects(generateCompactionSummary(config, plan, { modelOverride: model }), /provider unavailable/);
    assert.equal(model.doGenerateCalls.length, 1);
  });

  it("rejects an oversized summary input before calling a model with a known window", async () => {
    const model = new MockLanguageModelV3({ doGenerate: generated() });
    await assert.rejects(generateCompactionSummary({ ...config, context_window_tokens: 4_096 }, plan, { modelOverride: model }), /compact-summary-input-too-large/);
    assert.equal(model.doGenerateCalls.length, 0);
  });

  it("keeps manual summary generation compatible with an unknown or invalid window", async () => {
    for (const window of [undefined, 0, Number.NaN, -1]) {
      const model = new MockLanguageModelV3({ doGenerate: generated() });
      await generateCompactionSummary({ ...config, context_window_tokens: window }, plan, { modelOverride: model });
      assert.equal(model.doGenerateCalls.length, 1);
    }
  });

  it("does not start a model call after cancellation", async () => {
    const controller = new AbortController();
    controller.abort(new Error("user cancelled"));
    const model = new MockLanguageModelV3({ doGenerate: generated() });
    await assert.rejects(generateCompactionSummary(config, plan, { signal: controller.signal, modelOverride: model }), /user cancelled/);
    assert.equal(model.doGenerateCalls.length, 0);
  });

  it("rejects a late result cancelled immediately before the provider returns", async () => {
    const controller = new AbortController();
    const model = new MockLanguageModelV3({ doGenerate: async () => {
      controller.abort(new Error("cancel before publish"));
      return generated();
    } });
    await assert.rejects(generateCompactionSummary(config, plan, { signal: controller.signal, modelOverride: model }), /cancel before publish/);
  });

  it("ends the wait at timeout even when the model ignores its abort signal", async () => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const timeoutMock = mock.method(AbortSignal, "timeout", (duration: number) => {
      assert.equal(duration, COMPACTION_TIMEOUT_MS);
      return timeout(5);
    });
    let providerResolved = false;
    const model = new MockLanguageModelV3({ doGenerate: async () => {
      await delay(100);
      providerResolved = true;
      return generated();
    } });
    try {
      await assert.rejects(generateCompactionSummary(config, plan, { modelOverride: model }), { name: "TimeoutError" });
      assert.equal(providerResolved, false, "must not wait for an uncooperative provider");
    } finally {
      timeoutMock.mock.restore();
    }
  });
});
