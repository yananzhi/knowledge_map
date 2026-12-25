import { z } from "zod";
import { ThinkingEffortLevelSchema, isThinkingLevelAllowed } from "./thinking.js";

/** Current config.json schema version. Independent from map/node data version. */
export const CURRENT_CONFIG_VERSION = 19;

export const LLMConfigSchema = z.object({
  protocol: z.enum(["openai", "openai-responses", "anthropic", "google"]).default("openai"),
  provider: z.string().default("deepseek"),
  model: z.string().default("deepseek-chat"),
  api_key: z.string().optional(),
  base_url: z.string().default("https://api.deepseek.com"),
  max_tokens: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  /** Thinking mode for reasoning models (Anthropic/Google protocol).
   *  - "auto" (default): let the model decide whether to think
   *  - "enabled": force thinking on with budget_tokens
   *  - "disabled": disable thinking entirely (faster for simple tasks)
   */
  thinking_mode: z.enum(["auto", "enabled", "disabled"]).default("auto").optional(),
  /** Budget tokens for thinking when thinking_mode="enabled".
   *  Ignored for other modes. Default: 10000.
   */
  thinking_budget: z.number().int().min(1).max(100000).optional(),
  /** 思考强度档位（2026-10 LLM 时延实验，P0-1 扩到 deepseek-v4-pro 与 gpt-luna 系；
   *  仅 openai/openai-responses 协议消费）。
   *  - 缺席 = 按模型 catalog 默认生效（deepseek 系→low，有界；
   *    muse/gpt-luna 系→omit，不发参数）。**故意不用 zod .default**：
   *    默认值是模型相关的，固定 default 表达不了；消费侧用 catalog resolve。
   *  - 有值时必须在该模型的 catalog levels 内，否则保存时 400（superRefine）。
   *    未录入 catalog 的模型不许设（先实测再录入， wire 层对未知模型也不注入）。
   *  - 与 thinking_mode/thinking_budget（anthropic/google）正交，互不干扰。
   */
  thinking_effort: ThinkingEffortLevelSchema.optional(),
  /** Optional HTTP(S) proxy for the LLM endpoint (generic, any protocol).
   *  Legacy config-level field: kept for old LLMConfig callers/tests; new
   *  connection configs store proxy_url per model (LlmModelSchema). */
  proxy_url: z.string().optional(),
  /** OpenAI Responses API storage mode (consumed only by protocol="openai-responses").
   *  - absent / true (default): SDK sends item_reference for prior-turn function_calls,
   *    relying on server-side response storage. Stateful proxies that cannot resolve
   *    item_reference fail with "No function call found for function call output".
   *  - false: stateless mode — SDK resends the full function_call each turn.
   *    Required for stateless OpenAI-compatible relay endpoints. */
  openai_store: z.boolean().optional(),
  /** 图片输入能力声明（2026-09-28 chat images）。
   *  - true：该模型支持图片输入，可随消息发送图片；
   *  - false：显式关闭，带图发送直接拒收（提示去设置页打开）；
   *  - 缺席（老配置）：未知→放行（向后兼容，DEV 现有配置无需改动）。
   *  注意：没有任何协议提供标准的图片能力探测接口（GET /v1/models
   *  只回 id），只能由用户按模型文档声明。 */
  vision: z.boolean().optional(),
}).superRefine((val, ctx) => {
  // thinking_effort 模型感知校验：有值时 model 必须已录入 catalog 且档位在列。
  // 拦在保存时（PUT/POST/test-llm/list-models 全走 safeParse），不要等到网关 400。
  // 注意：不校验 protocol（wire 层对非 openai 系协议直接忽略，不报错）。
  if (val.thinking_effort !== undefined && !isThinkingLevelAllowed(val.model, val.thinking_effort, val.protocol)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["thinking_effort"],
      message: `thinking_effort "${val.thinking_effort}" is not supported for model "${val.model}"`,
    });
  }
});

export type LLMConfig = z.infer<typeof LLMConfigSchema>;

export const LlmModelSchema = z.object({
  model: z.string().trim().min(1),
  context_window_tokens: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  max_tokens: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  thinking_mode: z.enum(["auto", "enabled", "disabled"]).optional(),
  thinking_budget: z.number().int().min(1).max(100000).optional(),
  thinking_effort: ThinkingEffortLevelSchema.optional(),
  vision: z.boolean().optional(),
  /** Optional HTTP(S) proxy for this model. Empty/absent = direct connection.
   *  One Base URL can host models with different proxy needs. */
  proxy_url: z.string().optional(),
});
export type LlmModel = z.infer<typeof LlmModelSchema>;

export const LlmConnectionSchema = z.object({
  name: z.string().trim().min(1),
  protocol: z.enum(["openai", "openai-responses", "anthropic", "google"]),
  provider: z.string(),
  base_url: z.string(),
  api_key: z.string().optional(),
  openai_store: z.boolean().optional(),
  default_model: z.string().trim().min(1),
  models: z.array(LlmModelSchema).min(1),
}).superRefine((connection, ctx) => {
  const ids = new Set<string>();
  connection.models.forEach((row, index) => {
    const issue = (field: keyof LlmModel, message: string) =>
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["models", index, field], message });
    if (ids.has(row.model)) issue("model", "Duplicate model ID");
    ids.add(row.model);
    if (row.max_tokens !== undefined && row.context_window_tokens !== undefined && row.max_tokens >= row.context_window_tokens) {
      issue("max_tokens", "Maximum output must be smaller than the context window");
    }
    if (connection.protocol === "google" && row.max_tokens !== undefined && row.max_tokens > 65536) {
      issue("max_tokens", "Maximum output exceeds the Google adapter limit (65536)");
    }
    if (row.thinking_effort !== undefined && !isThinkingLevelAllowed(row.model, row.thinking_effort, connection.protocol)) {
      issue("thinking_effort", "Thinking effort is unavailable for this model");
    }
  });
  if (!ids.has(connection.default_model)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["default_model"], message: "Choose a default from the configured models" });
  }
});
export type LlmConnection = z.infer<typeof LlmConnectionSchema>;

export const LlmSelectionSchema = z.object({ config_id: z.string().min(1), model: z.string().min(1) }).strict();
export type LlmSelection = z.infer<typeof LlmSelectionSchema>;

export function connectionModel(connection: LlmConnection, model = connection.default_model): (LLMConfig & LlmModel) | undefined {
  const row = connection.models.find(item => item.model === model);
  if (!row) return undefined;
  const { name: _name, default_model: _default, models: _models, ...settings } = connection;
  return { ...settings, ...row };
}

/** LLM 配置文件格式版本（独立于 app 版本，配置格式很少变更） */
export const LLM_CONFIG_FILE_FORMAT_VERSION = 1 as const;

/** LLM 配置导出文件 schema（.kw-llm.json） */
export const LLMConfigFileSchema = z.object({
  _format: z.literal("kw-llm-config"),
  _version: z.literal(LLM_CONFIG_FILE_FORMAT_VERSION),
  name: z.string().min(1),
  config: LLMConfigSchema,
});

/** 连接导出文件（.kw-llm.json）当前格式版本。v2 = 连接级 proxy_url，v3 = 模型级 proxy_url。 */
export const LLM_CONNECTION_FILE_FORMAT_VERSION = 3 as const;

export const LlmConnectionFileSchema = z.object({
  _format: z.literal("kw-llm-config"),
  _version: z.literal(LLM_CONNECTION_FILE_FORMAT_VERSION),
  name: z.string().min(1),
  config: LlmConnectionSchema,
});

/** 兼容导入 v2 导出文件：把连接级 proxy_url 迁移到各模型（已有模型级值的保留）。 */
export function upgradeLlmConnectionFile(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const record = raw as Record<string, unknown>;
  if (record._version !== 2) return raw;
  const config = record.config;
  if (!config || typeof config !== "object" || Array.isArray(config)) return { ...record, _version: LLM_CONNECTION_FILE_FORMAT_VERSION };
  const { proxy_url: connectionProxy, ...rest } = config as Record<string, unknown>;
  const models = Array.isArray(rest.models)
    ? rest.models.map(row => {
      if (!row || typeof row !== "object" || Array.isArray(row)) return row;
      const model = row as Record<string, unknown>;
      if (model.proxy_url !== undefined) return model;
      if (typeof connectionProxy !== "string" || !connectionProxy.trim()) return model;
      return { ...model, proxy_url: connectionProxy };
    })
    : rest.models;
  return { ...record, _version: LLM_CONNECTION_FILE_FORMAT_VERSION, config: { ...rest, models } };
}

export type LLMConfigFile = z.infer<typeof LLMConfigFileSchema>;

export const ContentGenConfigSchema = z.object({
  intro_generation_mode: z.enum(["simple", "single-file"]).default("simple"),
  review_animation_mode: z.enum(["off", "auto", "always"]).default("auto"),
  /** 页面生成风格：示意图为主（diagram，默认）或动图为主（animation）。
   *  控制介绍页提示词中 item 1 与 item 5 的文本。 */
  page_generation_style: z.enum(["diagram", "animation"]).default("diagram"),
  /** page-gen 子 agent 生成页面后的 Playwright 结构自检开关（S7a 新增）。
   *  - "off"：不自检（生成即完成）
   *  - "auto"（默认）：生成后自动跑 Playwright 校验，失败标 failed
   *  - "always"：同 auto，但提示词强制要求自检通过才算完成
   *  对齐 review_animation_mode 三态模式。语义区别：
   *  - self_check = Playwright 结构校验（准但慢，子 agent 内部调）
   *  - review_animation = 子 agent 内容深审/修复 */
  self_check_mode: z.enum(["off", "auto", "always"]).default("auto"),
  /** 截图视觉审核开关（2026-10，视觉审核）。
   *  - "off"：不做视觉审核（提示词无痕 + 工具不装载 + 不启 chromium）
   *  - "auto"（默认）：页面生成后做一次视觉审核，**不阻塞生成**；发现问题交给 review 子代理修
   *  - "always"：同 auto，但强制"审核通过才算完成"
   *  对齐 self_check_mode / review_animation_mode 三态模式。三者语义区别：
   *  - self_check    = Playwright 结构校验（DOM/控制台规则，准而便宜）
   *  - review_animation = 子代理读**代码**深审并修复
   *  - visual_review = **截图** + 视觉模型看**像素**（能发现图形画错、标签重叠、动画不动——
   *    这些纯代码审读抓不到）。依赖本机 Chromium，且需要声明支持图片的 LLM。
   *  ⚠️ 默认值的**第二个来源**在 `packages/backend/src/services/migration/pure.ts`
   *  的 `upgradeSingleConfigData`（老配置 lazy 补齐）。两处必须同值，
   *  由 `config.test.ts` 的"两条默认值路径同值"用例锁死。 */
  visual_review_mode: z.enum(["off", "auto", "always"]).default("auto"),
  /** 视觉审核（critic）用哪个 LLM —— 指向 `llms` 里的**配置名**（key）。
   *
   *  - 显式指定：用该配置，且**要求它 `vision === true`**；
   *  - 缺席：自动选第一个 `vision === true` 的（按名字排序取首个，保证确定性）；
   *  - 一个都没有：**跳过视觉审核并说明原因**，绝不静默当作"审核通过"。
   *
   * 为什么要单独指定：critic 是一次**独立**的视觉调用（截图走 user message），
   * 与主 Agent 用的模型解耦——主 LLM 常见配置 `deepseek-chat` 不支持图片，
   * 但这不影响视觉审核用一个专门的视觉模型。
   *
   * ⚠️ 能力门是 **fail-closed**：只有 `vision === true` 才跑。
   * `vision` 缺席（老配置）= 未知 → **不跑**。理由：视觉审核是**自动触发**的，
   * "未知也放行"会让每一份老配置都反复尝试并在 provider 侧失败（DSH 原则 2：
   * 误拒是在附加图片之前就跳过；误放会让必然失败的请求在自动流程里反复发生）。 */
  visual_review_llm: z.string().optional(),
  visual_review_model: LlmSelectionSchema.optional(),
  /* Phase6 删除史：content_gen.batch_mode（S11 旧早返开关）与 guided_learning
   *（旧引导式整组装配开关）已删除。残留值由后端 lazy 迁移清洗（upgradeSingleConfigData）
   * + zod 丢弃未知 key。长程/系统学习一律走 Skill 路（LLM 自主激活），不再读开关。 */
});

export type ContentGenConfig = z.infer<typeof ContentGenConfigSchema>;

export const UserConfigSchema = z.object({
  _version: z.number().default(1),
  llms: z.record(z.string(), LLMConfigSchema).optional(),
  active_llm: z.string().optional(),
  content_gen: ContentGenConfigSchema.optional(),
  /** Whether the user has accepted the privacy policy. Used for onboarding flow. */
  privacyPolicyAccepted: z.boolean().default(false),
  /** Automatically compact older text-only chat history before a new model request. */
  auto_compaction_enabled: z.boolean().default(false),
  /** UI language: zh-CN (Simplified Chinese), zh-TW (Traditional Chinese), en-US (English). */
  language: z.enum(["zh-CN", "zh-TW", "en-US"]).default("zh-CN"),
});

export type UserConfig = z.infer<typeof UserConfigSchema>;

export const UserConnectionConfigSchema = UserConfigSchema.extend({
  _version: z.literal(CURRENT_CONFIG_VERSION),
  llms: z.record(z.string(), LlmConnectionSchema).default({}),
});
export type UserConnectionConfig = z.infer<typeof UserConnectionConfigSchema>;
