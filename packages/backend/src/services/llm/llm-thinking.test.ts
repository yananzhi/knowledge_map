import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildOpenAIThinkingProviderOptions } from "./llm-thinking.js";

describe("buildOpenAIThinkingProviderOptions", () => {
  it("deepseek 显式 off → reasoningEffort:none（无 thinking 字段）", () => {
    const out = buildOpenAIThinkingProviderOptions({
      protocol: "openai",
      model: "deepseek-v4.1-flash",
      thinking_effort: "off",
    });
    assert.deepEqual(out, { openai: { reasoningEffort: "none" } });
  });

  it("deepseek 显式档位原样透传（minimal/low/medium/high/xhigh）", () => {
    for (const lv of ["minimal", "low", "medium", "high", "xhigh"] as const) {
      const out = buildOpenAIThinkingProviderOptions({
        protocol: "openai",
        model: "deepseek-v4.1-flash",
        thinking_effort: lv,
      });
      assert.deepEqual(out, { openai: { reasoningEffort: lv } });
    }
  });

  it("deepseek 缺席 → catalog 默认 low（存量行为变更：无界→有界）", () => {
    const out = buildOpenAIThinkingProviderOptions({
      protocol: "openai",
      model: "deepseek-v4.1-flash",
    });
    assert.deepEqual(out, { openai: { reasoningEffort: "low" } });
  });

  it("deepseek 不带 forceReasoning（会触发 SDK max_tokens 改写）", () => {
    const out = buildOpenAIThinkingProviderOptions({
      protocol: "openai",
      model: "deepseek-v4.1-flash",
      thinking_effort: "high",
    });
    assert.ok(out && !("forceReasoning" in out.openai));
    assert.ok(out && !("systemMessageMode" in out.openai));
  });

  it("deepseek+max → 不注入（catalog 已摘，存量 max 由清洗层译为 xhigh）", () => {
    const out = buildOpenAIThinkingProviderOptions({
      protocol: "openai",
      model: "deepseek-v4.1-flash",
      thinking_effort: "max",
    });
    assert.equal(out, undefined);
  });

  it("P0-1: deepseek-v4-pro 与 flash 同 wire 语义（off→none，缺席→low）", () => {
    assert.deepEqual(
      buildOpenAIThinkingProviderOptions({ protocol: "openai", model: "deepseek-v4-pro", thinking_effort: "off" }),
      { openai: { reasoningEffort: "none" } },
    );
    assert.deepEqual(
      buildOpenAIThinkingProviderOptions({ protocol: "openai", model: "deepseek-v4-pro" }),
      { openai: { reasoningEffort: "low" } },
    );
    // 网关前缀写法同样注入（归一化）
    assert.deepEqual(
      buildOpenAIThinkingProviderOptions({ protocol: "openai", model: "deepseek/deepseek-v4-pro", thinking_effort: "high" }),
      { openai: { reasoningEffort: "high" } },
    );
    assert.equal(
      buildOpenAIThinkingProviderOptions({ protocol: "openai", model: "deepseek-v4-pro", thinking_effort: "max" }),
      undefined,
    );
  });

  it("GPT responses+max → 三件套带 max；chat+max → 不注入", () => {
    assert.deepEqual(
      buildOpenAIThinkingProviderOptions({ protocol: "openai-responses", model: "gpt-6.2-sol", thinking_effort: "max" }),
      { openai: { reasoningEffort: "max", forceReasoning: true, systemMessageMode: "system" } },
    );
    assert.equal(
      buildOpenAIThinkingProviderOptions({ protocol: "openai", model: "gpt-6.2-sol", thinking_effort: "max" }),
      undefined,
    );
  });

  it("P0-1: gpt-luna 缺席 omit 不注入，显式档位直传，off→none", () => {
    assert.equal(
      buildOpenAIThinkingProviderOptions({ protocol: "openai", model: "gpt-6-luna" }),
      undefined,
    );
    assert.deepEqual(
      buildOpenAIThinkingProviderOptions({ protocol: "openai", model: "gpt-6-luna", thinking_effort: "high" }),
      { openai: { reasoningEffort: "high" } },
    );
    assert.deepEqual(
      buildOpenAIThinkingProviderOptions({ protocol: "openai", model: "gpt-5.6-luna", thinking_effort: "off" }),
      { openai: { reasoningEffort: "none" } },
    );
  });

  it("muse 显式档位 → 三件套（effort + forceReasoning + system pin）", () => {
    const out = buildOpenAIThinkingProviderOptions({
      protocol: "openai-responses",
      model: "muse-spark-1.3-contributor",
      thinking_effort: "max",
    });
    assert.deepEqual(out, {
      openai: {
        reasoningEffort: "max",
        forceReasoning: true,
        systemMessageMode: "system",
      },
    });
  });

  it("muse 缺席 → omit 不注入（行为不变，默认即近似关闭）", () => {
    const out = buildOpenAIThinkingProviderOptions({
      protocol: "openai-responses",
      model: "muse-spark-1.3-contributor",
    });
    assert.equal(out, undefined);
  });

  it("muse+off → 不注入（网关对 none 400，保存时 zod 已拦）", () => {
    const out = buildOpenAIThinkingProviderOptions({
      protocol: "openai-responses",
      model: "muse-spark-1.3-contributor",
      thinking_effort: "off",
    });
    assert.equal(out, undefined);
  });

  it("未知模型 → 不注入", () => {
    const out = buildOpenAIThinkingProviderOptions({
      protocol: "openai",
      model: "deepseek-chat",
      thinking_effort: "low",
    });
    assert.equal(out, undefined);
  });

  it("非 openai 系协议 → 不注入（走 thinking_mode 那套）", () => {
    for (const protocol of ["anthropic", "google"]) {
      const out = buildOpenAIThinkingProviderOptions({
        protocol,
        model: "deepseek-v4.1-flash",
        thinking_effort: "low",
      });
      assert.equal(out, undefined);
    }
  });
});
