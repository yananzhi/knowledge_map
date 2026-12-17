/**
 * 子代理 LLM 配置透传（proxy 修复）。
 *
 * 背景：explore_html / review_page（曾名 review_animation）/ plan_intro_page 曾用白名单手拼
 * effectiveLlmConfig（仅 protocol/provider/model/api_key/base_url/max_tokens），
 * 丢了 proxy_url、thinking 相关字段和 openai_store。opencode-go 等需新加坡出口代理的
 * 端点下，主 Agent（完整配置）正常、子代理直连被地理封锁：
 * "子代理执行失败: This model is not available in your country."
 *
 * 本 helper 是子代理创建模型前的唯一组装入口：完整透传 createModel 所需字段，
 * protocol 保留 openai-responses/google 等全集（旧 cast 收窄到 openai|anthropic
 * 会误导类型，运行时虽碰巧透传但不可靠）。
 */

import type { LLMConfig } from "../../services/llm/llm.js";

type SubAgentProtocol = LLMConfig["protocol"];

const VALID_PROTOCOLS: ReadonlySet<string> = new Set([
  "openai",
  "openai-responses",
  "anthropic",
  "google",
]);

function asProtocol(v: unknown): SubAgentProtocol {
  if (typeof v === "string" && VALID_PROTOCOLS.has(v)) {
    return v as SubAgentProtocol;
  }
  return "openai";
}

function asString(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function asOptionalString(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  return t ? v : undefined;
}

function asOptionalNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function asThinkingMode(v: unknown): LLMConfig["thinking_mode"] {
  return v === "auto" || v === "enabled" || v === "disabled" ? v : undefined;
}

function asThinkingEffort(v: unknown): LLMConfig["thinking_effort"] {
  return v === "off" || v === "minimal" || v === "low" || v === "medium" ||
    v === "high" || v === "xhigh" || v === "max"
    ? v
    : undefined;
}

function asOptionalBoolean(v: unknown): boolean | undefined {
  return typeof v === "boolean" ? v : undefined;
}

/**
 * 把 ToolContext.llmConfig（Record<string, unknown>）转成子代理可用的完整
 * backend LLMConfig。缺省 protocol=openai（与旧行为一致），其余缺失留空/undefined。
 */
export function buildSubAgentLlmConfig(
  llmConfig: Record<string, unknown> | undefined,
): LLMConfig {
  const src = llmConfig ?? {};
  return {
    protocol: asProtocol(src.protocol),
    provider: asString(src.provider),
    model: asString(src.model),
    api_key: asString(src.api_key),
    base_url: asString(src.base_url),
    max_tokens: asOptionalNumber(src.max_tokens),
    thinking_mode: asThinkingMode(src.thinking_mode),
    thinking_budget: asOptionalNumber(src.thinking_budget),
    thinking_effort: asThinkingEffort(src.thinking_effort),
    proxy_url: asOptionalString(src.proxy_url),
    openai_store: asOptionalBoolean(src.openai_store),
    // 图片输入能力声明（2026-10-05）：视觉审核子代理必须拿到它，否则新加的
    // 视觉能力声明会在半路丢掉（同 proxy_url 那次的教训——白名单漏字段是静默失败）。
    vision: asOptionalBoolean(src.vision),
  };
}
