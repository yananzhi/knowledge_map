/**
 * 会话级 LLM 解析器（P0-2 per-session 模型切换）。
 *
 * 优先级（唯一真相源，agent-flow / chat-send / replay 共用）：
 *   会话 llm_name 命中 llms → 用它（+ 会话 thinking_effort 覆盖配置自带值）
 *     ↓ 缺席 / 指向已删配置
 *   全局 active_llm → 用它（+ 会话 thinking_effort 可独立覆盖档位）
 *     ↓ 缺席
 *   空配置（调用方按缺 key 处理，与旧 getEffectiveLLMConfig 行为一致）
 *
 * 注意：与 ConfigService.getEffectiveLLMConfig 的区别只有两处——
 * 读会话覆盖 + 透出 vision（原函数丢了该字段，P0-4 剥图/横幅需要它）。
 * 无覆盖时返回与旧函数逐字段一致（多一个 vision），旧行为零变化。
 */
import {
  getThinkingCapability,
  isThinkingLevelAllowed,
  normalizeThinkingModelKey,
  connectionModel,
  type ChatSession,
  type LlmConnection,
  type LlmModel,
  type LLMConfig as SharedLLMConfig,
  type ThinkingEffortLevel,
  type UserConnectionConfig,
} from "@knowledge-world/shared";
import type { ConfigService } from "./config-service.js";
import type { ChatService } from "./chat-service.js";
import { logWarn } from "./logger.js";
import { legacyConnectionId } from "./migration/llm-connections.js";

/**
 * 会话生效 LLM 配置（与 `llm.ts` 的 backend `LLMConfig` 逐字段一致）。
 * 故意用 `type` 别名而不用 `interface`：别名享隐式索引签名，可同时赋给
 * backend `LLMConfig`（chatStream 参数）与 `Record<string, unknown>`
 *（工具 deps / 标题函数参数）；interface 则后者编译不过（TS2345）。
 */
export type SessionLlmConfig = {
  protocol: "openai" | "openai-responses" | "anthropic" | "google";
  provider: string;
  model: string;
  api_key: string;
  base_url: string;
  max_tokens?: number;
  context_window_tokens?: number;
  thinking_mode?: "auto" | "enabled" | "disabled";
  thinking_budget?: number;
  thinking_effort?: ThinkingEffortLevel;
  proxy_url?: string;
  openai_store?: boolean;
  vision?: boolean;
};

export interface SessionEffectiveLlm {
  configId?: string;
  selectedModel?: boolean;
  /** 生效的配置名；null = 无可用配置（调用方按缺 key 处理）。 */
  llmName: string | null;
  /** 生效配置（已合入会话 thinking_effort 覆盖，含 vision）。 */
  config: SessionLlmConfig;
  /** 是否命中了会话覆盖（llm_name 或 thinking_effort 任一生效）。 */
  fromSession: boolean;
  /** 路由 key（`${protocol}://${归一化 model}`），供切模型 notice 比对。 */
  routeKey: string;
  /** 会话 llm_name 指向已删配置时为该名（前端黄条用），否则缺席。 */
  staleOverride?: string;
}

/** 路由 key：协议 + 归一化模型名。改名/换 key 不触发 notice；换模型/换协议才触发。 */
export function llmRouteKey(protocol: string | undefined, model: string | undefined): string {
  return `${protocol ?? "openai"}://${normalizeThinkingModelKey(model ?? "")}`;
}

/**
 * 辅助调用（标题/引导词）强制最低档（P1 提前）。
 *
 * openai 系 catalog 模型 → thinking_effort 压到 levels[0]
 * （deepseek/GPT 系为 off=wire none，零思考；muse 无 off，最低 minimal）。
 * 唯一例外：缺席 + 默认 omit 的模型（muse/GPT）保持缺席——omit 本来就
 * 近似不思考，且保留模型在复杂输入下自主思考的余地；硬压 off 反而降质。
 * 其余一律原样返回：非 catalog 模型无档位概念；anthropic/google 不动——
 * 新 Claude 的 off 规则按模型分化（有的直接 400），档位收敛是 Phase 2 的事，
 * 这里只解决 openai 系 max 烧 token 的真痛点，不碰没把握的协议。
 *
 * 泛型保持调用方类型（shared/backend 两种 LLMConfig 都能进）。
 */
export function toMinimalAuxLlmConfig<
  T extends { protocol?: string; model?: string; thinking_effort?: ThinkingEffortLevel },
>(config: T): T {
  const isOpenAI = config.protocol === "openai" || config.protocol === "openai-responses";
  const cap = config.model ? getThinkingCapability(config.model) : undefined;
  if (!isOpenAI || !cap) return config;
  if (config.thinking_effort === undefined && cap.defaultLevel === "omit") return config;
  return { ...config, thinking_effort: cap.levels[0] };
}

function toBackendLlm(
  base: SharedLLMConfig & Pick<LlmModel, "context_window_tokens">,
  sessionEffort: ThinkingEffortLevel | undefined,
): SessionLlmConfig {
  // 会话档位覆盖：合法才用，非法（配置 underlying 模型被换过）则回退配置自带值并 warn。
  let thinking_effort = base.thinking_effort;
  if (sessionEffort !== undefined) {
    if (isThinkingLevelAllowed(base.model ?? "", sessionEffort, base.protocol)) {
      thinking_effort = sessionEffort;
    } else {
      logWarn("session-llm-resolver: session thinking_effort illegal for model, using config value", {
        model: base.model,
        sessionEffort,
        configEffort: base.thinking_effort ?? null,
      });
    }
  }
  return {
    protocol: base.protocol ?? "openai",
    provider: base.provider ?? "",
    model: base.model ?? "",
    api_key: base.api_key ?? "",
    base_url: base.base_url ?? "",
    max_tokens: base.max_tokens,
    context_window_tokens: base.context_window_tokens,
    thinking_mode: base.thinking_mode,
    thinking_budget: base.thinking_budget,
    thinking_effort,
    proxy_url: base.proxy_url,
    openai_store: base.openai_store,
    vision: base.vision,
  };
}

function emptyLlm(): SessionLlmConfig {
  return { protocol: "openai", provider: "", model: "", api_key: "", base_url: "" };
}

export function getSelectableConnectionModel(connection: LlmConnection | undefined, model?: string) {
  if (!connection?.api_key?.trim() || !connection.base_url.trim()) return undefined;
  const picked = connectionModel(connection, model);
  return picked?.model.trim() ? picked : undefined;
}

export function resolveEffectiveFromSettings(
  { llms, active_llm: globalId }: UserConnectionConfig,
  session?: Pick<ChatSession, "llm_name" | "llm_selection" | "thinking_effort"> | null,
): SessionEffectiveLlm {
  const getConnection = (id: string | undefined) => id && Object.hasOwn(llms, id) ? llms[id] : undefined;
  const global = getConnection(globalId);

  const finishGlobal = (effort?: ThinkingEffortLevel): SessionEffectiveLlm => {
    const base = global && connectionModel(global);
    if (!base || !global) {
      const config = emptyLlm();
      return { llmName: null, config, fromSession: false, routeKey: llmRouteKey(config.protocol, config.model) };
    }
    const config = toBackendLlm(base, effort);
    return { configId: globalId, llmName: global.name, config, fromSession: !!effort, routeKey: llmRouteKey(config.protocol, config.model) };
  };

  const legacyName = session?.llm_name;
  const explicitId = session?.llm_selection?.config_id ?? (legacyName ? legacyConnectionId(legacyName) : undefined);
  if (session && (session.llm_selection || legacyName)) {
    const connection = getConnection(explicitId);
    // Keep an existing selection on its provider when the saved credential is missing.
    // New selection writes only accept usable models.
    const base = connection && connectionModel(connection, session.llm_selection?.model);
    if (base && connection) {
      const config = toBackendLlm(base, session.thinking_effort);
      return {
        configId: explicitId,
        selectedModel: true,
        llmName: connection.name,
        config,
        fromSession: true,
        routeKey: llmRouteKey(config.protocol, config.model),
      };
    }
    return { ...finishGlobal(), staleOverride: session.llm_selection?.model ?? legacyName };
  }

  return finishGlobal(session?.thinking_effort);
}

/**
 * 解析会话生效 LLM。
 * @param configUserId settings 空间用户（读 config.json）
 * @param chatUserId 地图空间用户（读会话文件；多地图下与 configUserId 可能不同）
 * @param sessionId 会话 id；缺席 = 纯全局路径（与旧行为一致）
 */
export async function resolveSessionEffectiveLlm(
  configService: ConfigService,
  chatService: ChatService,
  opts: { configUserId: string; chatUserId: string; sessionId?: string | null },
): Promise<SessionEffectiveLlm> {
  const settings = await configService.readConnections(opts.configUserId);
  const session = opts.sessionId
    ? await chatService.readSession(opts.chatUserId, opts.sessionId).catch(() => null)
    : undefined;
  return resolveEffectiveFromSettings(settings, session);
}
