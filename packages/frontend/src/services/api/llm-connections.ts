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
