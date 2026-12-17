import { createHash } from "node:crypto";
import {
  CURRENT_CONFIG_VERSION, UserConfigSchema, UserConnectionConfigSchema, type LLMConfig, type LlmConnection,
  type UserConnectionConfig,
} from "@knowledge-world/shared";
import { upgradeSingleConfigData } from "./pure.js";

// Older seed code stamped both legacy and connection settings with map data version 17.
const MISSTAMPED_SEED_SETTINGS_VERSION = 17;

export function legacyConnectionId(name: string): string {
  return "legacy-" + createHash("sha256").update("kw-llm-connection:" + name).digest("hex");
}

export function legacyConnection(name: string, config: LLMConfig): LlmConnection {
  const { model, max_tokens, thinking_mode, thinking_budget, thinking_effort, vision, ...connection } = config;
  return {
    ...connection, name, default_model: model,
    models: [{ model, max_tokens, thinking_mode, thinking_budget, thinking_effort, vision }],
  };
}

/** Runtime shape for valid older settings, including values that V16 can no longer write. */
export function legacyConnectionSettings(raw: Record<string, unknown>): UserConnectionConfig {
  const old = UserConfigSchema.parse(upgradeSingleConfigData(raw));
  const llms = Object.fromEntries(Object.entries(old.llms ?? {}).map(([name, config]) =>
    [legacyConnectionId(name), legacyConnection(name, config)]));
  let contentGen: UserConnectionConfig["content_gen"];
  if (old.content_gen) {
    const { visual_review_llm: oldVisual, ...otherGenSettings } = old.content_gen;
    contentGen = otherGenSettings;
    if (oldVisual) {
      const configId = legacyConnectionId(oldVisual);
      contentGen.visual_review_model = { config_id: configId, model: llms[configId]?.default_model || oldVisual };
    }
  }
  return {
    ...old,
    _version: CURRENT_CONFIG_VERSION,
    llms,
    active_llm: old.active_llm ? legacyConnectionId(old.active_llm) : undefined,
    content_gen: contentGen,
  };
}

export function isLegacyConnectionSettings(raw: Record<string, unknown>): boolean {
  return raw._version === undefined
    || raw._version === MISSTAMPED_SEED_SETTINGS_VERSION
    || (typeof raw._version === "number" && Number.isInteger(raw._version) && raw._version >= 1 && raw._version < CURRENT_CONFIG_VERSION);
}

export function upgradeConnectionConfig(raw: Record<string, unknown>): UserConnectionConfig {
  if (raw._version === CURRENT_CONFIG_VERSION) return UserConnectionConfigSchema.parse(raw);
  if (raw._version === MISSTAMPED_SEED_SETTINGS_VERSION) {
    const corrected = UserConnectionConfigSchema.safeParse({ ...raw, _version: CURRENT_CONFIG_VERSION });
    if (corrected.success) return corrected.data;
  }
  if (!isLegacyConnectionSettings(raw)) throw new Error("Unsupported settings version");
  const settings = legacyConnectionSettings(raw);
  for (const connection of Object.values(settings.llms)) {
    if (connection.protocol !== "google") continue;
    for (const model of connection.models) {
      // The old Google adapter omitted the output limit at this range.
      if (model.max_tokens !== undefined && model.max_tokens > 65536) delete model.max_tokens;
    }
  }
  return UserConnectionConfigSchema.parse(settings);
}
