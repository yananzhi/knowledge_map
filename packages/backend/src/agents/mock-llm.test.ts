import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { streamText } from "ai";
import { createMockModel } from "./mock-llm.js";

describe("createMockModel", () => {
  it("returns text-only stream", async () => {
    const model = createMockModel({ text: "你好！我是学习伙伴" });
    const result = streamText({
      model: model as any,
      prompt: "你好",
    });

    let fullText = "";
    for await (const chunk of result.textStream) {
      fullText += chunk;
    }

    assert.equal(fullText, "你好！我是学习伙伴");
    const finishReason = await result.finishReason;
    assert.equal(finishReason, "stop");
  });

  it("returns tool calls", async () => {
    const model = createMockModel({
      text: "好的，我来帮你创建分数节点",
      toolCalls: [{ toolName: "create_node", args: { node_id: "math-fraction", node_label: "分数", parent_id: "math" } }],
    });

    const result = streamText({
      model: model as any,
      prompt: "我想学分数",
      tools: {
        create_node: {
          description: "test",
          parameters: { type: "object", properties: {} },
          execute: async () => ({ success: true, result: "success" }),
        },
      },
    });

    for await (const _ of result.textStream) { /* consume */ }

    const toolCalls = await result.toolCalls;
    assert.equal(toolCalls.length, 1);
    assert.equal(toolCalls[0].toolName, "create_node");
    // AI SDK parses tool input from JSON string
    const input = typeof toolCalls[0].input === "string"
      ? JSON.parse(toolCalls[0].input)
      : toolCalls[0].input;
    assert.deepEqual(input, { node_id: "math-fraction", node_label: "分数", parent_id: "math" });
  });

  it("applies an async replay transform to dynamic tool arguments", async () => {
    const model = createMockModel({
      toolCalls: [{ toolName: "query_batch", args: { batch_id: "batch-recorded" } }],
    }, {
      transformToolCalls: async (calls) => calls.map((call) => ({
        ...call,
        args: { ...call.args, batch_id: "batch-current" },
      })),
    });
    const result = streamText({
      model: model as any,
      prompt: "query",
      tools: {
        query_batch: {
          description: "test",
          parameters: { type: "object", properties: { batch_id: { type: "string" } } },
          execute: async (input) => input,
        },
      },
    });

    for await (const _ of result.textStream) { /* consume */ }
    const calls = await result.toolCalls;
    const input = typeof calls[0].input === "string" ? JSON.parse(calls[0].input) : calls[0].input;
    assert.deepEqual(input, { batch_id: "batch-current" });
  });

  it("preserves a recorded stop reason even when the response includes a tool call", async () => {
    const model = createMockModel({
      toolCalls: [{ toolName: "finish", args: {} }],
      finishReason: "stop",
      strictReplay: true,
    });
    const result = streamText({
      model: model as any,
      prompt: "finish",
      tools: {
        finish: {
          description: "test",
          parameters: { type: "object", properties: {} },
          execute: async () => "done",
        },
      },
    });

    for await (const _ of result.textStream) { /* consume */ }
    assert.equal(await result.finishReason, "stop");
    assert.equal((await result.steps).length, 1, "a recorded stop must not trigger an unrecorded follow-up round");
  });

  it("throws on error response", async () => {
    const model = createMockModel({
      error: { type: "rate_limit", message: "429 Too Many Requests" },
    });

    const result = streamText({
      model: model as any,
      prompt: "test",
    });

    // AI SDK may throw NoOutputGeneratedError or RetryError depending on retry config
    let threw = false;
    try {
      for await (const _ of result.textStream) { /* consume */ }
      // If we get here, check finishReason for error
      const reason = await result.finishReason;
      if (reason === "error") threw = true;
    } catch {
      threw = true;
    }
    assert.ok(threw, "Expected error from mock LLM but stream completed normally");
  });

  it("returns empty text for text-only with no content", async () => {
    const model = createMockModel({});
    const result = streamText({
      model: model as any,
      prompt: "test",
    });

    let fullText = "";
    for await (const chunk of result.textStream) {
      fullText += chunk;
    }

    assert.equal(fullText, "");
  });

  it("strict replay rejects model calls beyond the recorded transcript", async () => {
    const model = createMockModel({ multiRound: [{ text: "第一个响应" }], strictReplay: true });
    const first = streamText({ model: model as any, prompt: "first" });
    let firstText = "";
    for await (const chunk of first.textStream) firstText += chunk;
    assert.equal(firstText, "第一个响应");

    const extra = streamText({ model: model as any, prompt: "unrecorded" });
    for await (const _chunk of extra.textStream) { /* consume */ }
    await assert.rejects(() => extra.finishReason, /No output generated/, "unrecorded calls must fail closed instead of returning an empty response");
  });

  it("handles multiple tool calls", async () => {
    const model = createMockModel({
      toolCalls: [
        { toolName: "create_node", args: { node_id: "math-fraction", node_label: "分数", parent_id: "math" } },
        { toolName: "record_progress", args: { action: "start_learn", node_id: "math-fraction" } },
      ],
    });

    const result = streamText({
      model: model as any,
      prompt: "test",
      tools: {
        create_node: {
          description: "test",
          parameters: { type: "object", properties: {} },
          execute: async () => ({ success: true }),
        },
        record_progress: {
          description: "test",
          parameters: { type: "object", properties: {} },
          execute: async () => ({ success: true }),
        },
      },
    });

    for await (const _ of result.textStream) { /* consume */ }

    const toolCalls = await result.toolCalls;
    assert.equal(toolCalls.length, 2);
    assert.equal(toolCalls[0].toolName, "create_node");
    assert.equal(toolCalls[1].toolName, "record_progress");
  });
});
