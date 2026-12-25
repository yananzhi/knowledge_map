import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { assessChatContextBudget } from "./chat-context-budget.js";

describe("assessChatContextBudget", () => {
  it("fails closed when the model context window is unknown", () => {
    const result = assessChatContextBudget({ systemPrompt: "system", messages: [{ content: "hello" }], toolCount: 2, maxOutputTokens: 1000 });
    assert.equal(result.status, "unknown-window");
    assert.equal(result.contextWindowTokens, null);
    assert.equal(result.estimatedToolSchemaTokens, null);
    assert.equal(result.confidence, "low");
  });

  it("classifies a small request below the soft limit", () => {
    const result = assessChatContextBudget({
      systemPrompt: "system", messages: [{ content: "hello" }], toolCount: 0,
      contextWindowTokens: 32_000, maxOutputTokens: 2_000,
    });
    assert.equal(result.status, "below-soft-limit");
    assert.equal(result.softLimitTokens, 24_000);
    assert.equal(result.estimatedToolSchemaTokens, 0);
  });

  it("counts image presence but does not pretend to know image token cost", () => {
    const result = assessChatContextBudget({
      systemPrompt: "system", messages: [{ content: [{ type: "text", text: "look" }, { type: "image" }] }],
      toolCount: 1, contextWindowTokens: 32_000, maxOutputTokens: 2_000,
    });
    assert.equal(result.knownImageParts, 1);
    assert.equal(result.estimatedToolSchemaTokens, null);
    assert.equal(result.status, "below-soft-limit");
  });

  it("distinguishes soft pressure and hard-limit risk", () => {
    const near = assessChatContextBudget({ systemPrompt: "x".repeat(55_000), messages: [], toolCount: 0, contextWindowTokens: 32_000, maxOutputTokens: 2_000 });
    const hard = assessChatContextBudget({ systemPrompt: "x".repeat(130_000), messages: [], toolCount: 0, contextWindowTokens: 32_000, maxOutputTokens: 2_000 });
    assert.equal(near.status, "near-soft-limit");
    assert.equal(hard.status, "hard-limit-risk");
  });
});
