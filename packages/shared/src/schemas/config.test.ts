import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  LLMConfigSchema, LLMConfigFileSchema, LLM_CONFIG_FILE_FORMAT_VERSION, UserConfigSchema, ContentGenConfigSchema,
  LlmConnectionSchema, LlmConnectionFileSchema, LLM_CONNECTION_FILE_FORMAT_VERSION, upgradeLlmConnectionFile, connectionModel,
} from "./config.js";

describe("LLMConfigSchema", () => {
  it("should parse with defaults", () => {
    const config = LLMConfigSchema.parse({
      api_key: "sk-test",
    });
    assert.equal(config.protocol, "openai");
    assert.equal(config.provider, "deepseek");
    assert.equal(config.model, "deepseek-chat");
    assert.equal(config.base_url, "https://api.deepseek.com");
    assert.equal(config.api_key, "sk-test");
  });

  it("should parse anthropic protocol", () => {
    const config = LLMConfigSchema.parse({
      protocol: "anthropic",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      api_key: "sk-ant-test",
      base_url: "https://api.anthropic.com",
    });
    assert.equal(config.protocol, "anthropic");
    assert.equal(config.provider, "anthropic");
  });

  it("should parse google protocol", () => {
    const config = LLMConfigSchema.parse({
      protocol: "google",
      provider: "google",
      model: "gemini-3.5-flash",
      api_key: "google-test-key",
      base_url: "https://generativelanguage.googleapis.com",
    });
    assert.equal(config.protocol, "google");
    assert.equal(config.provider, "google");
    assert.equal(config.model, "gemini-3.5-flash");
  });

  it("should parse openai-responses protocol (Responses API)", () => {
    const config = LLMConfigSchema.parse({
      protocol: "openai-responses",
      provider: "muse",
      model: "muse-spark-1.2-contributor",
      api_key: "sk-test",
      base_url: "https://opencode.ai/zen/go/v1",
    });
    assert.equal(config.protocol, "openai-responses");
    assert.equal(config.provider, "muse");
    assert.equal(config.model, "muse-spark-1.2-contributor");
  });

  it("openai-responses accepts trailing /responses in base_url (defensive strip)", () => {
    const config = LLMConfigSchema.parse({
      protocol: "openai-responses",
      api_key: "sk-test",
      base_url: "https://opencode.ai/zen/go/v1/responses",
    });
    // schema 层保留原样，strip 逻辑在 createModel / list-models 层
    assert.equal(config.base_url, "https://opencode.ai/zen/go/v1/responses");
  });

  it("should reject invalid protocol", () => {
    assert.throws(() =>
      LLMConfigSchema.parse({
        protocol: "gemini",
        api_key: "sk-test",
      })
    );
  });

  it("should reject typo'd responses protocol (must be exact openai-responses)", () => {
    assert.throws(() =>
      LLMConfigSchema.parse({
        protocol: "openai-respones",
        api_key: "sk-test",
      })
    );
    assert.throws(() =>
      LLMConfigSchema.parse({
        protocol: "openai-responses-api",
        api_key: "sk-test",
      })
    );
  });

  it("proxy_url is optional (absent → undefined)", () => {
    const config = LLMConfigSchema.parse({ api_key: "sk-test" });
    assert.equal(config.proxy_url, undefined);
  });

  it("proxy_url present → kept as-is", () => {
    const config = LLMConfigSchema.parse({
      api_key: "sk-test",
      proxy_url: "http://127.0.0.1:18889",
    });
    assert.equal(config.proxy_url, "http://127.0.0.1:18889");
  });

  it("proxy_url works for openai / anthropic too (generic field)", () => {
    const openai = LLMConfigSchema.parse({ protocol: "openai", proxy_url: "http://localhost:8080" });
    const anthropic = LLMConfigSchema.parse({ protocol: "anthropic", proxy_url: "http://localhost:8081" });
    assert.equal(openai.proxy_url, "http://localhost:8080");
    assert.equal(anthropic.proxy_url, "http://localhost:8081");
  });

  it("BUG: openai_store 缺省 → undefined(旧配置兼容,SDK 默认行为不变)", () => {
    const config = LLMConfigSchema.parse({
      protocol: "openai-responses",
      api_key: "sk-test",
      base_url: "https://opencode.ai/zen/go/v1",
    });
    assert.equal(config.openai_store, undefined);
  });

  it("openai_store 接受 true / false", () => {
    assert.equal(LLMConfigSchema.parse({ openai_store: false }).openai_store, false);
    assert.equal(LLMConfigSchema.parse({ openai_store: true }).openai_store, true);
  });

  it("openai_store 拒绝非 boolean(string/number)", () => {
    assert.throws(() => LLMConfigSchema.parse({ openai_store: "false" }));
    assert.throws(() => LLMConfigSchema.parse({ openai_store: 0 }));
  });

  it("vision 缺省 → undefined(老配置兼容，放行带图发送)", () => {
    const config = LLMConfigSchema.parse({ protocol: "openai", api_key: "sk-test" });
    assert.equal(config.vision, undefined);
  });

  it("vision 接受 true / false", () => {
    assert.equal(LLMConfigSchema.parse({ vision: true }).vision, true);
    assert.equal(LLMConfigSchema.parse({ vision: false }).vision, false);
  });

  it("vision 拒绝非 boolean", () => {
    assert.throws(() => LLMConfigSchema.parse({ vision: "yes" }));
  });

  it(".kw-llm.json 导出文件 round-trip 携带 openai_store", () => {
    const result = LLMConfigFileSchema.parse({
      _format: "kw-llm-config",
      _version: LLM_CONFIG_FILE_FORMAT_VERSION,
      name: "muse-responses",
      config: {
        protocol: "openai-responses",
        provider: "opengo",
        model: "muse-spark-1.2-contributor",
        api_key: "",
        base_url: "https://opencode.ai/zen/go/v1",
        openai_store: false,
      },
    });
    assert.equal(result.config.openai_store, false);
  });

  it("thinking_effort 缺席放行（老配置兼容，消费时按 catalog 默认）", () => {
    const config = LLMConfigSchema.parse({
      protocol: "openai",
      model: "deepseek-v4.1-flash",
      api_key: "sk-test",
      base_url: "https://opencode.ai/zen/go/v1",
    });
    assert.equal(config.thinking_effort, undefined);
  });

  it("thinking_effort 合法组合放行", () => {
    const ds = LLMConfigSchema.parse({
      protocol: "openai",
      model: "deepseek-v4.1-flash",
      api_key: "k",
      base_url: "https://opencode.ai/zen/go/v1",
      thinking_effort: "off",
    });
    assert.equal(ds.thinking_effort, "off");
    const dsXhigh = LLMConfigSchema.parse({
      protocol: "openai",
      model: "deepseek-v4.1-flash",
      api_key: "k",
      base_url: "https://opencode.ai/zen/go/v1",
      thinking_effort: "xhigh",
    });
    assert.equal(dsXhigh.thinking_effort, "xhigh");
    const muse = LLMConfigSchema.parse({
      protocol: "openai-responses",
      model: "muse-spark-1.3-contributor",
      api_key: "k",
      base_url: "https://opencode.ai/zen/go/v1",
      thinking_effort: "max",
    });
    assert.equal(muse.thinking_effort, "max");
  });

  it("thinking_effort 非法档位保存时拦掉（muse+off / deepseek+max）", () => {
    const r1 = LLMConfigSchema.safeParse({
      protocol: "openai-responses",
      model: "muse-spark-1.3-contributor",
      api_key: "k",
      base_url: "https://opencode.ai/zen/go/v1",
      thinking_effort: "off",
    });
    assert.equal(r1.success, false);
    const r2 = LLMConfigSchema.safeParse({
      protocol: "openai",
      model: "deepseek-v4.1-flash",
      api_key: "k",
      base_url: "https://opencode.ai/zen/go/v1",
      thinking_effort: "max",
    });
    assert.equal(r2.success, false);
  });

  it("thinking_effort 未录入模型一律拒绝", () => {
    const r = LLMConfigSchema.safeParse({
      protocol: "openai",
      model: "deepseek-chat",
      api_key: "k",
      base_url: "https://api.deepseek.com",
      thinking_effort: "low",
    });
    assert.equal(r.success, false);
  });

  it("thinking_effort 不校验 protocol（wire 层对非 openai 系直接忽略）", () => {
    const config = LLMConfigSchema.parse({
      protocol: "anthropic",
      model: "deepseek-v4.1-flash",
      api_key: "k",
      base_url: "https://example.com/anthropic",
      thinking_effort: "low",
    });
    assert.equal(config.thinking_effort, "low");
  });
});

describe("UserConfigSchema", () => {
  it("should parse without llm config", () => {
    const config = UserConfigSchema.parse({});
    assert.equal(config.llms, undefined);
    assert.equal(config.active_llm, undefined);
  });

  it("should parse with llms record", () => {
    const config = UserConfigSchema.parse({
      llms: {
        work: { api_key: "sk-test" },
      },
      active_llm: "work",
    });
    assert.equal(config.llms?.work.api_key, "sk-test");
    assert.equal(config.llms?.work.protocol, "openai");
    assert.equal(config.active_llm, "work");
  });

  it("should parse empty llms", () => {
    const config = UserConfigSchema.parse({
      llms: {},
    });
    assert.equal(Object.keys(config.llms ?? {}).length, 0);
    assert.equal(config.active_llm, undefined);
  });

  it("should default privacyPolicyAccepted to false", () => {
    const config = UserConfigSchema.parse({});
    assert.equal(config.privacyPolicyAccepted, false);
  });

  it("should parse privacyPolicyAccepted when set to true", () => {
    const config = UserConfigSchema.parse({
      privacyPolicyAccepted: true,
    });
    assert.equal(config.privacyPolicyAccepted, true);
  });

  it("should reject non-boolean privacyPolicyAccepted", () => {
    assert.throws(() =>
      UserConfigSchema.parse({
        privacyPolicyAccepted: "yes",
      })
    );
  });
});

describe("LlmConnectionSchema 模型级 proxy_url", () => {
  const baseConnection = {
    name: "Gateway",
    protocol: "openai" as const,
    provider: "custom",
    base_url: "https://gateway.example/v1",
    default_model: "model-a",
    models: [
      { model: "model-a", proxy_url: "http://127.0.0.1:7890" },
      { model: "model-b" },
    ],
  };

  it("proxy_url 存在模型上，连接级 proxy_url 不再落库", () => {
    const parsed = LlmConnectionSchema.parse({ ...baseConnection, proxy_url: "http://legacy-proxy:7890" });
    assert.equal(parsed.models[0].proxy_url, "http://127.0.0.1:7890");
    assert.equal(parsed.models[1].proxy_url, undefined);
    assert.equal("proxy_url" in parsed, false);
  });

  it("connectionModel 按所选模型返回各自的代理（留空 = 直连）", () => {
    const parsed = LlmConnectionSchema.parse(baseConnection);
    assert.equal(connectionModel(parsed, "model-a")?.proxy_url, "http://127.0.0.1:7890");
    assert.equal(connectionModel(parsed, "model-b")?.proxy_url, undefined);
  });
});

describe("LlmConnectionFileSchema", () => {
  const v2File = {
    _format: "kw-llm-config" as const,
    _version: 2,
    name: "Gateway",
    config: {
      name: "Gateway",
      protocol: "openai" as const,
      provider: "custom",
      base_url: "https://gateway.example/v1",
      default_model: "model-a",
      proxy_url: "http://127.0.0.1:7890",
      models: [
        { model: "model-a" },
        { model: "model-b", proxy_url: "http://127.0.0.1:8888" },
      ],
    },
  };

  it("v2 导出文件升级：列表沿用原代理，已有模型级代理保留", () => {
    assert.equal(LLM_CONNECTION_FILE_FORMAT_VERSION, 4);
    const upgraded = upgradeLlmConnectionFile(v2File);
    const parsed = LlmConnectionFileSchema.parse(upgraded);
    assert.equal(parsed._version, 4);
    assert.equal(parsed.config.proxy?.url, "http://127.0.0.1:7890");
    assert.equal(parsed.config.models[0].proxy_url, "http://127.0.0.1:7890");
    assert.equal(parsed.config.models[1].proxy_url, "http://127.0.0.1:8888");
    assert.equal("proxy_url" in parsed.config, false);
  });

  it("v3 默认模型直连，其他模型的代理不会用于列表", () => {
    const { proxy_url: _old, ...config } = v2File.config;
    const parsed = LlmConnectionFileSchema.parse(upgradeLlmConnectionFile({ ...v2File, _version: 3, config }));
    assert.equal(parsed.config.proxy, undefined);
    assert.equal(parsed.config.models[1].proxy_url, "http://127.0.0.1:8888");
  });

  it("v4 round trip retains all three model routes and rejects unusable proxy settings", () => {
    const proxy = { enabled: true, for_list: false, for_models: true, url: "https://localhost:1234" };
    const config = { ...v2File.config, proxy, models: [...v2File.config.models, { model: "direct", proxy_url: null }] };
    const file = JSON.parse(JSON.stringify({ ...v2File, config, _version: 4 }));
    const parsed = LlmConnectionFileSchema.parse(upgradeLlmConnectionFile(file)).config;
    assert.equal(connectionModel(parsed)?.proxy_url, proxy.url);
    assert.equal(connectionModel(parsed, "direct")?.proxy_url, undefined);
    assert.equal(connectionModel(parsed, "model-b")?.proxy_url, "http://127.0.0.1:8888");
    assert.equal(LlmConnectionSchema.safeParse({ ...config, proxy: { ...proxy, for_models: false } }).success, false);
    assert.equal(LlmConnectionSchema.safeParse({ ...config, proxy: { ...proxy, url: "http://localhost:99999" } }).success, false);
  });
});

describe("LLMConfigFileSchema", () => {
  const validFile = {
    _format: "kw-llm-config" as const,
    _version: LLM_CONFIG_FILE_FORMAT_VERSION,
    name: "deepseek-work",
    config: {
      protocol: "openai" as const,
      provider: "deepseek",
      model: "deepseek-chat",
      api_key: "",
      base_url: "https://api.deepseek.com",
    },
  };

  it("should parse a valid config file", () => {
    const result = LLMConfigFileSchema.parse(validFile);
    assert.equal(result._format, "kw-llm-config");
    assert.equal(result._version, 1);
    assert.equal(result.name, "deepseek-work");
    assert.equal(result.config.protocol, "openai");
    assert.equal(result.config.api_key, "");
  });

  it("should parse a config file with api_key filled (user-provided)", () => {
    const result = LLMConfigFileSchema.parse({
      ...validFile,
      config: { ...validFile.config, api_key: "sk-test-key" },
    });
    assert.equal(result.config.api_key, "sk-test-key");
  });

  it("should parse a config file with max_tokens", () => {
    const result = LLMConfigFileSchema.parse({
      ...validFile,
      config: { ...validFile.config, max_tokens: 100000 },
    });
    assert.equal(result.config.max_tokens, 100000);
  });

  it("should reject wrong _format", () => {
    assert.throws(() =>
      LLMConfigFileSchema.parse({
        ...validFile,
        _format: "other-format",
      })
    );
  });

  it("should reject wrong _version", () => {
    assert.throws(() =>
      LLMConfigFileSchema.parse({
        ...validFile,
        _version: 999,
      })
    );
  });

  it("should reject missing _format", () => {
    assert.throws(() => {
      const { _format: _, ...rest } = validFile;
      LLMConfigFileSchema.parse(rest);
    });
  });

  it("should reject empty name", () => {
    assert.throws(() =>
      LLMConfigFileSchema.parse({
        ...validFile,
        name: "",
      })
    );
  });

  it("should reject invalid config (wrong protocol)", () => {
    assert.throws(() =>
      LLMConfigFileSchema.parse({
        ...validFile,
        config: { ...validFile.config, protocol: "gemini" },
      })
    );
  });

  it("should parse a config file with google protocol", () => {
    const result = LLMConfigFileSchema.parse({
      ...validFile,
      config: {
        protocol: "google",
        provider: "google",
        model: "gemini-3.5-flash",
        api_key: "",
        base_url: "https://generativelanguage.googleapis.com",
        proxy_url: "http://127.0.0.1:18889",
      },
    });
    assert.equal(result.config.protocol, "google");
    assert.equal(result.config.proxy_url, "http://127.0.0.1:18889");
  });
});

describe("ContentGenConfigSchema", () => {
  it("should parse with defaults (self_check_mode defaults to auto)", () => {
    const cfg = ContentGenConfigSchema.parse({});
    assert.equal(cfg.intro_generation_mode, "simple");
    assert.equal(cfg.review_animation_mode, "auto");
    assert.equal(cfg.page_generation_style, "diagram");
    assert.equal(cfg.self_check_mode, "auto");
  });

  it("Phase6：旧 batch_mode/guided_learning 残留值被 zod 丢弃（未知 key strip）", () => {
    const cfg = ContentGenConfigSchema.parse({ batch_mode: true, guided_learning: true } as never);
    assert.equal((cfg as Record<string, unknown>).batch_mode, undefined);
    assert.equal((cfg as Record<string, unknown>).guided_learning, undefined);
  });

  it("should parse self_check_mode off/auto/always", () => {
    for (const mode of ["off", "auto", "always"] as const) {
      const cfg = ContentGenConfigSchema.parse({ self_check_mode: mode });
      assert.equal(cfg.self_check_mode, mode);
    }
  });

  it("should reject invalid self_check_mode", () => {
    assert.throws(() => ContentGenConfigSchema.parse({ self_check_mode: "yes" }));
    assert.throws(() => ContentGenConfigSchema.parse({ self_check_mode: "on" }));
  });

  it("UserConfigSchema.content_gen 含 self_check_mode", () => {
    const cfg = UserConfigSchema.parse({
      content_gen: { self_check_mode: "always" },
    });
    assert.equal(cfg.content_gen?.self_check_mode, "always");
  });

  it("旧 config（无 self_check_mode）经 zod default 补 auto（兼容）", () => {
    // 模拟 V8 config（无 self_check_mode），schema.parse 自动补默认值
    const cfg = UserConfigSchema.parse({
      _version: 8,
      content_gen: { intro_generation_mode: "simple", review_animation_mode: "auto" },
    });
    assert.equal(cfg.content_gen?.self_check_mode, "auto");
  });

  it("Phase6：guided_learning/batch_mode 字段已删（parse 后无此 key）", () => {
    const cfg = ContentGenConfigSchema.parse({});
    assert.equal((cfg as Record<string, unknown>).guided_learning, undefined);
    assert.equal((cfg as Record<string, unknown>).batch_mode, undefined);
  });

  it("content_gen 全字段 round-trip 不互相重置（全量替换语义，Phase6 四字段 + visual_review_mode）", () => {
    // 模拟 SettingsPanel 的全量 PUT payload：所有字段必须原样保留
    const full = {
      intro_generation_mode: "single-file" as const,
      review_animation_mode: "always" as const,
      page_generation_style: "animation" as const,
      self_check_mode: "off" as const,
      visual_review_mode: "off" as const,
    };
    const cfg = ContentGenConfigSchema.parse(full);
    assert.deepEqual(cfg, full);
  });

  // --- visual_review_mode（截图视觉审核开关，2026-10 视觉审核） ---

  it("visual_review_mode 缺省 → auto（默认打开，D-4 决策）", () => {
    const cfg = ContentGenConfigSchema.parse({});
    assert.equal(cfg.visual_review_mode, "auto");
  });

  it("visual_review_mode 接受 off / auto / always", () => {
    for (const mode of ["off", "auto", "always"] as const) {
      const cfg = ContentGenConfigSchema.parse({ visual_review_mode: mode });
      assert.equal(cfg.visual_review_mode, mode);
    }
  });

  it("visual_review_mode 拒绝非法值", () => {
    assert.throws(() => ContentGenConfigSchema.parse({ visual_review_mode: "on" }));
    assert.throws(() => ContentGenConfigSchema.parse({ visual_review_mode: "yes" }));
    assert.throws(() => ContentGenConfigSchema.parse({ visual_review_mode: true }));
  });

  it("旧 config（无 visual_review_mode）经 zod default 补 auto（兼容老配置）", () => {
    // 模拟 Phase6 四字段的 config：parse 后应自动补出第 5 个字段
    const legacy = {
      intro_generation_mode: "simple" as const,
      review_animation_mode: "auto" as const,
      page_generation_style: "diagram" as const,
      self_check_mode: "auto" as const,
    };
    const cfg = ContentGenConfigSchema.parse(legacy);
    assert.equal(cfg.visual_review_mode, "auto");
  });

  it("新增 visual_review_mode 不影响同组既有 4 字段（回归保护）", () => {
    const cfg = ContentGenConfigSchema.parse({
      intro_generation_mode: "single-file",
      review_animation_mode: "off",
      page_generation_style: "animation",
      self_check_mode: "always",
    });
    assert.equal(cfg.intro_generation_mode, "single-file");
    assert.equal(cfg.review_animation_mode, "off");
    assert.equal(cfg.page_generation_style, "animation");
    assert.equal(cfg.self_check_mode, "always");
  });

  // --- visual_review_llm（critic 用哪个模型，2026-10 视觉审核） ---

  it("visual_review_llm 缺省 → undefined（可选字段，缺席即「自动挑一个支持图片的」）", () => {
    assert.equal(ContentGenConfigSchema.parse({}).visual_review_llm, undefined);
  });

  it("visual_review_llm 接受字符串（指向 llms 的配置名）", () => {
    const cfg = ContentGenConfigSchema.parse({ visual_review_llm: "muse-spark" });
    assert.equal(cfg.visual_review_llm, "muse-spark");
  });

  it("visual_review_llm 拒绝非字符串", () => {
    assert.throws(() => ContentGenConfigSchema.parse({ visual_review_llm: 42 }));
    assert.throws(() => ContentGenConfigSchema.parse({ visual_review_llm: { name: "x" } }));
  });

  it("content_gen 全字段 round-trip（含 visual_review_llm）", () => {
    const full = {
      intro_generation_mode: "single-file" as const,
      review_animation_mode: "auto" as const,
      page_generation_style: "diagram" as const,
      self_check_mode: "auto" as const,
      visual_review_mode: "always" as const,
      visual_review_llm: "opencode-flash",
    };
    assert.deepEqual(ContentGenConfigSchema.parse(full), full);
  });
});
