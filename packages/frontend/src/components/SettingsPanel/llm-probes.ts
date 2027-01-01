import { useEffect, useRef, useState } from "react";
import { connectionModel, connectionProxyUrl, type LlmConnection, type LlmModel } from "@knowledge-world/shared";
import { connectionProbe, modelMetadataRequest } from "../../services/api/llm-connections.js";

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function testModel(userId: string, connection: LlmConnection, configId?: string, model?: string) {
  const payload = connectionModel(connection, model);
  const result = await connectionProbe<{ ok: boolean; error?: string }>(userId, "test-llm", {
    ...payload, use_config_id: configId,
  });
  if (!result.ok) throw new Error(result.error);
}

export function useModelList(userId: string, connection: LlmConnection, configId?: string) {
  const [list, setList] = useState<string[]>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const epoch = useRef(0);
  const { base_url, protocol, provider, api_key } = connection;
  const proxy = connectionProxyUrl(connection.proxy, "for_list");
  useEffect(() => {
    setList(undefined);
    setError("");
    setLoading(false);
    return () => { epoch.current++; };
  }, [base_url, protocol, provider, api_key, userId, configId, proxy]);

  async function refresh() {
    const request = ++epoch.current;
    setLoading(true);
    setError("");
    try {
      const result = await connectionProbe<{ ok: boolean; models?: string[]; error?: string }>(userId, "list-models", {
        base_url, protocol, provider, api_key: api_key || undefined, use_config_id: configId,
        proxy_url: proxy,
      });
      if (!result.ok) throw new Error(result.error);
      if (request === epoch.current) setList([...new Set(result.models?.map(id => id.trim()).filter(Boolean))]);
    } catch (err) {
      if (request === epoch.current) setError(errorText(err));
    } finally {
      if (request === epoch.current) setLoading(false);
    }
  }
  return { list, loading, error, refresh };
}

// Suggestions are derived from the current ID. Never carry a previous lookup across an ID change.
export function useModelSuggestions(userId: string, connection: LlmConnection, id: string) {
  const [suggestions, setSuggestions] = useState<Partial<LlmModel>>({});
  const { base_url, provider, protocol } = connection;
  useEffect(() => {
    setSuggestions({});
    if (!id) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      modelMetadataRequest(userId, id, { base_url, provider, protocol }).then(metadata => {
        if (!cancelled) setSuggestions(metadata);
      }).catch(() => { /* Metadata is optional, including offline. */ });
    }, 300);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [userId, id, base_url, provider, protocol]);
  return suggestions;
}

export function withSuggestions(row: LlmModel, suggestions: Partial<LlmModel>, protocol: string): LlmModel {
  const next = { ...row };
  if (!("context_window_tokens" in row) && suggestions.context_window_tokens
    && (!row.max_tokens || row.max_tokens < suggestions.context_window_tokens)) {
    next.context_window_tokens = suggestions.context_window_tokens;
  }
  if (!("max_tokens" in row) && suggestions.max_tokens
    && (protocol !== "google" || suggestions.max_tokens <= 65536)
    && (!next.context_window_tokens || suggestions.max_tokens < next.context_window_tokens)) {
    next.max_tokens = suggestions.max_tokens;
  }
  if (!("vision" in row) && suggestions.vision !== undefined) next.vision = suggestions.vision;
  return next;
}
