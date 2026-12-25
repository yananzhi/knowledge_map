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
  const { model, max_tokens, thinking_mode, thinking_budget, thinking_effort, vision, proxy_url, ...connection } = config;
  return {
    ...connection, name, default_model: model,
    models: [{
      model, max_tokens, thinking_mode, thinking_budget, thinking_effort, vision,
      ...(proxy_url !== undefined ? { proxy_url } : {}),
    }],
  };
}

/** V16/V17 连接级 proxy_url → 迁移到每个模型（已有模型级 proxy_url 的保留）。 */
function migrateConnectionProxyToModels(raw: Record<string, unknown>): Record<string, unknown> {
  const llms = raw.llms;
  if (!llms || typeof llms !== "object" || Array.isArray(llms)) return raw;
  const nextLlms: Record<string, unknown> = {};
  for (const [id, rawConnection] of Object.entries(llms as Record<string, unknown>)) {
    if (!rawConnection || typeof rawConnection !== "object" || Array.isArray(rawConnection)) {
      nextLlms[id] = rawConnection;
      continue;
    }
    const { proxy_url: connectionProxy, ...connection } = rawConnection as Record<string, unknown>;
    if (typeof connectionProxy === "string" && connectionProxy.trim() && Array.isArray(connection.models)) {
      connection.models = connection.models.map(rawModel => {
        if (!rawModel || typeof rawModel !== "object" || Array.isArray(rawModel)) return rawModel;
        const model = rawModel as Record<string, unknown>;
        if (model.proxy_url !== undefined) return model;
        return { ...model, proxy_url: connectionProxy };
      });
    }
    nextLlms[id] = connection;
  }
  return { ...raw, llms: nextLlms };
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
  if (raw._version === 18) return UserConnectionConfigSchema.parse({ ...raw, _version: CURRENT_CONFIG_VERSION });
  if (raw._version === 16) {
    const migrated = migrateConnectionProxyToModels(raw);
    return UserConnectionConfigSchema.parse({ ...migrated, _version: CURRENT_CONFIG_VERSION });
  }
  if (raw._version === MISSTAMPED_SEED_SETTINGS_VERSION) {
    const migrated = migrateConnectionProxyToModels(raw);
    const corrected = UserConnectionConfigSchema.safeParse({ ...migrated, _version: CURRENT_CONFIG_VERSION });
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
