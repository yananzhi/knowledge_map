import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { LanguageModelV3StreamPart, LanguageModelV3Message, LanguageModelV3Prompt } from "@ai-sdk/provider";
import {
  createGoogleLanguageModel,
  buildGeminiContents,
  mapGeminiFinishReason,
  resolveThinkingConfig,
  type GoogleGenaiClientLike,
  type GoogleLanguageModelOptions,
} from "./llm-google.js";

// --- Test helpers ---

interface GeminiChunk {
  candidates?: Array<{
    content?: { role?: string; parts?: Array<Record<string, unknown>> };
    finishReason?: string;
  }>;
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
}

type ClientCall = { model: string; contents: unknown; config?: unknown };

function makeFakeClient(chunks: GeminiChunk[]): GoogleGenaiClientLike & { calls: ClientCall[] } {
  const calls: ClientCall[] = [];
  return {
    calls,
    models: {
      async *generateContentStream(params: { model: string; contents: unknown; config?: unknown }) {
        calls.push({ model: params.model, contents: params.contents, config: params.config });
        for (const chunk of chunks) yield chunk;
      },
      async generateContent(params: { model: string; contents: unknown; config?: unknown }) {
        calls.push({ model: params.model, contents: params.contents, config: params.config });
        return chunks.length > 0 ? { ...chunks[chunks.length - 1] } : { candidates: [], usageMetadata: {} };
      },
    },
  };
}

const BASE_OPTIONS: GoogleLanguageModelOptions = {
  apiKey: "test-key",
  model: "gemini-3.5-flash",
};

function singleTextChunk(text: string, usage: GeminiChunk["usageMetadata"] = {}): GeminiChunk {
  return {
    candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, ...usage },
  };
}

function collectParts(stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> {
  return (async () => {
    const parts: LanguageModelV3StreamPart[] = [];
    const reader = stream.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
    }
    return parts;
  })();
}

function textPrompt(text: string): LanguageModelV3Prompt {
  return [{ role: "user", content: [{ type: "text", text }] }];
}

const cfg = (call: ClientCall): Record<string, unknown> =>
  call.config === undefined ? {} : (call.config as Record<string, unknown>);

const genConfig = (call: ClientCall): Record<string, unknown> =>
  (cfg(call) as { generationConfig?: Record<string, unknown> }).generationConfig ?? {};

// --- Tests ---

describe("createGoogleLanguageModel", () => {
  it("returns a LanguageModelV3 with provider=google and modelId from options", () => {
    const client = makeFakeClient([singleTextChunk("hi")]);
    const model = createGoogleLanguageModel({ ...BASE_OPTIONS, model: "gemini-3.5-flash" }, client);
    assert.equal(model.specificationVersion, "v3");
    assert.equal(model.provider, "google");
    assert.equal(model.modelId, "gemini-3.5-flash");
    assert.equal(typeof model.doGenerate, "function");
    assert.equal(typeof model.doStream, "function");
  });
});

describe("doStream text mapping", () => {
  it("emits stream-start → text-start → text-delta(s) → text-end → finish", async () => {
    const client = makeFakeClient([singleTextChunk("hel"), singleTextChunk("lo")]);
    const model = createGoogleLanguageModel(BASE_OPTIONS, client);
    const result = await model.doStream({ prompt: textPrompt("count to 2") });
    const parts = await collectParts(result.stream);
    const types = parts.map((p) => p.type);
    assert.deepEqual(types, ["stream-start", "text-start", "text-delta", "text-delta", "text-end", "finish"]);
    const deltas = parts.filter((p): p is { type: "text-delta"; delta: string } => p.type === "text-delta");
    assert.equal(deltas[0].delta, "hel");
    assert.equal(deltas[1].delta, "lo");
  });

  it("text-delta ids are consistent with text-start id", async () => {
    const client = makeFakeClient([singleTextChunk("x")]);
    const model = createGoogleLanguageModel(BASE_OPTIONS, client);
    const result = await model.doStream({ prompt: textPrompt("hi") });
    const parts = await collectParts(result.stream);
    const start = parts.find((p) => p.type === "text-start") as { type: "text-start"; id: string };
    const delta = parts.find((p) => p.type === "text-delta") as { type: "text-delta"; id: string };
    assert.equal(delta.id, start.id);
  });

  it("empty response (no candidates) finishes with stop and no text-start", async () => {
    const client = makeFakeClient([{ usageMetadata: { promptTokenCount: 3 } }]);
    const model = createGoogleLanguageModel(BASE_OPTIONS, client);
    const result = await model.doStream({ prompt: textPrompt("hi") });
    const parts = await collectParts(result.stream);
    const types = parts.map((p) => p.type);
    assert.ok(!types.includes("text-start"));
    const finish = parts.find((p) => p.type === "finish") as { type: "finish"; finishReason: { unified: string } };
    assert.equal(finish.finishReason.unified, "stop");
  });
});

describe("doStream tool-call mapping + thoughtSignature cache", () => {
  it("emits tool-call part and feeds the cache for the next turn", async () => {
    const signature = "Ab4Xbase64sig";
    const client = makeFakeClient([
      {
        candidates: [{
          content: { role: "model", parts: [{ functionCall: { name: "get_temperature", args: { city: "北京" } }, thoughtSignature: signature }, { text: "" }] },
          finishReason: "TOOL_CALLS",
        }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 6, thoughtsTokenCount: 4 },
      },
      singleTextChunk("北京现在是 25°C"),
    ]);
    const model = createGoogleLanguageModel(BASE_OPTIONS, client);
    const modelNamespace = model as unknown as { thoughtSignatures?: Map<string, string> };

    // Turn 0: stream the tool call
    const firstResult = await model.doStream({ prompt: textPrompt("北京温度?") });
    const firstParts = await collectParts(firstResult.stream);
    const toolCall = firstParts.find((p) => p.type === "tool-call") as { type: "tool-call"; toolCallId: string; toolName: string; input: string };
    assert.ok(toolCall, "should emit a tool-call part");
    assert.equal(toolCall.toolName, "get_temperature");
    assert.deepEqual(JSON.parse(toolCall.input), { city: "北京" });
    assert.equal(modelNamespace.thoughtSignatures?.get(toolCall.toolCallId), signature, "cache should hold signature");

    // Turn 1: feed assistant tool-call + user functionResponse back
    const secondPrompt: LanguageModelV3Prompt = [
      { role: "user", content: [{ type: "text", text: "北京温度?" }] },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: toolCall.toolCallId, toolName: "get_temperature", input: { city: "北京" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: toolCall.toolCallId, toolName: "get_temperature", output: { type: "text", value: "25°C" } }] },
    ];
    await model.doStream({ prompt: secondPrompt });
    const call = client.calls[1];
    const contents = call.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    const modelMsg = contents.find((c) => c.role === "model");
    const fc = modelMsg?.parts.find((p) => "functionCall" in p) as
      { functionCall: { name: string; thoughtSignature?: string }; thoughtSignature?: string } | undefined;
    assert.ok(fc, "rebuild should include a model functionCall");
    assert.ok("thoughtSignature" in fc, "thoughtSignature must be refilled from cache (Part-level sibling)");
    assert.equal(fc.thoughtSignature, signature);
    assert.equal(fc.functionCall.thoughtSignature, undefined, "must not be nested inside functionCall (stripped on the wire)");
  });

  it("cache miss degrades to functionCall only (no thoughtSignature)", async () => {
    const client = makeFakeClient([
      singleTextChunk("result"),
    ]);
    const model = createGoogleLanguageModel(BASE_OPTIONS, client);
    const secondPrompt: LanguageModelV3Prompt = [
      { role: "user", content: [{ type: "text", text: "q" }] },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "unknown-call", toolName: "get_temp", input: { city: "X" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "unknown-call", toolName: "get_temp", output: { type: "text", value: "1" } }] },
    ];
    await model.doStream({ prompt: secondPrompt });
    const contents = client.calls[0].contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    const modelMsg = contents.find((c) => c.role === "model");
    const fc = modelMsg?.parts.find((p) => "functionCall" in p) as Record<string, unknown> | undefined;
    assert.ok(fc);
    assert.ok(!("thoughtSignature" in fc), "no signature anywhere when cache misses");
  });

  it("parallel tool results are grouped into a single user content (Gemini convention)", async () => {
    const client = makeFakeClient([singleTextChunk("ok")]);
    const model = createGoogleLanguageModel(BASE_OPTIONS, client);
    const prompt: LanguageModelV3Prompt = [
      { role: "user", content: [{ type: "text", text: "q" }] },
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "a", toolName: "f_a", input: {} },
          { type: "tool-call", toolCallId: "b", toolName: "f_b", input: {} },
        ],
      },
      {
        role: "tool",
        content: [
          { type: "tool-result", toolCallId: "a", toolName: "f_a", output: { type: "json", value: { ok: true } } },
          { type: "tool-result", toolCallId: "b", toolName: "f_b", output: { type: "text", value: "done" } },
        ],
      },
    ];
    await model.doStream({ prompt });
    const contents = client.calls[0].contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    const userMsgs = contents.filter((c) => c.role === "user");
    // Last user message should bundle BOTH functionResponses into one content
    const lastUser = userMsgs[userMsgs.length - 1];
    assert.equal(lastUser.parts.length, 2, "both parallel tool results should be in one user content");
    assert.ok(lastUser.parts.every((p) => "functionResponse" in p));
  });
});

describe("doStream finish reason mapping", () => {
  const cases: Array<[string, string]> = [
    ["STOP", "stop"],
    ["MAX_TOKENS", "length"],
    ["SAFETY", "content-filter"],
    ["RECITATION", "content-filter"],
    ["BLOCKLIST", "content-filter"],
    ["TOOL_CALLS", "tool-calls"],
    ["OTHER", "other"],
    [undefined, "other"],
  ];
  for (const [raw, expected] of cases) {
    it(`maps ${raw ?? "undefined"} → ${expected}`, async () => {
      const client = makeFakeClient([{
        candidates: [{ content: { role: "model", parts: [{ text: "x" }] }, finishReason: raw }],
        usageMetadata: {},
      }]);
      const model = createGoogleLanguageModel(BASE_OPTIONS, client);
      const result = await model.doStream({ prompt: textPrompt("q") });
      const parts = await collectParts(result.stream);
      const finish = parts.find((p) => p.type === "finish") as { type: "finish"; finishReason: { unified: string; raw?: string } };
      assert.equal(finish.finishReason.unified, expected);
      assert.equal(finish.finishReason.raw, raw);
    });
  }
});

describe("doStream usage mapping", () => {
  it("maps promptTokenCount / candidatesTokenCount into inputTokens/outputTokens + raw", async () => {
    const client = makeFakeClient([singleTextChunk("hi", { promptTokenCount: 14, candidatesTokenCount: 5, thoughtsTokenCount: 119 })]);
    const model = createGoogleLanguageModel(BASE_OPTIONS, client);
    const result = await model.doStream({ prompt: textPrompt("count to 3") });
    const parts = await collectParts(result.stream);
    const finish = parts.find((p) => p.type === "finish") as { type: "finish"; usage: { inputTokens: { total: number }; outputTokens: { total: number }; raw?: unknown } };
    assert.equal(finish.usage.inputTokens.total, 14);
    assert.equal(finish.usage.outputTokens.total, 5);
    assert.equal(finish.usage.outputTokens.reasoning, 119);
    assert.ok(finish.usage.raw, "raw usage must be preserved");
  });
});

describe("doStream mid-stream error", () => {
  it("emits error part and finish with finishReason=error", async () => {
    const throwChunks: GeminiChunk[] = [
      singleTextChunk("start"),
    ];
    const client = {
      calls: [] as ClientCall[],
      models: {
        async *generateContentStream(params: { model: string; contents: unknown; config?: unknown }) {
          client.calls.push({ model: params.model, contents: params.contents, config: params.config });
          for (const chunk of throwChunks) yield chunk;
          throw new Error("boom mid-stream");
        },
        async generateContent() { throw new Error("not used"); },
      },
    };
    const model = createGoogleLanguageModel(BASE_OPTIONS, client);
    const result = await model.doStream({ prompt: textPrompt("q") });
    const parts = await collectParts(result.stream);
    const errorPart = parts.find((p) => p.type === "error") as { type: "error"; error: unknown };
    const finish = parts.find((p) => p.type === "finish") as { type: "finish"; finishReason: { unified: string } };
    assert.ok(errorPart, "should emit an error part");
    assert.equal((errorPart.error as Error).message, "boom mid-stream");
    assert.equal(finish.finishReason.unified, "error");
  });
});

describe("doGenerate aggregation", () => {
  it("aggregates text + tool calls + usage + finishReason into a single result", async () => {
    const client = makeFakeClient([
      {
        candidates: [{
          content: { role: "model", parts: [
            { text: "partial" },
            { functionCall: { name: "f", args: { x: 1 } }, thoughtSignature: "sig" },
          ] },
          finishReason: "TOOL_CALLS",
        }],
        usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 3 },
      },
    ]);
    const model = createGoogleLanguageModel(BASE_OPTIONS, client);
    const result = await model.doGenerate({ prompt: textPrompt("q") });
    assert.equal(result.content.length, 2);
    const texts = result.content.filter((c) => c.type === "text");
    assert.equal((texts[0] as { type: "text"; text: string }).text, "partial");
    const toolCalls = result.content.filter((c) => c.type === "tool-call");
    assert.equal((toolCalls[0] as { type: "tool-call"; toolName: string }).toolName, "f");
    assert.equal(result.finishReason.unified, "tool-calls");
    const usage = result.usage as { inputTokens: { total: number }; outputTokens: { total: number } };
    assert.equal(usage.inputTokens.total, 8);
    assert.equal(usage.outputTokens.total, 3);
  });
});

describe("buildGeminiContents", () => {
  it("maps system → systemInstruction, user/assistant text → contents", () => {
    const prompt: LanguageModelV3Prompt = [
      { role: "system", content: "你是助手" },
      { role: "user", content: [{ type: "text", text: "你好" }] },
      { role: "assistant", content: [{ type: "text", text: "你好！" }] },
    ];
    const { contents, systemInstruction } = buildGeminiContents(prompt, new Map());
    assert.equal(systemInstruction?.role, "user");
    const sysParts = (systemInstruction?.parts ?? []) as Array<{ text?: string }>;
    assert.equal(sysParts[0].text, "你是助手");
    assert.equal(contents[0].role, "user");
    assert.equal((contents[0].parts[0] as { text: string }).text, "你好");
    assert.equal(contents[1].role, "model");
    assert.equal((contents[1].parts[0] as { text: string }).text, "你好！");
  });

  it("skips empty assistant content (no parts)", () => {
    const prompt: LanguageModelV3Prompt = [
      { role: "user", content: [{ type: "text", text: "q" }] },
      { role: "assistant", content: [] },
    ];
    const { contents } = buildGeminiContents(prompt, new Map());
    assert.equal(contents.length, 1);
  });

  it("maps V3 image file part → inlineData beside text", () => {
    const prompt: LanguageModelV3Prompt = [
      {
        role: "user",
        content: [
          { type: "text", text: "看图" },
          { type: "file", data: new Uint8Array([137, 80, 78, 71]), mediaType: "image/png" },
        ],
      },
    ];
    const { contents } = buildGeminiContents(prompt, new Map());
    assert.equal(contents.length, 1);
    assert.equal(contents[0].role, "user");
    assert.equal((contents[0].parts[0] as { text: string }).text, "看图");
    assert.deepEqual(contents[0].parts[1], {
      inlineData: { mimeType: "image/png", data: Buffer.from([137, 80, 78, 71]).toString("base64") },
    });
  });
});

describe("resolveThinkingConfig", () => {
  it("disabled → includeThoughts false", () => {
    const tc = resolveThinkingConfig({ thinkingMode: "disabled" }, undefined);
    assert.deepEqual(tc, { includeThoughts: false });
  });

  it("enabled → includeThoughts true + budget", () => {
    const tc = resolveThinkingConfig({ thinkingMode: "enabled", thinkingBudget: 2048 }, undefined);
    assert.deepEqual(tc, { includeThoughts: true, thinkingBudget: 2048 });
  });

  it("auto/undefined → undefined (model default)", () => {
    assert.equal(resolveThinkingConfig({ thinkingMode: "auto" }, undefined), undefined);
    assert.equal(resolveThinkingConfig({}, undefined), undefined);
  });

  it("enabled without budget → default budget", () => {
    const tc = resolveThinkingConfig({ thinkingMode: "enabled" }, undefined);
    assert.equal(tc?.thinkingBudget, 10000);
  });

  it("providerOptions.anthropic.thinking disabled wins over auto config", () => {
    const providerOptions = { anthropic: { thinking: { type: "disabled" as const } } };
    const tc = resolveThinkingConfig({ thinkingMode: "auto" }, providerOptions);
    assert.deepEqual(tc, { includeThoughts: false });
  });

  it("providerOptions.anthropic.thinking enabled + budgetTokens", () => {
    const providerOptions = { anthropic: { thinking: { type: "enabled" as const, budgetTokens: 4096 } } };
    const tc = resolveThinkingConfig({ thinkingMode: "auto" }, providerOptions);
    assert.deepEqual(tc, { includeThoughts: true, thinkingBudget: 4096 });
  });

  it("providerOptions.google.thinking takes precedence over anthropic", () => {
    const providerOptions = {
      google: { thinking: { type: "disabled" as const } },
      anthropic: { thinking: { type: "enabled" as const, budgetTokens: 9999 } },
    };
    const tc = resolveThinkingConfig({ thinkingMode: "enabled", thinkingBudget: 1024 }, providerOptions);
    assert.deepEqual(tc, { includeThoughts: false });
  });

  it("explicit config disabled overrides providerOptions google enabled", () => {
    // config-level enabled/disabled is the stronger user intent; providerOptions only reinforces simple-task hints
    const providerOptions = { google: { thinking: { type: "enabled" as const, budgetTokens: 777 } } };
    const tc = resolveThinkingConfig({ thinkingMode: "disabled" }, providerOptions);
    assert.deepEqual(tc, { includeThoughts: false });
  });
});

describe("generationConfig mapping (via doStream call params)", () => {
  it("maxOutputTokens ≤ 65536 is sent; > 65536 is omitted (Gemini cap guard)", async () => {
    const client = makeFakeClient([singleTextChunk("ok")]);
    const model = createGoogleLanguageModel(BASE_OPTIONS, client);
    await model.doStream({ prompt: textPrompt("q"), maxOutputTokens: 4000 });
    assert.equal(genConfig(client.calls[0]).maxOutputTokens, 4000);

    const client2 = makeFakeClient([singleTextChunk("ok")]);
    const model2 = createGoogleLanguageModel(BASE_OPTIONS, client2);
    await model2.doStream({ prompt: textPrompt("q"), maxOutputTokens: 100000 });
    assert.ok(!("maxOutputTokens" in genConfig(client2.calls[0])), "over-cap maxOutputTokens must be omitted");
  });

  it("temperature/topP/topK/stopSequences pass through when defined", async () => {
    const client = makeFakeClient([singleTextChunk("ok")]);
    const model = createGoogleLanguageModel(BASE_OPTIONS, client);
    await model.doStream({
      prompt: textPrompt("q"),
      temperature: 0.7,
      topP: 0.9,
      topK: 40,
      stopSequences: ["STOP"],
    });
    const gc = genConfig(client.calls[0]);
    assert.equal(gc.temperature, 0.7);
    assert.equal(gc.topP, 0.9);
    assert.equal(gc.topK, 40);
    assert.deepEqual(gc.stopSequences, ["STOP"]);
  });

  it("undefined temperature/topP are not sent", async () => {
    const client = makeFakeClient([singleTextChunk("ok")]);
    const model = createGoogleLanguageModel(BASE_OPTIONS, client);
    await model.doStream({ prompt: textPrompt("q") });
    const gc = genConfig(client.calls[0]);
    assert.ok(!("temperature" in gc));
    assert.ok(!("topP" in gc));
  });

  it("tools → Gemini functionDeclarations with parametersJsonSchema", async () => {
    const client = makeFakeClient([singleTextChunk("ok")]);
    const model = createGoogleLanguageModel(BASE_OPTIONS, client);
    await model.doStream({
      prompt: textPrompt("q"),
      tools: [{
        type: "function" as const,
        name: "get_temp",
        description: "get temperature",
        inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
      }],
    });
    const tools = (cfg(client.calls[0]) as { tools?: Array<{ functionDeclarations: Array<{ name: string; description: string; parametersJsonSchema: unknown }> }> }).tools;
    assert.ok(tools && tools.length === 1);
    const decl = tools[0].functionDeclarations[0];
    assert.equal(decl.name, "get_temp");
    assert.equal(decl.description, "get temperature");
    assert.ok(decl.parametersJsonSchema);
  });

  it("abortSignal is forwarded to the SDK config", async () => {
    const client = makeFakeClient([singleTextChunk("ok")]);
    const model = createGoogleLanguageModel(BASE_OPTIONS, client);
    const signal = AbortSignal.timeout(5000);
    await model.doStream({ prompt: textPrompt("q"), abortSignal: signal });
    const sent = cfg(client.calls[0]) as { abortSignal?: AbortSignal };
    assert.equal(sent.abortSignal, signal);
  });

  it("thinking_config lands in generationConfig when thinking disabled", async () => {
    const client = makeFakeClient([singleTextChunk("ok")]);
    const model = createGoogleLanguageModel({ ...BASE_OPTIONS, thinkingMode: "disabled" }, client);
    await model.doStream({ prompt: textPrompt("q") });
    const gc = genConfig(client.calls[0]);
    assert.deepEqual(gc.thinkingConfig, { includeThoughts: false });
  });
});

// --- include raw: the fake client must receive the model being used ---

describe("model id forwarding", () => {
  it("passes options.model into generateContentStream params", async () => {
    const client = makeFakeClient([singleTextChunk("ok")]);
    const model = createGoogleLanguageModel({ ...BASE_OPTIONS, model: "gemini-2.5-flash" }, client);
    await model.doStream({ prompt: textPrompt("q") });
    assert.equal(client.calls[0].model, "gemini-2.5-flash");
  });
});

// --- TDD-confirmed review: suspicion tests (boundary / error / type / state / race / consistency) ---

describe("review: thoughtSignature must land at Part level (wire-correct sibling of functionCall)", () => {
  // @google/genai's functionCallToMldev only serializes args/id/name — a field nested
  // inside functionCall.thoughtSignature is STRIPPED before hitting the wire. The Part-level
  // thoughtSignature IS serialized (partToMldev maps it). So the refill must be a sibling.
  it("rebuild places thoughtSignature as Part-level sibling, NOT nested inside functionCall", async () => {
    const signature = "Ab4XwireFormatSig";
    const client = makeFakeClient([singleTextChunk("ok")]);
    const model = createGoogleLanguageModel(BASE_OPTIONS, client);
    const prompt: LanguageModelV3Prompt = [
      { role: "user", content: [{ type: "text", text: "q" }] },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "S1", toolName: "get_temp", input: { city: "北京" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "S1", toolName: "get_temp", output: { type: "text", value: "25" } }] },
    ];
    // Pre-seed the cache so the refill path is exercised (as if the call was seen earlier).
    const ns = model as unknown as { thoughtSignatures?: Map<string, string> };
    ns.thoughtSignatures?.set("S1", signature);

    await model.doStream({ prompt });
    const contents = client.calls[0].contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    const modelMsg = contents.find((c) => c.role === "model");
    const fcPart = modelMsg?.parts.find((p) => "functionCall" in p) as
      { functionCall: { name: string; thoughtSignature?: string }; thoughtSignature?: string } | undefined;
    assert.ok(fcPart, "rebuild should include a model functionCall");
    assert.equal(fcPart.functionCall.thoughtSignature, undefined, "nested thoughtSignature is not serialized by the genai SDK");
    assert.equal(fcPart.thoughtSignature, signature, "Part-level thoughtSignature is the wire-correct location");
  });

  it("cache miss degrades without emitting a part-level thoughtSignature either", async () => {
    const client = makeFakeClient([singleTextChunk("ok")]);
    const model = createGoogleLanguageModel(BASE_OPTIONS, client);
    const prompt: LanguageModelV3Prompt = [
      { role: "user", content: [{ type: "text", text: "q" }] },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "S2", toolName: "get_temp", input: { city: "X" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "S2", toolName: "get_temp", output: { type: "text", value: "1" } }] },
    ];
    await model.doStream({ prompt });
    const contents = client.calls[0].contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    const modelMsg = contents.find((c) => c.role === "model");
    const fcPart = modelMsg?.parts.find((p) => "functionCall" in p) as Record<string, unknown> | undefined;
    assert.ok(fcPart);
    assert.ok(!("thoughtSignature" in fcPart), "no signature anywhere on cache miss");
  });
});

describe("review: rebuild must not drop stringified JSON tool-call input", () => {
  it("parses a JSON-string tool-call input into functionCall.args", () => {
    const prompt: LanguageModelV3Prompt = [
      { role: "user", content: [{ type: "text", text: "q" }] },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "T1", toolName: "get_temp", input: '{"city":"北京"}' }] },
    ];
    const { contents } = buildGeminiContents(prompt, new Map());
    const modelMsg = contents.find((c) => c.role === "model");
    const fc = modelMsg?.parts.find((p) => "functionCall" in p) as { functionCall: { args?: Record<string, unknown> } } | undefined;
    assert.ok(fc, "model functionCall part should exist");
    assert.deepEqual(fc.functionCall.args, { city: "北京" }, "stringified args must be parsed back, not dropped");
  });

  it("falls back to empty args when input is not an object and not parseable JSON", () => {
    const prompt: LanguageModelV3Prompt = [
      { role: "user", content: [{ type: "text", text: "q" }] },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "T2", toolName: "f", input: 42 }] },
    ];
    const { contents } = buildGeminiContents(prompt, new Map());
    const modelMsg = contents.find((c) => c.role === "model");
    const fc = modelMsg?.parts.find((p) => "functionCall" in p) as { functionCall: { args?: Record<string, unknown> } } | undefined;
    assert.deepEqual(fc?.functionCall.args, {}, "non-parseable input must degrade to empty args");
  });
});

describe("review: maxOutputTokens boundary is exact", () => {
  it("maxOutputTokens === 65536 is still sent (cap is a strict > gate)", async () => {
    const client = makeFakeClient([singleTextChunk("ok")]);
    const model = createGoogleLanguageModel(BASE_OPTIONS, client);
    await model.doStream({ prompt: textPrompt("q"), maxOutputTokens: 65536 });
    assert.equal(genConfig(client.calls[0]).maxOutputTokens, 65536);
  });
});

describe("review: missing finish-reason coverage in mapGeminiFinishReason contract", () => {
  const extraCases: Array<[string, string]> = [
    ["PROHIBITED_CONTENT", "content-filter"],
    ["SPII", "content-filter"],
  ];
  for (const [raw, expected] of extraCases) {
    it(`maps ${raw} → ${expected}`, () => {
      const mapped = mapGeminiFinishReason(raw);
      assert.equal(mapped.unified, expected);
      assert.equal(mapped.raw, raw);
    });
  }
});

describe("review: doStream must survive reader cancel() without an unhandled rejection", () => {
  it("does not throw an unhandled rejection when the consumer cancels mid-stream", async () => {
    const unhandled: Array<unknown> = [];
    const handler = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", handler);
    try {
      const chunks: GeminiChunk[] = [
        singleTextChunk("first"),
        singleTextChunk("second"),
      ];
      const client = makeFakeClient(chunks);
      const model = createGoogleLanguageModel(BASE_OPTIONS, client);
      const result = await model.doStream({ prompt: textPrompt("q") });
      const reader = result.stream.getReader();
      await reader.read();       // consume first chunk
      await reader.cancel();     // consumer aborts
      // Let the async pump continue (it would enqueue the second chunk + finish on a
      // closed stream). Give it several macrotask turns to surface any rejection.
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(unhandled.length, 0, "no unhandled rejection may escape the stream pump");
    } finally {
      process.off("unhandledRejection", handler);
    }
  });
});