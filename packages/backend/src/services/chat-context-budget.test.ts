import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { jsonSchema, type ToolSet } from "ai";
import { z } from "zod";
import { assessChatContextBudget, estimateToolSchemas } from "./chat-context-budget.js";

describe("assessChatContextBudget", () => {
  it("fails closed when the model context window is unknown", () => {
    const result = assessChatContextBudget({ systemPrompt: "system", messages: [{ content: "hello" }], toolCount: 2, maxOutputTokens: 1000 });
    assert.equal(result.status, "unknown-window");
    assert.equal(result.contextWindowTokens, null);
    assert.equal(result.estimatedToolSchemaTokens, null);
    assert.equal(result.confidence, "low");
    assert.equal(result.complete, false);
    assert.ok(result.incompleteReasons.includes("unknown-window"));
  });

  it("classifies a small request below the soft limit", () => {
    const result = assessChatContextBudget({
      systemPrompt: "system", messages: [{ content: "hello" }], toolCount: 0,
      contextWindowTokens: 32_000, maxOutputTokens: 2_000,
    });
    assert.equal(result.status, "below-soft-limit");
    assert.equal(result.safetyReserveTokens, 1_600);
    assert.equal(result.inputLimitTokens, 28_400);
    assert.equal(result.softLimitTokens, 22_720);
    assert.equal(result.estimatedToolSchemaTokens, 0);
    assert.equal(result.complete, true);
  });

  it("counts image presence but does not pretend to know image token cost", () => {
    const result = assessChatContextBudget({
      systemPrompt: "system", messages: [{ content: [{ type: "text", text: "look" }, { type: "image" }] }],
      toolCount: 1, serializedToolSchema: JSON.stringify([{ name: "read", description: "read page", inputSchema: { type: "object" } }]),
      contextWindowTokens: 32_000, maxOutputTokens: 2_000,
    });
    assert.equal(result.knownImageParts, 1);
    assert.ok((result.estimatedToolSchemaTokens ?? 0) > 0);
    assert.equal(result.status, "incomplete-estimate");
    assert.equal(result.complete, false);
    assert.ok(result.incompleteReasons.includes("unpriced-image-input"));
  });

  it("distinguishes soft pressure and hard-limit risk", () => {
    const near = assessChatContextBudget({ systemPrompt: "x".repeat(24_000), messages: [], toolCount: 0, contextWindowTokens: 32_000, maxOutputTokens: 2_000 });
    const hard = assessChatContextBudget({ systemPrompt: "x".repeat(30_000), messages: [], toolCount: 0, contextWindowTokens: 32_000, maxOutputTokens: 2_000 });
    assert.equal(near.status, "near-soft-limit");
    assert.equal(hard.status, "hard-limit-risk");
  });

  it("does not classify unpriced images or tool schemas below a reliable limit", () => {
    for (const extra of [
      { messages: [{ content: [{ type: "image" }] }], toolCount: 0 },
      { messages: [{ content: "hello" }], toolCount: 1 },
    ]) {
      const result = assessChatContextBudget({ systemPrompt: "system", contextWindowTokens: 32_000, maxOutputTokens: 2_000, ...extra });
      assert.equal(result.status, "incomplete-estimate");
    }
  });

  it("counts UTF-8 bytes conservatively instead of dividing character count", () => {
    const result = assessChatContextBudget({ systemPrompt: "中文😀".repeat(100), messages: [], toolCount: 0, contextWindowTokens: 32_000, maxOutputTokens: 2_000 });
    assert.ok(result.estimatedTextTokens >= Buffer.byteLength("中文😀".repeat(100), "utf8"));
  });

  it("uses inclusive soft and hard boundaries against the available input budget", () => {
    const base = { systemPrompt: "", messages: [], toolCount: 0, contextWindowTokens: 32_000, maxOutputTokens: 2_000 };
    const empty = assessChatContextBudget(base);
    assert.ok(empty.softLimitTokens !== null && empty.inputLimitTokens !== null);
    for (const [limit, below, at] of [
      [empty.softLimitTokens, "below-soft-limit", "near-soft-limit"],
      [empty.inputLimitTokens, "near-soft-limit", "hard-limit-risk"],
    ] as const) {
      const atLimit = limit - empty.estimatedInputTokens;
      assert.equal(assessChatContextBudget({ ...base, systemPrompt: "x".repeat(atLimit - 1) }).status, below);
      const result = assessChatContextBudget({ ...base, systemPrompt: "x".repeat(atLimit) });
      assert.equal(result.status, at);
      assert.equal(result.estimatedInputTokens, limit);
    }
  });

  it("includes request, role and per-message wrapping even with empty text", () => {
    const base = { systemPrompt: "", toolCount: 0, contextWindowTokens: 32_000, maxOutputTokens: 2_000 };
    const empty = assessChatContextBudget({ ...base, messages: [] });
    const withMessage = assessChatContextBudget({ ...base, messages: [{ role: "assistant", content: "" }] });
    const longRole = assessChatContextBudget({ ...base, messages: [{ role: "assistant-long-role", content: "" }] });
    assert.ok(empty.estimatedInputTokens > 0);
    assert.ok(withMessage.estimatedInputTokens > empty.estimatedInputTokens);
    assert.ok(longRole.estimatedInputTokens > withMessage.estimatedInputTokens);
  });

  it("rejects invalid windows, reserves and tool counts", () => {
    const base = { systemPrompt: "", messages: [], toolCount: 0, contextWindowTokens: 32_000, maxOutputTokens: 2_000 };
    for (const contextWindowTokens of [0, -1, NaN, Infinity, 1.5]) {
      assert.equal(assessChatContextBudget({ ...base, contextWindowTokens }).status, "unknown-window");
    }
    for (const maxOutputTokens of [0, -1, NaN, Infinity, 1.5, 32_000, 30_400]) {
      const result = assessChatContextBudget({ ...base, maxOutputTokens });
      assert.equal(result.complete, false);
      assert.equal(result.status, "incomplete-estimate");
      assert.equal(result.inputLimitTokens, null);
      assert.ok(result.incompleteReasons.includes("invalid-output-reserve"));
    }
    for (const toolCount of [-1, NaN, 1.5]) {
      assert.equal(assessChatContextBudget({ ...base, toolCount }).complete, false);
    }
    assert.equal(assessChatContextBudget({ ...base, contextWindowTokens: 4_096, maxOutputTokens: 1_000 }).safetyReserveTokens, 1_024);
  });

  it("rejects unknown content parts and legacy unconverted SDK tool objects", () => {
    const base = { systemPrompt: "", contextWindowTokens: 32_000, maxOutputTokens: 2_000 };
    assert.equal(assessChatContextBudget({ ...base, messages: [{ content: [{ type: "file" }] }], toolCount: 0 }).complete, false);
    assert.equal(assessChatContextBudget({ ...base, messages: [], toolCount: 1, toolSchema: { execute: () => "ok" } }).complete, false);
  });
});

describe("estimateToolSchemas", () => {
  it("converts Zod definitions into JSON Schema without reading execute or metadata", async () => {
    const tools: ToolSet = { read: {
      description: "读取页面",
      inputSchema: z.object({ node_id: z.string().describe("合法节点"), limit: z.number().optional() }),
      get execute(): never { throw new Error("execute must not be read"); },
      get metadata(): never { throw new Error("metadata must not be read"); },
    } };
    const estimate = await estimateToolSchemas(tools);
    assert.equal(estimate.toolCount, 1);
    assert.deepEqual(estimate.incompleteReasons, []);
    assert.ok(estimate.serializedToolSchema?.includes('"type":"object"'));
    assert.ok(estimate.serializedToolSchema?.includes('"node_id"'));
    assert.ok(estimate.serializedToolSchema?.includes('"合法节点"'));
    assert.ok(!estimate.serializedToolSchema?.includes('"execute"'));
    assert.ok(!estimate.serializedToolSchema?.includes('"_def"'));
    const result = assessChatContextBudget({ systemPrompt: "", messages: [], contextWindowTokens: 32_000, maxOutputTokens: 2_000, ...estimate });
    assert.equal(result.complete, true);
    assert.ok((result.estimatedToolSchemaTokens ?? 0) >= Buffer.byteLength(estimate.serializedToolSchema ?? "", "utf8"));
  });

  it("resolves lazy and asynchronous SDK JSON schemas", async () => {
    const result = await estimateToolSchemas({ read: {
      inputSchema: () => jsonSchema(async () => ({ type: "object", properties: { text: { type: "string" } } })),
    } });
    assert.deepEqual(result.incompleteReasons, []);
    assert.ok(result.serializedToolSchema?.includes('"text":{"type":"string"}'));
  });

  it("reports failed conversion without emitting a partial schema estimate", async () => {
    const result = await estimateToolSchemas({
      good: { inputSchema: z.object({}) },
      bad: { inputSchema: () => { throw new Error("conversion failed"); } },
    });
    assert.equal(result.toolCount, 2);
    assert.equal(result.serializedToolSchema, undefined);
    assert.deepEqual(result.incompleteReasons, ["tool-schema-conversion-failed:bad"]);
  });

  it("reports cyclic JSON schemas and provider-defined tool costs as incomplete", async () => {
    const cyclic: { type: "object"; properties: Record<string, object> } = { type: "object", properties: {} };
    cyclic.properties.self = cyclic;
    const cyclicResult = await estimateToolSchemas({ cyclic: { inputSchema: jsonSchema(cyclic) } });
    assert.deepEqual(cyclicResult.incompleteReasons, ["tool-schema-serialization-failed"]);
    const providerResult = await estimateToolSchemas({ search: { type: "provider", id: "vendor.search", args: {}, inputSchema: z.object({}) } });
    assert.deepEqual(providerResult.incompleteReasons, ["provider-defined-tool:search"]);
    assert.equal(providerResult.serializedToolSchema, undefined);
  });

  it("estimates an omitted tool set as empty", async () => {
    assert.deepEqual(await estimateToolSchemas(), { toolCount: 0, serializedToolSchema: "[]", incompleteReasons: [] });
  });
});
