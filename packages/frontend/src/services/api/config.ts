import type { UserConfig, LlmSelection } from "@knowledge-world/shared";
import type { Transport } from "../transport.js";
import { defaultTransport } from "./transport.js";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export async function apiGetConfig(userId: string, transport: Transport = defaultTransport()): Promise<UserConfig> {
  return transport.request("config:read", { _url: `/api/config/${userId}`, userId }) as Promise<UserConfig>;
}

export async function apiUpdateConfig(
  userId: string,
  userConfig: UserConfig,
  transport: Transport = defaultTransport(),
): Promise<void> {
  await transport.request("config:write", {
    _url: `/api/config/${userId}`,
    _method: "PUT",
    userId,
    ...userConfig,
  });
}

export async function apiUpdateAutoCompaction(
  userId: string,
  enabled: boolean,
  transport: Transport = defaultTransport(),
): Promise<void> {
  await transport.request("config:updateAutoCompaction", {
    _url: `/api/config/${userId}/auto-compaction`,
    _method: "PATCH",
    userId,
    enabled,
  });
}

/** Re-seed the user's example data for a new language (only if map unedited). */
export async function apiReseed(
  userId: string,
  language: "zh-CN" | "zh-TW" | "en-US",
  transport: Transport = defaultTransport(),
): Promise<{ ok: boolean; reseeded: boolean; reason: string }> {
  const result = await transport.request("config:reseed", {
    _url: `/api/config/${userId}/reseed`,
    _method: "POST",
    userId,
    language,
  }) as { ok: boolean; reseeded: boolean; reason: string };
  return result;
}

export async function apiTestConnectivity(
  userId: string,
  llmConfig: Record<string, unknown>,
  configName?: string,
  transport: Transport = defaultTransport(),
): Promise<{ ok: boolean; error?: string }> {
  const payload: Record<string, unknown> = { ...llmConfig };
  if (configName) {
    payload.use_config_name = configName;
  }
  const result = await transport.request("config:testLLM", {
    _url: `/api/config/test-llm/${userId}`,
    _method: "POST",
    userId,
    ...payload,
  }) as { ok: boolean; error?: string };
  return result;
}

export async function apiListLlmModels(
  userId: string,
  llmConfig: Record<string, unknown>,
  configName?: string,
  transport: Transport = defaultTransport(),
): Promise<{ ok: boolean; models: string[]; error?: string }> {
  const payload: Record<string, unknown> = { ...llmConfig };
  if (configName) {
    payload.use_config_name = configName;
  }
  const result = await transport.request("config:listModels", {
    _url: `/api/config/list-models/${userId}`,
    _method: "POST",
    userId,
    ...payload,
  }) as { ok: boolean; models?: string[]; error?: string };
  return { ok: result.ok, models: result.models ?? [], error: result.error };
}

export async function apiAddLLMConfig(
  userId: string,
  name: string,
  config: Record<string, unknown>,
  transport: Transport = defaultTransport(),
): Promise<void> {
  await transport.request("config:addLLM", {
    _url: `/api/config/${userId}/llms`,
    _method: "POST",
    userId,
    name,
    config,
  });
}

export async function apiUpdateLLMConfig(
  userId: string,
  name: string,
  config: Record<string, unknown>,
  newName?: string,
  transport: Transport = defaultTransport(),
): Promise<void> {
  const payload = newName ? { ...config, new_name: newName } : config;
  await transport.request("config:updateLLM", {
    _url: `/api/config/${userId}/llms/${encodeURIComponent(name)}`,
    _method: "PUT",
    userId,
    name,
    ...payload,
  });
}

export async function apiDeleteLLMConfig(
  userId: string,
  name: string,
  transport: Transport = defaultTransport(),
): Promise<void> {
  await transport.request("config:deleteLLM", {
    _url: `/api/config/${userId}/llms/${encodeURIComponent(name)}`,
    _method: "DELETE",
    userId,
    name,
  });
}

export async function apiSetActiveLLM(
  userId: string,
  name: string | null,
  transport: Transport = defaultTransport(),
): Promise<void> {
  await transport.request("config:setActiveLLM", {
    _url: `/api/config/${userId}/active-llm`,
    _method: "PUT",
    userId,
    name,
  });
}

export async function apiExportLLMConfig(
  userId: string,
  name: string,
  transport: Transport = defaultTransport(),
): Promise<{ _format: string; _version: number; name: string; config: Record<string, unknown> }> {
  const result = await transport.request("config:exportLLM", {
    _url: `/api/config/${userId}/llms/${encodeURIComponent(name)}/export`,
    userId,
    name,
  }) as { _format: string; _version: number; name: string; config: Record<string, unknown> };
  return result;
}

export async function apiUpdateContentGen(
  userId: string,
  contentGen: {
    intro_generation_mode: "simple" | "single-file";
    review_animation_mode?: "off" | "auto" | "always";
    page_generation_style?: "diagram" | "animation";
    /** page-gen 子 agent 自检模式。缺失时后端 zod default 补 "auto"（全量替换语义，调用方补传）。 */
    self_check_mode?: "off" | "auto" | "always";
    /** 截图视觉审核模式（2026-10）。同样受全量替换语义影响：调用方**必须回传**当前值，
     *  否则会把用户设的 "off"/"always" 静默重置回 default "auto"。 */
    visual_review_mode?: "off" | "auto" | "always";
    visual_review_model?: LlmSelection;
    /* Phase6：batch_mode / guided_learning 已删（V13 迁移）。残留值后端丢弃。 */
  },
  transport: Transport = defaultTransport(),
  clearVisualReviewModel = false,
): Promise<void> {
  await transport.request("config:updateContentGen", {
    _url: `/api/config/${userId}/content-gen`,
    _method: "PUT",
    userId,
    content_gen: contentGen,
    ...(clearVisualReviewModel ? { clear_visual_review_model: true } : {}),
  });
}

export async function apiAcceptPrivacyPolicy(
  userId: string,
  transport: Transport = defaultTransport(),
): Promise<void> {
  await transport.request("config:acceptPrivacyPolicy", {
    _url: `/api/config/${userId}/accept-privacy-policy`,
    _method: "PUT",
    userId,
  });
}

/** 轻量 LLM 目录项（P0-3 聊天框选择器用；永不含 api_key）。 */
export interface LlmCatalogEntry {
  config_id?: string;
  is_default?: boolean;
  context_window_tokens?: number | null;
  max_tokens?: number | null;
  available?: boolean;
  name: string;
  provider: string;
  model: string;
  protocol: string;
  levels: string[];
  responses_levels: string[];
  default_level: string;
  requires_responses: boolean;
  vision: boolean | null;
  thinking_effort: string | null;
  is_active: boolean;
}

export async function apiGetLlmCatalog(
  userId: string,
  transport: Transport = defaultTransport(),
): Promise<{ models: LlmCatalogEntry[]; active_llm: string | null }> {
  return transport.request("config:llmCatalog", {
    _url: `/api/config/${userId}/llm-catalog`,
    userId,
  }) as Promise<{ models: LlmCatalogEntry[]; active_llm: string | null }>;
}
