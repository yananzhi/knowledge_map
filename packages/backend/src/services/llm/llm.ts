import { createOpenAI } from "@ai-sdk/openai";
import { createAnthropic } from "@ai-sdk/anthropic";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import fse from "fs-extra";
import path from "node:path";
import { logInfo, logWarn, logError, redactApiKey, redactPath, isDebugLLM } from "../logger.js";
import { createRetryingFetch } from "./llm-retry.js";
import { createConcurrencyLimitedFetch, getLlmLimiter } from "./llm-concurrency.js";
import { turnTimingAls } from "./turn-timing-als.js";
import { guardConfig } from "../../agents/guard-config.js";
import { createGoogleLanguageModel } from "./llm-google.js";
import { injectProviderOptions } from "./provider-options-decorator.js";
import { buildOpenAIThinkingProviderOptions } from "./llm-thinking.js";
import type { ThinkingEffortLevel } from "@knowledge-world/shared";
import { ProxyAgent, fetch as undiciFetch } from "undici";
import { randomUUID } from "node:crypto";

export type { LanguageModelV3 } from "@ai-sdk/provider";

// ---------------------------------------------------------------------------
// Custom fetch interceptor — logs raw HTTP request/response to LLM provider
// for diagnosing proxy issues (e.g. huolilink returning non-standard responses)
//
// When LLM_FETCH_DUMP_DIR is set, large responses (>50KB) are saved to files
// in that directory for offline analysis (e.g. examining reasoning content).
// ---------------------------------------------------------------------------

const FETCH_DUMP_THRESHOLD_CHARS = 50_000;

function getFetchDumpDir(): string | null {
  return process.env.LLM_FETCH_DUMP_DIR || null;
}

type FetchFunction = typeof globalThis.fetch;

/** 构建对特定 host 走代理的 fetch（复用 proxy-fetch 的按 host 路由思路，但改为注入式，不改全局）。 */
function createHostProxyFetch(proxyUrl: string, targetHost: string, baseFetch: FetchFunction = globalThis.fetch as FetchFunction): FetchFunction {
  const agent = new ProxyAgent(proxyUrl);
  const proxyFetch = undiciFetch as unknown as FetchFunction;
  return async (input, init) => {
    let hostname: string | null = null;
    try {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as { url?: string }).url;
      if (raw !== undefined) hostname = new URL(raw).hostname;
    } catch {
      hostname = null;
    }
    if (hostname !== null && hostname === targetHost) {
      return proxyFetch(input as never, { ...(init as Record<string, unknown>), dispatcher: agent } as never) as Promise<Response>;
    }
    return baseFetch(input as never, init as never) as Promise<Response>;
  };
}

export function createLoggingFetch(baseFetch: FetchFunction = globalThis.fetch as FetchFunction): FetchFunction {  const debugLLM = isDebugLLM();

  return async (input, init) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : (input as { url: string }).url;

    // Estimate request size
    const bodyStr = init?.body
      ? (typeof init.body === "string" ? init.body : JSON.stringify(init.body))
      : "";
    const estimatedRequestTokens = Math.round(bodyStr.length / 3.5);
    // V3b 取证：LLM_FETCH_DUMP_ALL=1 时全量存请求体（默认关）。与响应 dump 同目录。
    if (process.env.LLM_FETCH_DUMP_ALL === "1" && bodyStr.length > 1000 && getFetchDumpDir()) {
      const ts = new Date().toISOString().replace(/[:.]/g, "-");
      const reqFile = path.join(getFetchDumpDir()!, `fetch-req-${ts}.json`);
      fse.ensureDir(getFetchDumpDir()!)
        .then(() => fse.writeFile(reqFile, bodyStr, "utf-8"))
        .catch(() => { /* 取证旁路失败不影响主流程 */ });
    }

    // Redact API key from Authorization header if present
    const authHeader = init?.headers
      ? (typeof init.headers === "object" && !Array.isArray(init.headers) && "authorization" in (init.headers as Record<string, string>))
        ? redactApiKey((init.headers as Record<string, string>).authorization)
        : undefined
      : undefined;

    if (debugLLM) {
      logInfo("[llm-fetch] REQUEST (debug)", {
        url,
        body_chars: bodyStr.length,
        estimated_request_tokens: estimatedRequestTokens > 0 ? estimatedRequestTokens : undefined,
        method: init?.method ?? "POST",
        auth_header: authHeader,
      });
    } else {
      logInfo("[llm-fetch] REQUEST", {
        url,
        body_chars: bodyStr.length,
        estimated_request_tokens: estimatedRequestTokens > 0 ? estimatedRequestTokens : undefined,
        method: init?.method ?? "POST",
      });
    }

    const startTime = Date.now();
    let response: Response;
    try {
      response = await baseFetch(input as never, init as never) as Response;
    } catch (err) {
      logError("[llm-fetch] NETWORK_ERROR", {
        url,
        error: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - startTime,
      });
      throw err;
    }

    const durationMs = Date.now() - startTime;

    // Turn timing: report REQUEST->first-response-header duration back to the
    // current turn's agent-flow via AsyncLocalStorage (no signature changes).
    // If no turn is in flight (e.g. title/guidance generation, or ALS context
    // lost across SDK awaits), getStore() is undefined - silently skipped.
    const timingStore = turnTimingAls.getStore();
    if (timingStore?.onLlmConnect) {
      timingStore.onLlmConnect(timingStore.currentStep, durationMs);
    }

    // Collect response headers (available immediately, no body read needed)
    const responseHeaders: Record<string, string> = {};
    response.headers.forEach((v, k) => { responseHeaders[k] = v; });

    // Log initial response metadata (status, headers, timing) immediately.
    // Body content (preview, last_sse_event, dump) is logged asynchronously
    // in the background so that we return the response to the caller without
    // waiting for the full body to be consumed — critical for SSE streaming
    // where the body arrives incrementally over seconds/minutes.
    const isSSEResponse = responseHeaders["content-type"]?.includes("text/event-stream") ?? false;

    if (debugLLM) {
      logInfo("[llm-fetch] RESPONSE (debug)", {
        url,
        status: response.status,
        statusText: response.statusText,
        durationMs,
        response_headers: responseHeaders,
        is_sse: isSSEResponse,
      });
    } else {
      // Production: only log essential metadata, skip full headers
      logInfo("[llm-fetch] RESPONSE", {
        url,
        status: response.status,
        durationMs,
        is_sse: isSSEResponse,
      });
    }

    // Fire-and-forget: read clone body in background for extended logging.
    // This must NOT block the return of the original response, or SSE
    // streaming is destroyed (the caller sees all text at once after the
    // stream ends instead of chunks arriving in real-time).
    const cloned = response.clone();
    cloned.text().then((responseBodyText) => {
      // For long responses, extract the last SSE event (usually message_delta with stop_reason)
      let lastSSEEvent = "";
      if (responseBodyText.length > 10000) {
        const lines = responseBodyText.split("\n");
        for (let i = lines.length - 1; i >= 0; i--) {
          if (lines[i].startsWith("data: ")) {
            lastSSEEvent = lines[i].slice(6).trim();
            break;
          }
        }
      }

      if (debugLLM) {
        // Verbose mode: log body preview and last SSE event
        logInfo("[llm-fetch] RESPONSE_BODY (debug)", {
          url,
          body_chars: responseBodyText.length,
          body_preview: responseBodyText.slice(0, 500),
          has_error: responseBodyText.includes("error") || response.status >= 400,
          last_sse_event: lastSSEEvent || undefined,
        });
      } else {
        // Production: only log metadata, no body content
        logInfo("[llm-fetch] RESPONSE_BODY", {
          url,
          body_chars: responseBodyText.length,
          has_error: responseBodyText.includes("error") || response.status >= 400,
          last_sse_event: lastSSEEvent || undefined,
        });
      }

      // Dump large responses to file for offline analysis (reasoning content, etc.)
      const dumpDir = getFetchDumpDir();
      // V3b Loop 取证：4xx/5xx 时连请求体一起落盘（只含 prompt/工具参数，无密钥），
      // 否则只凭 body_chars 猜不出"发了什么被拒"。与响应 dump 同门控，生产无影响。
      if (dumpDir && (responseBodyText.length > FETCH_DUMP_THRESHOLD_CHARS || response.status >= 400)) {
        const ts = new Date().toISOString().replace(/[:.]/g, "-");
        const statusSuffix = response.status !== 200 ? `-${response.status}` : "";
        const fileName = `fetch-dump-${ts}${statusSuffix}.txt`;
        const filePath = path.join(dumpDir, fileName);
        const reqBodyFile = response.status >= 400
          ? path.join(dumpDir, `fetch-dump-${ts}${statusSuffix}.req.json`)
          : null;
        fse.ensureDir(dumpDir)
          .then(() => fse.writeFile(filePath, responseBodyText, "utf-8"))
          .then(() => (reqBodyFile && bodyStr ? fse.writeFile(reqBodyFile, bodyStr, "utf-8") : undefined))
          .then(() => logInfo("[llm-fetch] DUMPED", { filePath: redactPath(filePath, dumpDir), body_chars: responseBodyText.length }))
          .catch((dumpErr) => logError("[llm-fetch] DUMP_FAILED", {
            error: dumpErr instanceof Error ? dumpErr.message : String(dumpErr),
          }));
      }
    }).catch((err) => {
      // Some responses may not be cloneable or readable — skip body logging (non-critical)
      logWarn("[llm-fetch] RESPONSE_BODY read failed (non-critical, response still returned to caller)", {
        url,
        err: err instanceof Error ? err.message : String(err),
      });
    });

    return response;
  };
}

export interface LLMConfig {
  protocol: "openai" | "openai-responses" | "anthropic" | "google";
  provider: string;
  model: string;
  api_key: string;
  base_url: string;
  max_tokens?: number;
  /** Configured model context window; absent means budget diagnostics cannot classify pressure. */
  context_window_tokens?: number;
  thinking_mode?: "auto" | "enabled" | "disabled";
  thinking_budget?: number;
  /** 思考强度档位（openai 系；缺席= catalog 默认；语义见 shared thinking.ts）。 */
  thinking_effort?: ThinkingEffortLevel;
  proxy_url?: string;
  /** Responses API storage mode (protocol="openai-responses" only).
   *  false → stateless: resend full function_call each turn instead of item_reference.
   *  Required for stateless relay endpoints (e.g. opencode.ai/zen/go + MUSE Spark). */
  openai_store?: boolean;
  /** 图片输入能力声明（2026-09-28 chat images；语义见 shared LLMConfigSchema.vision）。
   *  false + 带图发送 → chatStream 直接拒收；缺席 → 放行（老配置兼容）。 */
  vision?: boolean;
}

/**
 * Known provider presets — base_url values match what users copy from official docs.
 * Users select a provider → system auto-fills protocol + base_url + model.
 * No /v1 is appended in presets; createModel handles it based on protocol:
 *   - Anthropic protocol: auto-append /v1 (SDK requires baseURL + /messages → /v1/messages)
 *   - OpenAI protocol: use as-is (providers have different formats: /v1, /v2, /v3, or none)
 */
export const PROVIDER_PRESETS: Record<string, Record<string, { protocol: string; base_url: string; model?: string }>> = {
  deepseek: {
    openai:    { protocol: "openai",    base_url: "https://api.deepseek.com" },
    anthropic: { protocol: "anthropic", base_url: "https://api.deepseek.com/anthropic" },
  },
  "opencode-go": {
    openai:           { protocol: "openai",            base_url: "https://opencode.ai/zen/go/v1" },
    "openai-responses": { protocol: "openai-responses", base_url: "https://opencode.ai/zen/go/v1" },
  },
  volcengine: { // 方舟（豆包/字节）
    openai:    { protocol: "openai",    base_url: "https://ark.cn-beijing.volces.com/api/coding/v3" },
    anthropic: { protocol: "anthropic", base_url: "https://ark.cn-beijing.volces.com/api/coding" },
  },
  openai: {
    openai:    { protocol: "openai",    base_url: "https://api.openai.com/v1" },
  },
  anthropic: {
    anthropic:  { protocol: "anthropic", base_url: "https://api.anthropic.com" },
  },
};

/** openai-responses 协议的 base_url 归一化：剥掉误粘的尾部 "/responses"（含尾部斜杠）。
 *  SDK 的 responses() 内部固定拼 Config.url({ path: "/responses" })，若不剥会拼成 /responses/responses。 */
export function normalizeResponsesBaseUrl(baseUrl: string): string {
  let normalized = baseUrl.replace(/\/+$/, "");
  // 用户可能误粘完整端点（…/v1/responses）甚至重复多次（…/v1/responses/responses）。
  // 必须把尾部 /responses 段剥净，否则与 SDK 自动追加的 /responses 叠加成双段。
  normalized = normalized.replace(/(\/responses)+$/, "");
  return normalized.replace(/\/+$/, "");
}

// ---------------------------------------------------------------------------
// opencode Go 网关会话头（https://opencode.ai/docs/go/#where-can-i-use-it）。
// 网关要求客户端自标识 UA + 每个会话稳定的 x-opencode-session（用于路由与
// prompt 缓存）；缺失时网关 400 拒绝（"missing x-opencode-session and cannot
// be routed efficiently"）。
// ---------------------------------------------------------------------------

const OPENCODE_USER_AGENT = "knowledge-map/1.0";

let opencodeSessionId: string | null = null;

/** 进程内稳定的 opencode 会话 ID（同一进程的请求共享，满足网关路由/缓存需求）。 */
export function getOpencodeSessionId(): string {
  if (!opencodeSessionId) opencodeSessionId = randomUUID();
  return opencodeSessionId;
}

export function isOpencodeGoEndpoint(provider: string, baseUrl: string): boolean {
  // provider 写法多样（"opencode-go"、DEV 的 "open code go" 等），归一化后判断；
  // base_url 兜底覆盖自定义域名镜像。
  const norm = provider.trim().toLowerCase().replace(/[\s_-]+/g, "");
  return norm.includes("opencode") || baseUrl.includes("opencode.ai/zen/go");
}

/** opencode-go 端点返回会话头；其他 provider 返回 undefined（保持 SDK 默认行为）。 */
export function buildOpencodeGoHeaders(
  provider: string, baseUrl: string,
): Record<string, string> | undefined {
  if (!isOpencodeGoEndpoint(provider, baseUrl)) return undefined;
  return {
    "x-opencode-session": getOpencodeSessionId(),
    "User-Agent": OPENCODE_USER_AGENT,
  };
}

/**
 * api_key 进入 HTTP header 前的 ByteString 预检（与 undici webidl ByteString
 * converter 同判定：任一 UTF-16 码元 charCode>255 即拒收）。
 *
 * 中文（如「你」U+4F60）与 emoji（UTF-16 代理对，两个码元均 >255）若直接进 header，
 * undici 只会抛 "Cannot convert argument to a ByteString because the character at
 * index 7 has a value of 20320..."（指数+编码值，用户无从行动）。这里抛带
 * 「字符 + 第几个 + U+hex + 怎么办」的可操作错误。Latin-1 补充字符（ä=228 等）
 * 合法放行。按码点迭代展示（emoji 回显完整字符、位置按用户感知的字符数）；
 * 接受/拒绝判定与逐码元版本等价（BMP 码点值即码元值；astral/孤立代理的码元
 * 恒 >255 且码点恒 >255）。
 */
export function assertApiKeyByteSafe(apiKey: string): void {
  let pos = 0;
  for (const ch of apiKey) {
    pos += 1;
    const cp = ch.codePointAt(0)!;
    if (cp > 255) {
      throw new Error(
        `API Key 含有不受支持的字符「${ch}」（第 ${pos} 个字符，U+${cp.toString(16).toUpperCase().padStart(4, "0")}）：` +
          `HTTP 请求头只接受英文/拉丁字符，请检查 API Key 是否混入了中文等字符`,
      );
    }
  }
}

export interface CreateModelOptions {
  /** Explicit transport retry budget for bounded auxiliary calls. Zero disables retries. */
  readonly retryMaxAttempts?: number;
  /** Use protocol-compatible low thinking settings for a bounded auxiliary call. */
  readonly auxiliaryLowThinking?: boolean;
}

export function createModel(llmConfig: LLMConfig, override?: LanguageModelV3, options: CreateModelOptions = {}): LanguageModelV3 {
  if (override) return override;
  // api_key 最终会被 AI SDK 拼进 Authorization/x-api-key 请求头；含中文等字符时
  // 与 list-models 同理炸出 undici ByteString 原错。这里提前 fail-fast，给可操作错误。
  // LLMConfig 类型上 api_key 必填，但调用方多处 `as any` 传参，运行时可能 undefined——
  // 空串是合法 ByteString，兜底后跳过校验（行为与之前一致，错误仍由 SDK/网络层报出）。
  assertApiKeyByteSafe(llmConfig.api_key ?? "");

  let baseURL = llmConfig.base_url.replace(/\/+$/, "");

  if (llmConfig.protocol === "google") {
    logInfo("[llm] createModel: protocol=google", {
      model: llmConfig.model,
      baseURL,
      originalBaseURL: llmConfig.base_url,
      hasProxy: llmConfig.proxy_url ? true : undefined,
      thinkingMode: llmConfig.thinking_mode,
    });
    return createGoogleLanguageModel({
      apiKey: llmConfig.api_key,
      model: llmConfig.model,
      baseUrl: baseURL,
      maxTokens: llmConfig.max_tokens,
      thinkingMode: llmConfig.thinking_mode ?? "auto",
      thinkingBudget: llmConfig.thinking_budget,
      proxyUrl: llmConfig.proxy_url,
      retryMaxAttempts: options.retryMaxAttempts,
      auxiliaryLowThinking: options.auxiliaryLowThinking,
    });
  }

  if (llmConfig.protocol === "anthropic") {
    // Anthropic SDK does: baseURL + /messages
    // All Anthropic-compatible endpoints require /v1 before /messages.
    // Users copy base_url from docs without /v1 (e.g. .../anthropic, .../api/coding),
    // so we auto-append /v1 if not already present.
    if (!baseURL.endsWith("/v1")) {
      baseURL += "/v1";
    }

    logInfo("[llm] createModel: protocol=anthropic", {
      model: llmConfig.model,
      baseURL,
      originalBaseURL: llmConfig.base_url,
      hasProxy: llmConfig.proxy_url ? true : undefined,
    });
    const baseFetch = llmConfig.proxy_url?.trim()
      ? (() => {
          try {
            const host = new URL(baseURL).host;
            return createHostProxyFetch(llmConfig.proxy_url!.trim(), host);
          } catch {
            return undefined;
          }
        })()
      : undefined;
    const provider = createAnthropic({
      apiKey: llmConfig.api_key,
      baseURL,
      headers: buildOpencodeGoHeaders(llmConfig.provider, baseURL),
      fetch: createConcurrencyLimitedFetch(
        createRetryingFetch(createLoggingFetch(baseFetch), {
          provider: llmConfig.provider,
          maxAttempts: options.retryMaxAttempts ?? guardConfig.agentFlow.llmRetryMaxAttempts,
          backoffMs: guardConfig.agentFlow.llmRetryBackoffMs,
          backoffMaxMs: guardConfig.agentFlow.llmRetryBackoffMaxMs,
        }),
        getLlmLimiter(),
      ),
    });
    return provider(llmConfig.model);
  }

  // OpenAI protocol: use base_url as-is.
  // Providers have different URL formats (/v1, /v2, /v3, or no version).
  // Auto-appending /v1 broke Xunfei (/v2/v1 → HTML) and Volcengine (/v3/v1).

  const useResponsesApi = llmConfig.protocol === "openai-responses";
  if (useResponsesApi) {
    // Responses API 的 SDK path 固定为 /responses（createOpenAI.responses() 内部
    // 拼 baseURL + "/responses"）。用户常复制完整端点（…/v1/responses），
    // 这里防御性剥掉尾部 "/responses"（含尾部斜杠），避免拼成 /responses/responses。
    baseURL = normalizeResponsesBaseUrl(baseURL);
  }

  logInfo(`[llm] createModel: protocol=${llmConfig.protocol}`, {
    model: llmConfig.model,
    baseURL,
    originalBaseURL: llmConfig.base_url,
    useResponsesApi,
    openaiStore: llmConfig.openai_store,
    hasProxy: llmConfig.proxy_url ? true : undefined,
  });
  const openaiBaseFetch = llmConfig.proxy_url?.trim()
    ? (() => {
        try {
          const host = new URL(baseURL).host;
          return createHostProxyFetch(llmConfig.proxy_url!.trim(), host);
        } catch {
          return undefined;
        }
      })()
    : undefined;
  const provider = createOpenAI({
    apiKey: llmConfig.api_key,
    baseURL,
    headers: buildOpencodeGoHeaders(llmConfig.provider, baseURL),
    fetch: createConcurrencyLimitedFetch(
      createRetryingFetch(createLoggingFetch(openaiBaseFetch), {
        provider: llmConfig.provider,
        maxAttempts: options.retryMaxAttempts ?? guardConfig.agentFlow.llmRetryMaxAttempts,
        backoffMs: guardConfig.agentFlow.llmRetryBackoffMs,
        backoffMaxMs: guardConfig.agentFlow.llmRetryBackoffMaxMs,
      }),
      getLlmLimiter(),
    ),
  });
  const model = useResponsesApi ? provider.responses(llmConfig.model) : provider.chat(llmConfig.model);

  // providerOptions 注入（createModel 唯一入口，所有 streamText 调用点自动生效）：
  // - openai_store=false（无状态中转端点）→ 每轮回灌完整 function_call 而非 item_reference；
  // - thinking_effort（catalog 命中且非 omit）→ reasoningEffort（+responses 三件套）。
  // 合并为一次注入；decorator 语义补缺不抢权，调用点显式值优先。
  const thinkingInject = buildOpenAIThinkingProviderOptions({
    protocol: llmConfig.protocol,
    model: llmConfig.model,
    thinking_effort: llmConfig.thinking_effort,
  });
  const openaiInject: Record<string, unknown> = { ...(thinkingInject?.openai ?? {}) };
  if (useResponsesApi && llmConfig.openai_store === false) {
    openaiInject.store = false;
  }
  if (Object.keys(openaiInject).length > 0) {
    logInfo("[llm] createModel: injecting providerOptions", {
      model: llmConfig.model,
      fields: Object.keys(openaiInject),
    });
    return injectProviderOptions(model, { openai: openaiInject });
  }
  return model;
}
