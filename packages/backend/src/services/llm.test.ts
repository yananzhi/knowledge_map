import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { generateText } from "ai";
import { createModel, buildOpencodeGoHeaders, getOpencodeSessionId } from "./llm/llm.js";
import { toMinimalAuxLlmConfig } from "./session-llm-resolver.js";

describe("LLM Service", () => {
  it("createModel returns a LanguageModelV1 instance (openai)", () => {
    const model = createModel({
      protocol: "openai",
      provider: "deepseek",
      model: "deepseek-v4-flash",
      api_key: "test-key",
      base_url: "https://api.deepseek.com",
    });
    assert.ok(model);
    assert.equal(typeof model.doGenerate, "function");
    assert.equal(typeof model.doStream, "function");
  });

  it("createModel 拒绝含非 Latin-1 字符的 api_key（与 list-models 共用 llm.ts guard）", () => {
    // 同一中文 key 在聊天链路也会被 SDK 拼进 header 炸出 undici ByteString 原错；
    // createModel 入口提前 fail-fast，给出与 list-models 一致的可操作错误。
    assert.throws(
      () =>
        createModel({
          protocol: "openai",
          provider: "deepseek",
          model: "deepseek-chat",
          api_key: "你abc",
          base_url: "https://api.deepseek.com",
        }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.ok(msg.includes("你"), `应指出问题字符，got: ${msg}`);
        assert.ok(msg.includes("第 1 个字符"), `位置应以 key 为基准 1-based，got: ${msg}`);
        assert.ok(!msg.includes("ByteString"), `不应泄漏 undici 内部术语，got: ${msg}`);
        return true;
      },
    );
  });

  it("createModel works with anthropic protocol", () => {
    const model = createModel({
      protocol: "anthropic",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      api_key: "test-key",
      base_url: "https://api.anthropic.com",
    });
    assert.ok(model);
    assert.equal(typeof model.doGenerate, "function");
    assert.equal(typeof model.doStream, "function");
  });

  it("createModel works with different base urls", () => {
    const model = createModel({
      protocol: "openai",
      provider: "openai",
      model: "gpt-4",
      api_key: "test-key",
      base_url: "https://api.openai.com/v1",
    });
    assert.ok(model);
  });

  it("createModel returns a google-protocol model (provider=google)", () => {
    const model = createModel({
      protocol: "google",
      provider: "gemini",
      model: "gemini-3.5-flash",
      api_key: "test-key",
      base_url: "https://generativelanguage.googleapis.com",
    }) as unknown as { provider: string };
    assert.ok(model);
    assert.equal(model.provider, "google");
    assert.equal(typeof model.doGenerate, "function");
    assert.equal(typeof model.doStream, "function");
  });

  it("createModel accepts proxy_url for google protocol without throwing", () => {
    const model = createModel({
      protocol: "google",
      provider: "gemini",
      model: "gemini-3.5-flash",
      api_key: "test-key",
      base_url: "https://generativelanguage.googleapis.com",
      proxy_url: "http://127.0.0.1:7890",
    });
    assert.ok(model);
  });

  const hasBrand = (model: unknown): boolean =>
    Boolean((model as Record<string, unknown> | null)?.["__kwProviderOptionsInjected"]);

  it("BUG: openai-responses + openai_store=false → model wraps provider-options decorator", () => {
    const model = createModel({
      protocol: "openai-responses",
      provider: "opengo",
      model: "muse-spark-1.2-contributor",
      api_key: "test-key",
      base_url: "https://opencode.ai/zen/go/v1",
      openai_store: false,
    });
    assert.equal(hasBrand(model), true, "openai_store=false 时必须注入 providerOptions 装饰器");
  });

  it("openai-responses 缺省 openai_store → 不包装(保持 SDK 默认行为)", () => {
    const model = createModel({
      protocol: "openai-responses",
      provider: "opengo",
      model: "muse-spark-1.2-contributor",
      api_key: "test-key",
      base_url: "https://opencode.ai/zen/go/v1",
    });
    assert.equal(hasBrand(model), false);
  });

  it("openai-responses + openai_store=true → 不包装(显式 true 等价 SDK 默认)", () => {
    const model = createModel({
      protocol: "openai-responses",
      provider: "opengo",
      model: "muse-spark-1.2-contributor",
      api_key: "test-key",
      base_url: "https://opencode.ai/zen/go/v1",
      openai_store: true,
    });
    assert.equal(hasBrand(model), false);
  });

  it("openai(chat completions) + openai_store=false → 不包装(本次仅 responses 协议消费)", () => {
    const model = createModel({
      protocol: "openai",
      provider: "opengo",
      model: "muse-spark-1.2-contributor",
      api_key: "test-key",
      base_url: "https://opencode.ai/zen/go/v1",
      openai_store: false,
    });
    assert.equal(hasBrand(model), false);
  });

  it("anthropic / google 协议 → 不包装", () => {    const anthropic = createModel({
      protocol: "anthropic",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      api_key: "test-key",
      base_url: "https://api.anthropic.com",
      openai_store: false,
    });
    const google = createModel({
      protocol: "google",
      provider: "gemini",
      model: "gemini-3.5-flash",
      api_key: "test-key",
      base_url: "https://generativelanguage.googleapis.com",
      openai_store: false,
    }) as unknown as { provider: string };
    assert.equal(hasBrand(anthropic), false);
    assert.equal(google.provider, "google");
  });

  it("BUG: opencode-go 须带 x-opencode-session 头（缺失会被网关 400 拒绝）", () => {
    const headers = buildOpencodeGoHeaders("opencode-go", "https://opencode.ai/zen/go/v1");
    assert.ok(headers?.["x-opencode-session"], "opencode-go 请求必须携带 x-opencode-session");
    assert.ok((headers?.["x-opencode-session"] ?? "").length >= 8, "session id 应为稳定非空串");
  });

  it("opencode-go session id 进程内稳定（便于网关路由与 prompt 缓存）", () => {
    assert.equal(getOpencodeSessionId(), getOpencodeSessionId());
  });

  it("opencode-go 判定兼容 base_url（含空格的 provider 名也命中）", () => {
    // DEV 配置里 provider 写的是 "open code go"，靠 base_url 兜底命中
    const headers = buildOpencodeGoHeaders("open code go", "https://opencode.ai/zen/go/v1");
    assert.ok(headers?.["x-opencode-session"]);
  });

  it("非 opencode-go 不加会话头（保持 SDK 默认行为）", () => {
    assert.equal(buildOpencodeGoHeaders("deepseek", "https://api.deepseek.com"), undefined);
    assert.equal(buildOpencodeGoHeaders("anthropic", "https://api.anthropic.com"), undefined);
  });

  it("thinking_effort 命中 catalog → 包装 decorator（deepseek 缺席默认 low 也注入）", () => {
    const explicit = createModel({
      protocol: "openai",
      provider: "opengo",
      model: "deepseek-v4.1-flash",
      api_key: "test-key",
      base_url: "https://opencode.ai/zen/go/v1",
      thinking_effort: "off",
    });
    assert.equal(hasBrand(explicit), true);
    const implicit = createModel({
      protocol: "openai",
      provider: "opengo",
      model: "deepseek-v4.1-flash",
      api_key: "test-key",
      base_url: "https://opencode.ai/zen/go/v1",
    });
    assert.equal(hasBrand(implicit), true, "缺席按 catalog 默认 low 注入");
  });

  it("thinking_effort 未命中 → 不包装（muse 缺席 omit / 未知模型）", () => {
    const museOmit = createModel({
      protocol: "openai-responses",
      provider: "opengo",
      model: "muse-spark-1.3-contributor",
      api_key: "test-key",
      base_url: "https://opencode.ai/zen/go/v1",
    });
    assert.equal(hasBrand(museOmit), false);
    const unknown = createModel({
      protocol: "openai",
      provider: "deepseek",
      model: "deepseek-chat",
      api_key: "test-key",
      base_url: "https://api.deepseek.com",
      thinking_effort: "low",
    });
    assert.equal(hasBrand(unknown), false, "未知模型忽略（保存时 zod 已拦）");
  });

  it("thinking_effort 与 openai_store=false 合并注入（一次 decorator 两种字段）", () => {
    const model = createModel({
      protocol: "openai-responses",
      provider: "opengo",
      model: "muse-spark-1.3-contributor",
      api_key: "test-key",
      base_url: "https://opencode.ai/zen/go/v1",
      openai_store: false,
      thinking_effort: "max",
    });
    assert.equal(hasBrand(model), true);
  });
});

describe("thinking_effort wire 字节（fetch stub 断言线上形态）", () => {
  async function captureWireBody(
    makeModel: () => Parameters<typeof generateText>[0]["model"],
    maxOutputTokens: number,
    stubJson: Record<string, unknown>,
  ): Promise<{ url: string; body: Record<string, unknown> }> {
    // 先换 stub 再 createModel：fetch 链在 createModel 时绑定默认 global fetch，
    // 建模之后再换 global 拦不到（createLoggingFetch 默认参数已求值）。
    const originalFetch = globalThis.fetch;
    let captured = "";
    let capturedUrl = "";
    globalThis.fetch = (async (input: unknown, init?: { body?: unknown }) => {
      capturedUrl = String(input);
      captured = String(init?.body ?? "");
      return new Response(JSON.stringify(stubJson), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    try {
      const model = makeModel();
      await generateText({ model, prompt: "hi", maxOutputTokens }).catch(() => {});
    } finally {
      globalThis.fetch = originalFetch;
    }
    return { url: capturedUrl, body: JSON.parse(captured) as Record<string, unknown> };
  }

  it("deepseek off → 线上只有 reasoning_effort:none，无 thinking 字段，上限走 max_tokens", async () => {
    const { url, body } = await captureWireBody(() => createModel({
      protocol: "openai",
      provider: "opengo",
      model: "deepseek-v4.1-flash",
      api_key: "test-key",
      base_url: "https://opencode.ai/zen/go/v1",
      thinking_effort: "off",
    }), 4096, {
      id: "c1",
      object: "chat.completion",
      created: 1,
      model: "deepseek-v4.1-flash",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
    assert.match(url, /\/chat\/completions$/);
    assert.equal(body.reasoning_effort, "none");
    assert.equal("thinking" in body, false);
    assert.equal(body.max_tokens, 4096);
  });

  it("deepseek xhigh → chat 线上 reasoning_effort:xhigh（SDK chat 上限，max 客户端抛错故 catalog 改挂 xhigh）", async () => {
    const { url, body } = await captureWireBody(() => createModel({
      protocol: "openai",
      provider: "opengo",
      model: "deepseek-v4.1-flash",
      api_key: "test-key",
      base_url: "https://opencode.ai/zen/go/v1",
      thinking_effort: "xhigh",
    }), 4096, {
      id: "c2",
      object: "chat.completion",
      created: 1,
      model: "deepseek-v4.1-flash",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
    assert.match(url, /\/chat\/completions$/);
    assert.equal(body.reasoning_effort, "xhigh");
    assert.equal("thinking" in body, false);
  });

  it("muse max → 线上是 reasoning:{effort} + max_output_tokens，无旧拼写", async () => {
    const { url, body } = await captureWireBody(() => createModel({
      protocol: "openai-responses",
      provider: "opengo",
      model: "muse-spark-1.3-contributor",
      api_key: "test-key",
      base_url: "https://opencode.ai/zen/go/v1",
      thinking_effort: "max",
    }), 4096, {
      id: "resp_1",
      object: "response",
      created_at: 1,
      model: "muse-spark-1.3-contributor",
      output: [],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    });
    assert.match(url, /\/responses$/);
    assert.deepEqual(body.reasoning, { effort: "max" });
    assert.equal(body.max_output_tokens, 4096);
    assert.equal("reasoning_effort" in body, false);
    assert.equal("thinking" in body, false);
    assert.equal("max_tokens" in body, false);
  });

  it("muse 缺席 → 线上无 reasoning 对象（omit）", async () => {
    const { body } = await captureWireBody(() => createModel({
      protocol: "openai-responses",
      provider: "opengo",
      model: "muse-spark-1.3-contributor",
      api_key: "test-key",
      base_url: "https://opencode.ai/zen/go/v1",
    }), 4096, {
      id: "resp_2",
      object: "response",
      created_at: 1,
      model: "muse-spark-1.3-contributor",
      output: [],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    });
    assert.equal("reasoning" in body, false);
    assert.equal(body.max_output_tokens, 4096);
  });

  it("辅助调用强制最低档：max 经 helper → 线上 none（端到端）", async () => {
    const aux = toMinimalAuxLlmConfig({
      protocol: "openai" as const,
      provider: "opengo",
      model: "deepseek-v4.1-flash",
      api_key: "test-key",
      base_url: "https://opencode.ai/zen/go/v1",
      thinking_effort: "xhigh" as const,
    });
    assert.equal(aux.thinking_effort, "off");
    const { body } = await captureWireBody(() => createModel(aux), 4096, {
      id: "c-aux",
      object: "chat.completion",
      created: 1,
      model: "deepseek-v4.1-flash",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
    assert.equal(body.reasoning_effort, "none");
  });
});
