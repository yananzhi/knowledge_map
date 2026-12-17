import { ProxyAgent } from "undici";
import type { LLMConfig } from "./llm.js";
import { assertApiKeyByteSafe } from "./llm.js";

export interface ListModelsDeps {
  fetchFn?: typeof fetch;
  /** Optional abort signal — lets callers bound the request duration (timeout). */
  signal?: AbortSignal;
}

export interface ListModelsResult {
  ok: boolean;
  models: string[];
  error?: string;
}

export interface BuiltListRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  dispatcher?: unknown;
}

/** listAvailableModels 接受 LLMConfigSchema 解析结果（api_key 可能 undefined）。 */
export type ListModelsConfig = Omit<LLMConfig, "api_key"> & { api_key?: string };

/**
 * 各协议的 model 列表端点构筑（纯函数，便于单测）。
 *
 * api_key 会是 HTTP header 的值（`Bearer <key>` / `x-api-key` / `x-goog-api-key`）。
 * fetch 规范要求 header 值是 ByteString（每个字符 charCode ≤ 255）；api_key 混入
 * 中文等字符时 undici 只会抛 "Cannot convert argument to a ByteString because the
 * character at index 7 has a value of 20320 which is greater than 255"（指数 +
 * 编码值，用户无从行动）。这里提前校验，抛带「字符 + 第几个 + U+hex + 怎么办」
 * 的可操作错误。校验只按 charCode 判定：Latin-1 补充字符（ä=228 等）合法放行。
 */
export function buildListModelsRequest(config: ListModelsConfig, dispatcher?: unknown): BuiltListRequest {
  const base = config.base_url.replace(/\/+$/, "");
  const apiKey = config.api_key ?? "";
  assertApiKeyByteSafe(apiKey);

  if (config.protocol === "google") {
    // 仅在 /v1beta 是真实路径段时才视为已含前缀；避免 "/v1betalol" 这类
    // 恰好含子串的路径被误判（includes 过于宽松）。
    const url = hasV1BetaSegment(base) ? `${base}/models` : `${base}/v1beta/models`;
    return {
      url,
      method: "GET",
      headers: { "x-goog-api-key": apiKey },
      ...(dispatcher ? { dispatcher } : {}),
    };
  }

  if (config.protocol === "anthropic") {
    const url = base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`;
    return {
      url,
      method: "GET",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      ...(dispatcher ? { dispatcher } : {}),
    };
  }

  // openai 兼容（含 openai-responses：Responses API 的模型列表端点同样走 GET /models
  // 且 Bearer 认证，但与 SDK 的 /responses 会话端点不同，需先剥掉误粘的尾部 /responses）。
  const normalizedBase = config.protocol === "openai-responses" ? stripResponsesSuffix(base) : base;
  return {
    url: `${normalizedBase}/models`,
    method: "GET",
    headers: { Authorization: `Bearer ${apiKey}` },
    ...(dispatcher ? { dispatcher } : {}),
  };
}

/** 剥掉尾部重复的 "/responses" 段（含尾部斜杠）。仅 openai-responses 协议使用，
 *  避免拼成 /responses/models 或 /responses/models 前残留残余段。 */
function stripResponsesSuffix(base: string): string {
  let normalized = base.replace(/(\/responses)+$/, "");
  return normalized.replace(/\/+$/, "");
}

/** 判断 base_url 的路径中是否已有 "v1beta" 这一真实路径段（而非恰好含子串）。 */
function hasV1BetaSegment(base: string): boolean {
  try {
    const segments = new URL(base).pathname.split("/").filter(Boolean);
    return segments.includes("v1beta");
  } catch {
    // 无法解析的 base_url（如相对路径）退回到子串判断。
    return base.includes("/v1beta");
  }
}

/** 从各协议响应体中提取 model id 列表。 */
export function parseModelsBody(
  protocol: ListModelsConfig["protocol"],
  text: string,
): string[] {
  const json: unknown = JSON.parse(text);
  // 合法 JSON 但非对象（null / 数组 / 标量）→ 视为无数据。
  if (json === null || typeof json !== "object") return [];
  if (protocol === "google") {
    const models = (json as { models?: Array<{ name?: string }> }).models;
    if (!Array.isArray(models)) return [];
    return models
      .map((m) => m?.name ?? "")
      .filter((n) => n.startsWith("models/"))
      .map((n) => n.slice("models/".length));
  }
  const data = (json as { data?: Array<{ id?: string }> }).data;
  if (!Array.isArray(data)) return [];
  return data
    .map((m) => m?.id ?? "")
    .filter((n) => n.length > 0);
}

/**
 * 获取可用 model 列表。走独立 fetch（不经过 createLoggingFetch 全局链路，
 * 避免对非 LLM 调用引入日志噪音）。proxy_url 存在时对目标端点注入 ProxyAgent dispatcher。
 */
export async function listAvailableModels(
  config: ListModelsConfig,
  deps: ListModelsDeps = {},
): Promise<ListModelsResult> {
  const fetchFn = deps.fetchFn ?? globalThis.fetch;

  // ProxyAgent 构造可能因无效 proxy_url 抛错（如 "Invalid URL"）——必须在 try 内，
  // 以 return {ok:false} 形式透出，而不是让调用方接住一个同步异常。
  let req: BuiltListRequest;
  try {
    const dispatcher = config.proxy_url?.trim()
      ? new ProxyAgent(config.proxy_url.trim())
      : undefined;
    req = buildListModelsRequest(config, dispatcher);
  } catch (err) {
    return {
      ok: false,
      models: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }

  let res: Response;
  try {
    res = await fetchFn(req.url, {
      method: req.method,
      headers: req.headers,
      ...(req.dispatcher ? { dispatcher: req.dispatcher } : {}),
      ...(deps.signal ? { signal: deps.signal } : {}),
    });
  } catch (err) {
    return {
      ok: false,
      models: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const text = await res.text().catch(() => "");
  if (!res.ok) {
    return { ok: false, models: [], error: extractHttpError(text, res.status) };
  }

  // HTTP 200 但 body 携带 error 字段（部分网关用 200 + error 表示业务失败）：
  // 不能当作"空模型列表"成功返回，否则真实错误被吞成"未获取到模型"。
  const bodyError = errorMessageFromBody(text);
  if (bodyError) {
    return { ok: false, models: [], error: `HTTP 200: ${bodyError}` };
  }

  try {
    const models = parseModelsBody(config.protocol, text);
    return { ok: true, models };
  } catch (err) {
    return {
      ok: false,
      models: [],
      error: err instanceof Error ? err.message : "Invalid JSON response",
    };
  }
}

/** 从 JSON body 中提取 error 消息（支持 {error:{message}} 与 {error:"str"} 两种形态）。 */
function errorMessageFromBody(body: string): string | null {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return null;
  }
  if (json === null || typeof json !== "object") return null;
  const e = (json as { error?: { message?: string } | string }).error;
  if (typeof e === "string" && e.length > 0) return e;
  if (e && typeof e === "object" && typeof e.message === "string" && e.message.length > 0) {
    return e.message;
  }
  return null;
}

function extractHttpError(body: string, status: number): string {
  const msg = errorMessageFromBody(body);
  if (msg) return `HTTP ${status}: ${msg}`;
  const trimmed = body.trim();
  if (trimmed.length > 0 && trimmed.length <= 200) return `HTTP ${status}: ${trimmed}`;
  return `HTTP ${status}`;
}