import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { LLMConfig } from "../services/llm/llm.js";
import { createMockModel } from "./mock-llm.js";
import {
  buildNoteSummarySystemPrompt,
  buildNoteSummaryUserPrompt,
  generateNoteSummary,
  NOTE_SUMMARY_MODE_LABELS,
} from "./note-summary.js";

const MOCK_CONFIG: LLMConfig = {
  protocol: "openai",
  provider: "mock",
  model: "mock-model",
  api_key: "test-key",
  base_url: "http://127.0.0.1:1/v1",
};

describe("note summary prompts", () => {
  it("keeps the shared anti-process rules in every style", () => {
    for (const mode of ["detailed", "classic", "memory"] as const) {
      const prompt = buildNoteSummarySystemPrompt(mode);
      assert.match(prompt, /只整理知识内容/);
      assert.match(prompt, /思考与自言自语/);
      assert.match(prompt, /工具调用/);
      assert.match(prompt, /严禁写入/);
      assert.match(prompt, /不要原样抄录整段对话或整篇回答/);
      assert.match(prompt, /严格遵循标准 Markdown（GFM）语法/);
      assert.match(prompt, /列表每项单独一行/);
      assert.match(prompt, /必须成对闭合/);
      assert.match(prompt, /只输出 Markdown 正文/);
      assert.match(prompt, new RegExp(NOTE_SUMMARY_MODE_LABELS[mode]));
    }
  });

  it("defines three distinct depths with the memory style asking for bold + diagrams", () => {
    const detailed = buildNoteSummarySystemPrompt("detailed");
    const classic = buildNoteSummarySystemPrompt("classic");
    const memory = buildNoteSummarySystemPrompt("memory");

    assert.match(detailed, /定义、公式、关键推导/);
    assert.match(detailed, /例子/);
    assert.match(classic, /知识骨架/);
    assert.match(classic, /省略次要例子/);
    assert.match(memory, /极简/);
    assert.match(memory, /3–5 个/);
    assert.match(memory, /不超过经典总结的一半/);
    assert.match(memory, /\*\*加粗\*\*/);
    assert.match(memory, /图示|示意图/);
    assert.match(memory, /关系/);
    assert.notEqual(detailed, classic);
    assert.notEqual(classic, memory);
    assert.notEqual(detailed, memory);
  });

  it("builds the user prompt with note label, style, and source answer", () => {
    const prompt = buildNoteSummaryUserPrompt({
      mode: "memory",
      sourceText: "答案正文",
      noteLabel: "相对论",
    });
    assert.match(prompt, /目标笔记：《相对论》/);
    assert.match(prompt, /方便记忆总结/);
    assert.match(prompt, /<answer>\n答案正文\n<\/answer>/);
  });

  it("truncates very long source text with a marker", () => {
    const prompt = buildNoteSummaryUserPrompt({
      mode: "detailed",
      sourceText: "a".repeat(60_001),
    });
    assert.match(prompt, /原始回答过长，已截断/);
    assert.equal(prompt.includes("a".repeat(60_001)), false);
  });
});

describe("generateNoteSummary", () => {
  it("returns normalized markdown (strips an outer code fence) and disables thinking", async () => {
    let captured: Record<string, unknown> | null = null;
    const model = createMockModel({
      text: "```markdown\n## 经典结构\n\n**核心**：定义\n\n- 要点\n```",
      onCallOptions: (options) => { captured = options; },
    });
    const result = await generateNoteSummary({
      llmConfig: MOCK_CONFIG,
      mode: "classic",
      sourceText: "原文",
      modelOverride: model,
    });
    assert.equal(result.markdown, "## 经典结构\n\n**核心**：定义\n\n- 要点");
    assert.ok(captured);
    const options = captured as Record<string, unknown>;
    const promptMessages = options.prompt as Array<{ content?: string | Array<{ text?: string }> }> | undefined;
    const promptText = (promptMessages ?? [])
      .map((message) => typeof message.content === "string"
        ? message.content
        : (message.content ?? []).map((part) => part.text ?? "").join(""))
      .join("\n");
    assert.match(promptText, /本次风格：经典总结/);
    assert.match(promptText, /<answer>\n原文\n<\/answer>/);
    assert.ok((options.maxOutputTokens as number) >= 4096, "推理模型下限保护");
  });

  it("rejects empty source text and missing API key with clear messages", async () => {
    await assert.rejects(
      generateNoteSummary({ llmConfig: MOCK_CONFIG, mode: "detailed", sourceText: "   " }),
      /没有可总结的内容/,
    );
    await assert.rejects(
      generateNoteSummary({
        llmConfig: { ...MOCK_CONFIG, api_key: "" },
        mode: "detailed",
        sourceText: "正文",
      }),
      /API Key/,
    );
  });

  it("rejects an empty model response", async () => {
    const model = createMockModel({ text: "   " });
    await assert.rejects(
      generateNoteSummary({
        llmConfig: MOCK_CONFIG,
        mode: "memory",
        sourceText: "正文",
        modelOverride: model,
      }),
      /没有返回可写入的总结内容/,
    );
  });
});
