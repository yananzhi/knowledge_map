/**
 * LLM config resolver for Electron desktop mode.
 *
 * Resolves the effective LLM config from user-level config.
 * No longer falls back to environment defaults — the user must
 * configure an LLM in their settings.
 */

import type { LLMConfig as SharedLLMConfig } from "@knowledge-world/shared";
import type { ConfigService } from "@knowledge-world/backend/dist/services/config-service.js";

/** Backend LLMConfig requires api_key as a non-optional string. */
export interface BackendLLMConfig {
  protocol: "openai" | "openai-responses" | "anthropic" | "google";
  provider: string;
  model: string;
  api_key: string;
  base_url: string;
  max_tokens?: number;
}

export async function resolveLlmConfig(
  userId: string,
  configService: ConfigService,
): Promise<BackendLLMConfig> {
  const userConfig: SharedLLMConfig = await configService.getEffectiveLLMConfig(userId);

  return {
    protocol: userConfig.protocol,
    provider: userConfig.provider,
    model: userConfig.model,
    api_key: userConfig.api_key ?? "",
    base_url: userConfig.base_url,
    max_tokens: userConfig.max_tokens,
  };
}
