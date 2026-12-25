import type { LlmConnection } from "@knowledge-world/shared";
import { defaultTransport } from "./transport.js";

export interface PublicLlmConnection extends Omit<LlmConnection, "api_key"> {
  id: string;
  has_api_key: boolean;
}

export interface LlmConnectionsResponse {
  active_llm: string | null;
  connections: PublicLlmConnection[];
  migration_error?: "validation" | "write";
}

export interface ModelMetadataResponse {
  context_window_tokens?: number;
  max_tokens?: number;
  vision?: boolean;
}

/** 按模型 ID 尽力匹配默认参数；后端约定失败/未命中返回 {}，不会抛业务错误。 */
export function modelMetadataRequest(
  userId: string,
  model: string,
  connection: { base_url?: string; provider?: string; protocol?: string } = {},
): Promise<ModelMetadataResponse> {
  return defaultTransport().request("config:modelMetadata", {
    _url: `/api/config/model-metadata/${encodeURIComponent(userId)}`,
    _method: "POST", userId, model, ...connection,
  }) as Promise<ModelMetadataResponse>;
}

export function connectionRequest<T>(
  userId: string, suffix = "", method = "GET", body: Record<string, unknown> = {},
): Promise<T> {
  return defaultTransport().request("config:connections", {
    _url: `/api/config/${encodeURIComponent(userId)}/connections${suffix}`,
    _method: method, userId, ...body,
  }) as Promise<T>;
}

export function connectionProbe<T>(
  userId: string, action: "list-models" | "test-llm", config: Record<string, unknown>,
): Promise<T> {
  return defaultTransport().request("config:connectionProbe", {
    _url: `/api/config/${action}/${encodeURIComponent(userId)}`,
    _method: "POST", userId, ...config,
  }) as Promise<T>;
}
