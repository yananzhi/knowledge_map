import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import { ChatService } from "./chat-service.js";
import { ConfigService } from "./config-service.js";
import { resolveSessionEffectiveLlm, llmRouteKey, toMinimalAuxLlmConfig } from "./session-llm-resolver.js";

const TEST_DIR = path.join(process.cwd(), "data-test-session-llm-resolver");
const USER = "u1";

describe("session-llm-resolver (P0-2)", () => {
  let chat: ChatService;
  let config: ConfigService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    chat = new ChatService(TEST_DIR);
    config = new ConfigService(TEST_DIR);
    await config.writeConfig(USER, {
      _version: 15, active_llm: "global-ds", privacyPolicyAccepted: false, language: "zh-CN",
      llms: { "global-ds": {
      protocol: "openai",
      provider: "opengo",
      model: "deepseek-v4.1-flash",
      api_key: "sk-global",
      base_url: "https://opencode.ai/zen/go/v1",
      thinking_effort: "low",
      vision: true,
      }, "sess-gpt": {
      protocol: "openai",
      provider: "opengo",
      model: "gpt-6-luna",
      api_key: "sk-sess",
      base_url: "https://opencode.ai/zen/go/v1",
      thinking_effort: "high",
      }},
    });
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("无会话 = 纯全局路径（含 vision 透出）", async () => {
    const r = await resolveSessionEffectiveLlm(config, chat, {
      configUserId: USER, chatUserId: USER,
    });
    assert.equal(r.llmName, "global-ds");
    assert.equal(r.config.model, "deepseek-v4.1-flash");
    assert.equal(r.config.api_key, "sk-global");
    assert.equal(r.config.thinking_effort, "low");
    assert.equal(r.config.vision, true);
    assert.equal(r.fromSession, false);
    assert.equal(r.routeKey, "openai://deepseek-v4.1-flash");
    assert.equal(r.staleOverride, undefined);
  });

  it("会话无覆盖 = 全局", async () => {
    const s = await chat.createSession(USER);
    const r = await resolveSessionEffectiveLlm(config, chat, {
      configUserId: USER, chatUserId: USER, sessionId: s.id,
    });
    assert.equal(r.llmName, "global-ds");
    assert.equal(r.fromSession, false);
  });

  it("会话 llm_name 命中 → 用会话配置 + 会话档位覆盖", async () => {
    const s = await chat.createSession(USER);
    await chat.setSessionModel(USER, s.id, { llm_name: "sess-gpt", thinking_effort: "max" });
    const r = await resolveSessionEffectiveLlm(config, chat, {
      configUserId: USER, chatUserId: USER, sessionId: s.id,
    });
    assert.equal(r.llmName, "sess-gpt");
    assert.equal(r.config.model, "gpt-6-luna");
    assert.equal(r.config.api_key, "sk-sess");
    // gpt-6-luna 不支持 max（chat 上限 xhigh）→ 非法会话档位回退配置自带 high
    assert.equal(r.config.thinking_effort, "high");
    assert.equal(r.fromSession, true);
    assert.equal(r.routeKey, "openai://gpt-6-luna");
  });

  it("会话档位合法时覆盖生效", async () => {
    const s = await chat.createSession(USER);
    await chat.setSessionModel(USER, s.id, { llm_name: "sess-gpt", thinking_effort: "xhigh" });
    const r = await resolveSessionEffectiveLlm(config, chat, {
      configUserId: USER, chatUserId: USER, sessionId: s.id,
    });
    assert.equal(r.config.thinking_effort, "xhigh");
  });

  it("仅档位覆盖（无 llm_name）→ 作用于全局配置", async () => {
    const s = await chat.createSession(USER);
    await chat.setSessionModel(USER, s.id, { thinking_effort: "high" });
    const r = await resolveSessionEffectiveLlm(config, chat, {
      configUserId: USER, chatUserId: USER, sessionId: s.id,
    });
    assert.equal(r.llmName, "global-ds");
    assert.equal(r.config.model, "deepseek-v4.1-flash");
    assert.equal(r.config.thinking_effort, "high");
    assert.equal(r.fromSession, true);
  });

  it("会话 llm_name 指向已删配置 → 回退全局 + staleOverride", async () => {
    const s = await chat.createSession(USER);
    await chat.setSessionModel(USER, s.id, { llm_name: "sess-gpt" });
    await config.deleteLLMConfig(USER, "sess-gpt");
    const r = await resolveSessionEffectiveLlm(config, chat, {
      configUserId: USER, chatUserId: USER, sessionId: s.id,
    });
    assert.equal(r.llmName, "global-ds");
    assert.equal(r.config.model, "deepseek-v4.1-flash");
    assert.equal(r.staleOverride, "sess-gpt");
  });

  it("setSessionModel：null 清除，归档/不存在返回 null", async () => {
    const s = await chat.createSession(USER);
    await chat.setSessionModel(USER, s.id, { llm_name: "sess-gpt", thinking_effort: "low" });
    let loaded = await chat.readSession(USER, s.id);
    assert.equal(loaded!.llm_name, "sess-gpt");
    assert.equal(loaded!.thinking_effort, "low");
    await chat.setSessionModel(USER, s.id, { llm_name: null });
    loaded = await chat.readSession(USER, s.id);
    assert.equal(loaded!.llm_name, undefined);
    assert.equal(loaded!.thinking_effort, "low");
    await chat.setSessionModel(USER, s.id, { thinking_effort: null });
    loaded = await chat.readSession(USER, s.id);
    assert.equal(loaded!.thinking_effort, undefined);
    assert.equal(await chat.setSessionModel(USER, s.id, { llm_name: "x" }).then(() => "x"), "x");
    assert.equal(await chat.setSessionModel(USER, "s_nope", { llm_name: "x" }), null);
    await chat.archiveSession(USER, s.id);
    assert.equal(await chat.setSessionModel(USER, s.id, { llm_name: "x" }), null);
  });

  it("llmRouteKey：归一化前缀，缺席回退 openai", () => {
    assert.equal(llmRouteKey("openai", "deepseek/deepseek-v4.1-flash"), "openai://deepseek-v4.1-flash");
    assert.equal(llmRouteKey("openai-responses", "muse-spark-1.3-contributor"), "openai-responses://muse-spark-1.3-contributor");
    assert.equal(llmRouteKey(undefined, undefined), "openai://");
  });

  it("toMinimalAuxLlmConfig：openai 系压到 levels[0]，其余原样", () => {
    // deepseek max → off（wire none，零思考）
    assert.deepEqual(
      toMinimalAuxLlmConfig({ protocol: "openai", model: "deepseek-v4.1-flash", thinking_effort: "xhigh" as const }),
      { protocol: "openai", model: "deepseek-v4.1-flash", thinking_effort: "off" },
    );
    // GPT max → off
    assert.equal(
      toMinimalAuxLlmConfig({ protocol: "openai-responses", model: "gpt-6.2-sol", thinking_effort: "max" as const }).thinking_effort,
      "off",
    );
    // muse 无 off → minimal
    assert.equal(
      toMinimalAuxLlmConfig({ protocol: "openai-responses", model: "muse-spark-1.3-contributor", thinking_effort: "max" as const }).thinking_effort,
      "minimal",
    );
    // 网关前缀写法同样命中
    assert.equal(
      toMinimalAuxLlmConfig({ protocol: "openai", model: "deepseek/deepseek-v4-pro", thinking_effort: "high" as const }).thinking_effort,
      "off",
    );
    // 非 catalog 模型：原样（无档位概念）
    const plain = { protocol: "openai", model: "deepseek-chat", thinking_effort: "high" as const };
    assert.deepEqual(toMinimalAuxLlmConfig(plain), plain);
    // anthropic 协议：原样（off 规则按模型分化，Phase 2 处理）
    const anth = { protocol: "anthropic", model: "deepseek-v4.1-flash", thinking_effort: "high" as const };
    assert.deepEqual(toMinimalAuxLlmConfig(anth), anth);
    // deepseek 缺席也压（默认 low 会想，off 更省）
    assert.equal(
      toMinimalAuxLlmConfig({ protocol: "openai", model: "deepseek-v4.1-flash" }).thinking_effort,
      "off",
    );
    // GPT/muse 缺席 + 默认 omit → 保持缺席（本来就不想，保留自主余地）
    const gptAbsent = { protocol: "openai", model: "gpt-6.2-sol" };
    assert.deepEqual(toMinimalAuxLlmConfig(gptAbsent), gptAbsent);
    const museAbsent = { protocol: "openai-responses", model: "muse-spark-1.3-contributor" };
    assert.deepEqual(toMinimalAuxLlmConfig(museAbsent), museAbsent);
  });
});
