import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildSubAgentLlmConfig } from "./subagent-llm-config.js";
import { createModel } from "../../services/llm/llm.js";

/**
 * BUG: 子代理 effectiveLlmConfig 白名单截断，丢 proxy_url/openai_store/thinking，
 * 导致 opencode-go（新加坡出口代理）场景下子代理直连被地理封锁：
 * "子代理执行失败: This model is not available in your country."
 * 主 Agent 用完整 llmConfig 所以正常，只有 explore_html/review_page（当时名 review_animation）/plan_intro_page 失败。
 */
describe("buildSubAgentLlmConfig（子代理 LLM 配置透传）", () => {
  it("保留 proxy_url（核心回归：新加坡出口代理）", () => {
    const out = buildSubAgentLlmConfig({
      protocol: "openai-responses",
      provider: "open code go",
      model: "muse-spark-1.3-contributor",
      api_key: "sk-test",
      base_url: "https://opencode.ai/zen/go/v1",
      proxy_url: "http://127.0.0.1:18889",
    });
    assert.equal(out.proxy_url, "http://127.0.0.1:18889");
  });

  it("保留 openai-responses 协议 + openai_store=false（无状态中转）", () => {
    const out = buildSubAgentLlmConfig({
      protocol: "openai-responses",
      provider: "open code go",
      model: "muse-spark-1.3-contributor",
      api_key: "sk-test",
      base_url: "https://opencode.ai/zen/go/v1",
      proxy_url: "http://127.0.0.1:18889",
      openai_store: false,
    });
    assert.equal(out.protocol, "openai-responses");
    assert.equal(out.openai_store, false);
  });

  it("保留 thinking_mode/thinking_budget/max_tokens", () => {
    const out = buildSubAgentLlmConfig({
      protocol: "anthropic",
      provider: "test",
      model: "m",
      api_key: "k",
      base_url: "https://example.com",
      max_tokens: 100000,
      thinking_mode: "disabled",
      thinking_budget: 10000,
    });
    assert.equal(out.max_tokens, 100000);
    assert.equal(out.thinking_mode, "disabled");
    assert.equal(out.thinking_budget, 10000);
  });

  it("缺省 protocol 回退 openai（与旧行为一致）", () => {
    const out = buildSubAgentLlmConfig({
      provider: "test",
      model: "m",
      api_key: "k",
      base_url: "https://example.com",
    });
    assert.equal(out.protocol, "openai");
  });

  it("DEV 真实形状：透传结果可直接 createModel（openai-responses + 代理 + 无状态）", () => {
    const out = buildSubAgentLlmConfig({
      protocol: "openai-responses",
      provider: "open code go",
      model: "muse-spark-1.3-contributor",
      api_key: "sk-test",
      base_url: "https://opencode.ai/zen/go/v1",
      proxy_url: "http://127.0.0.1:18889",
      openai_store: false,
    });
    const model = createModel(out);
    assert.ok(model);
    assert.equal(typeof model.doStream, "function");
  });

  // --- vision 透传（2026-10-05 视觉审核：critic 的能力声明不能在白名单里丢掉） ---

  it("保留 vision=true（视觉审核子代理的能力前提）", () => {
    const out = buildSubAgentLlmConfig({
      protocol: "openai",
      provider: "opencode-go",
      model: "deepseek-v4.1-flash",
      api_key: "sk-test",
      base_url: "https://opencode.ai/zen/go/v1",
      vision: true,
    });
    assert.equal(out.vision, true);
  });

  it("保留 vision=false（显式不支持图片，不能当成缺席）", () => {
    const out = buildSubAgentLlmConfig({
      protocol: "openai",
      provider: "deepseek",
      model: "deepseek-chat",
      api_key: "sk-test",
      base_url: "https://api.deepseek.com",
      vision: false,
    });
    assert.equal(out.vision, false, "false 与 undefined 语义不同（显式拒绝 vs 未知）");
  });

  it("vision 缺席 → undefined（不是 false）", () => {
    const out = buildSubAgentLlmConfig({ protocol: "openai", model: "m", api_key: "k", base_url: "https://e.com" });
    assert.equal(out.vision, undefined);
  });

  it("vision 非 boolean → 丢弃为 undefined（与其它字段同款类型防御）", () => {
    for (const bad of ["true", "yes", 1, 0, null, {}]) {
      const out = buildSubAgentLlmConfig({ vision: bad });
      assert.equal(out.vision, undefined, `非法值 ${JSON.stringify(bad)} 应被丢弃`);
    }
  });

  it("加 vision 不破坏既有字段透传（白名单回归：proxy_url/openai_store/thinking 全在）", () => {
    const out = buildSubAgentLlmConfig({
      protocol: "openai-responses",
      provider: "open code go",
      model: "muse-spark-1.3-contributor",
      api_key: "sk-test",
      base_url: "https://opencode.ai/zen/go/v1",
      proxy_url: "http://127.0.0.1:18889",
      openai_store: false,
      thinking_mode: "disabled",
      thinking_budget: 8192,
      max_tokens: 100000,
      vision: true,
    });
    assert.equal(out.proxy_url, "http://127.0.0.1:18889");
    assert.equal(out.openai_store, false);
    assert.equal(out.thinking_mode, "disabled");
    assert.equal(out.thinking_budget, 8192);
    assert.equal(out.max_tokens, 100000);
    assert.equal(out.vision, true);
  });

  it("保留 thinking_effort（7 档全透传）", () => {
    for (const lv of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
      const out = buildSubAgentLlmConfig({
        protocol: "openai",
        model: "deepseek-v4.1-flash",
        api_key: "k",
        base_url: "https://e.com",
        thinking_effort: lv,
      });
      assert.equal(out.thinking_effort, lv);
    }
  });

  it("thinking_effort 非法值 → undefined（与 vision 同款类型防御）", () => {
    for (const bad of ["none", "NONE", "ultra", "", 1, null, {}]) {
      const out = buildSubAgentLlmConfig({ thinking_effort: bad });
      assert.equal(out.thinking_effort, undefined, `非法值 ${JSON.stringify(bad)} 应被丢弃`);
    }
  });

  it("thinking_effort 缺席 → undefined（消费时按 catalog 默认）", () => {
    const out = buildSubAgentLlmConfig({ protocol: "openai", model: "m", api_key: "k", base_url: "https://e.com" });
    assert.equal(out.thinking_effort, undefined);
  });
});
