import {
  isThinkingLevelAllowed, LLMConfigFileSchema, LlmConnectionFileSchema, upgradeLlmConnectionFile,
  type LlmConnection, type LlmModel,
} from "@knowledge-world/shared";
import type { PublicLlmConnection } from "../../services/api/llm-connections.js";
import type { LLMPreset } from "../../data/llm-presets.js";

export function editableConnection({ id: _id, has_api_key: _key, ...connection }: PublicLlmConnection): LlmConnection {
  return connection;
}

export function presetConnection(preset?: LLMPreset): LlmConnection {
  if (!preset) return {
    name: "", base_url: "", provider: "custom", protocol: "openai", default_model: "", models: [{ model: "" }],
  };
  const { model, max_tokens, proxy_url, ...connection } = preset.config;
  return {
    ...connection, name: preset.configName, default_model: model,
    // Some presets specify more output tokens than the Google adapter accepts.
    models: [{ model, ...(max_tokens && { max_tokens: connection.protocol === "google" ? Math.min(65536, max_tokens) : max_tokens }), proxy_url }],
  };
}

export function importConnection(json: string): LlmConnection {
  const payload: unknown = JSON.parse(json);
  const current = LlmConnectionFileSchema.safeParse(upgradeLlmConnectionFile(payload));
  if (current.success) return { ...current.data.config, name: current.data.name, api_key: undefined };
  const { name, config } = LLMConfigFileSchema.parse(payload);
  const { model, max_tokens, thinking_mode, thinking_budget, thinking_effort, vision, proxy_url, ...connection } = config;
  return {
    ...connection, name, api_key: undefined, default_model: model,
    models: [{ model, max_tokens, thinking_mode, thinking_budget, thinking_effort, vision, proxy_url }],
  };
}

// Copy the model fields only. Keep the template intact while the user types a partial ID.
export function modelForId(template: LlmModel, id: string, protocol: LlmConnection["protocol"]): LlmModel {
  const row = { ...template, model: id.trim() };
  if (row.thinking_effort && !isThinkingLevelAllowed(row.model, row.thinking_effort, protocol)) {
    delete row.thinking_effort;
  }
  return row;
}

export function replaceModel(connection: LlmConnection, index: number, row: LlmModel): LlmConnection {
  return {
    ...connection,
    default_model: connection.default_model === connection.models[index].model ? row.model : connection.default_model,
    models: connection.models.map((old, i) => i === index ? row : old),
  };
}
