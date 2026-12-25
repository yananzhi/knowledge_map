import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { generateText } from "ai";
import { createModel, type LLMConfig } from "./llm.js";
import { generateCompactionSummary } from "../chat-compaction-summary.js";
import { prepareCompaction } from "../chat-compaction.js";
import { ChatMessageSchema } from "@knowledge-world/shared";

const base: LLMConfig = { protocol: "openai", provider: "test", model: "deepseek-v4.1-flash", api_key: "test", base_url: "https://example.invalid/v1", thinking_effort: "high" };

describe("bounded model transport retries", () => {
  for (const protocol of ["openai", "openai-responses", "anthropic", "google"] as const) {
    it(`sends exactly one ${protocol} request with an explicit zero retry budget`, async () => {
      const fetchMock = mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ error: { message: "unavailable", code: 503, type: "api_error" } }), { status: 503, headers: { "content-type": "application/json" } }));
      try {
        const model = createModel({ ...base, protocol, model: protocol === "google" ? "gemini-3.5-flash" : base.model }, undefined, { retryMaxAttempts: 0 });
        await assert.rejects(generateText({ model, prompt: "hello", maxRetries: 0 }));
        assert.equal(fetchMock.mock.callCount(), 1);
      } finally {
        fetchMock.mock.restore();
      }
    });
  }

  it("summary helper selects the minimum known thinking effort and disables transport retries", async () => {
    const messages = Array.from({ length: 3 }, (_, index) => ["user", "assistant"].map((role) => ChatMessageSchema.parse({ id: `${role}${index}`, role, content: "context ".repeat(80), ts: "2026-12-25T00:00:00.000Z" }))).flat();
    const bodies: Record<string, unknown>[] = [];
    const fetchMock = mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
      assert.equal(typeof init?.body, "string");
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ error: { message: "unavailable", type: "api_error" } }), { status: 503, headers: { "content-type": "application/json" } });
    });
    try {
      await assert.rejects(generateCompactionSummary(base, prepareCompaction(messages)!));
      assert.equal(fetchMock.mock.callCount(), 1);
      assert.equal(bodies[0]?.reasoning_effort, "none");
      assert.equal(bodies[0]?.tools, undefined);
      assert.equal(bodies[0]?.max_tokens, 2_048);
    } finally {
      fetchMock.mock.restore();
    }
  });

  for (const [protocol, model] of [["google", "gemini-3.5-flash"], ["anthropic", "claude-sonnet-4-6"]] as const) {
    it(`bounds inherited high thinking in ${protocol} summary requests`, async () => {
      const messages = Array.from({ length: 3 }, (_, index) => ["user", "assistant"].map((role) => ChatMessageSchema.parse({ id: `${role}${index}`, role, content: "context ".repeat(80), ts: "2026-12-25T00:00:00.000Z" }))).flat();
      const bodies: Record<string, unknown>[] = [];
      const fetchMock = mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(JSON.stringify({ error: { message: "unavailable", code: 503, type: "api_error" } }), { status: 503, headers: { "content-type": "application/json" } });
      });
      try {
        await assert.rejects(generateCompactionSummary({ ...base, protocol, model, thinking_mode: "enabled", thinking_budget: 32_000 }, prepareCompaction(messages)!));
        assert.equal(fetchMock.mock.callCount(), 1);
        const body = bodies[0]!;
        if (protocol === "google") {
          assert.deepEqual(body.generationConfig, { maxOutputTokens: 2048, thinkingConfig: { includeThoughts: false, thinkingLevel: "LOW" } });
        } else {
          assert.equal(body.max_tokens, 2048);
          assert.equal(body.thinking, undefined);
          assert.deepEqual(body.output_config, { effort: "low" });
        }
      } finally {
        fetchMock.mock.restore();
      }
    });
  }

  for (const [model, thinking] of [
    ["gemini-2.5-flash", { includeThoughts: false, thinkingBudget: 0 }],
    ["gemini-2.5-pro", { includeThoughts: false, thinkingBudget: 128 }],
    ["unknown-gemini-model", { includeThoughts: false }],
  ] as const) {
    it(`uses compatible auxiliary thinking controls for ${model}`, async () => {
      const bodies: Record<string, unknown>[] = [];
      const fetchMock = mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(JSON.stringify({ error: { code: 503, message: "unavailable" } }), { status: 503, headers: { "content-type": "application/json" } });
      });
      try {
        await assert.rejects(generateText({ model: createModel({ ...base, protocol: "google", model, thinking_mode: "enabled", thinking_budget: 32_000 }, undefined, { retryMaxAttempts: 0, auxiliaryLowThinking: true }), prompt: "summarize", maxOutputTokens: 2048, maxRetries: 0 }));
        assert.deepEqual(bodies[0]?.generationConfig, { maxOutputTokens: 2048, thinkingConfig: thinking });
        assert.equal(fetchMock.mock.callCount(), 1);
      } finally {
        fetchMock.mock.restore();
      }
    });
  }

  it("does not send model-specific Anthropic effort controls to an unknown model", async () => {
    const messages = Array.from({ length: 3 }, (_, index) => ["user", "assistant"].map((role) => ChatMessageSchema.parse({ id: `${role}${index}`, role, content: "context ".repeat(80), ts: "2026-12-25T00:00:00.000Z" }))).flat();
    const bodies: Record<string, unknown>[] = [];
    const fetchMock = mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ error: { type: "api_error", message: "unavailable" } }), { status: 503, headers: { "content-type": "application/json" } });
    });
    try {
      await assert.rejects(generateCompactionSummary({ ...base, protocol: "anthropic", model: "unknown-claude", thinking_mode: "enabled", thinking_budget: 32_000 }, prepareCompaction(messages)!));
      assert.equal(bodies[0]?.thinking, undefined);
      assert.equal(bodies[0]?.output_config, undefined);
      assert.equal(bodies[0]?.max_tokens, 2048);
      assert.equal(fetchMock.mock.callCount(), 1);
    } finally {
      fetchMock.mock.restore();
    }
  });
});
