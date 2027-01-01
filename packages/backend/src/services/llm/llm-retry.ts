// ---------------------------------------------------------------------------
// LLM 透明重试 fetch 包装器
//
// 双层重试：
// 1. **通用重试**（所有限 provider）：HTTP 429（读 Retry-After header）/ 502 / 503 / 504 /
//    网络瞬断（fetch reject）。指数退避，429 带 Retry-After 时按它退避。
// 2. **讯飞专用重试**（provider === "xunfei"）：HTTP 200 + body error.code === 10310
//    （讯飞 system busy 的特殊形态——HTTP 200 但 body 是错误结构，通用重试看 status
//    抓不到）。单独判定，与通用叠加。
// 3. **中转 relay 瞬态重试**（不限 provider）：HTTP 400 + body error.message 含
//    "No function call found for function call output"（V3b Loop 实证：opencode 中转
//    对 Responses item_reference 解析抖动——同形状请求有时成功有时被拒，请求本身无辜）。
//    精确串匹配，不扩大到其他 400。
//
// 不可重试（直接透传给 AI SDK）：401/403/其他 400/其他 4xx/2xx 成功。
//
// AI SDK 自带 maxRetries=2（3 次，2s/4s 退避）只重试 503，且预算耗尽后抛 RetryError
// → fullStream error part → 聊天框报错。本模块在 fetch 层透明重试（逻辑移植自
// cc-switch 工程 proxy/server.js 的 inspectBody + backoffForMs）：成功即返回 200，
// AI SDK 永远看不到可重试错误 → 不触发 AI SDK 自己的重试 → 聊天框不报错。
// 预算耗尽后透传最后一次响应，交给 AI SDK 处理（不吞错）。
//
// 配置：opts 参数显式传（由 llm.ts createModel 从 guard.config.ini 读入） > 环境变量
// （XUNFEI_RETRY_*，向后兼容）> 硬编码默认值。
// ---------------------------------------------------------------------------

import { logWarn } from "../logger.js";
import { LlmProxyError } from "./proxy-fetch.js";

type FetchFunction = typeof globalThis.fetch;

/** 触发讯飞专用重试的 provider 白名单（200+body 10310 形态只讯飞有）。 */
const XUNFEI_PROVIDERS = new Set(["xunfei"]);
/** 讯飞 system busy 的 body error.code。 */
const XUNFEI_BUSY_BODY_ERROR_CODES = new Set([10310]);

interface RetryOptions {
  provider?: string;
  maxAttempts?: number;
  backoffMs?: number;
  backoffMaxMs?: number;
}

function resolveTiming(opts: RetryOptions) {
  const maxAttempts = Math.max(0, opts.maxAttempts ?? (Number(process.env.XUNFEI_RETRY_MAX_ATTEMPTS) || 5));
  const backoffBase = opts.backoffMs ?? (Number(process.env.XUNFEI_RETRY_BACKOFF_MS) || 1000);
  const backoffMax = opts.backoffMaxMs ?? (Number(process.env.XUNFEI_RETRY_BACKOFF_MAX_MS) || 16000);
  return { maxAttempts, backoffBase, backoffMax };
}

function backoffDelayMs(attempt: number, backoffBase: number, backoffMax: number): number {
  // 指数退避：1x, 2x, 4x, 8x, 16x ...，封顶 backoffMax。对齐 cc-switch（1/2/4/8/16s）。
  return Math.min(backoffBase * 2 ** (attempt - 1), backoffMax);
}

function abortError(): Error {
  const e = new Error("Aborted");
  e.name = "AbortError";
  return e;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const onAbort = () => {
      clearTimeout(t);
      reject(abortError());
    };
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * 判断响应是否为可重试的讯飞错误（content-type 是 JSON 且 body error.code 命中白名单）。
 * 对 SSE 流式响应（text/event-stream）直接返回 false，不读 body、不 clone，流式不受影响。
 * 只在确定是 JSON 时 clone + 读取，原始 response body 不消费，可完整返回给 AI SDK。
 */
async function isRetryableXunfeiError(response: Response): Promise<boolean> {
  const ct = response.headers.get("content-type") ?? "";
  if (!ct.includes("json")) return false;
  const clone = response.clone();
  try {
    const parsed = JSON.parse(await clone.text()) as { error?: { code?: unknown } };
    const code = parsed?.error?.code;
    return code != null && XUNFEI_BUSY_BODY_ERROR_CODES.has(Number(code));
  } catch {
    return false;
  }
}

/** 触发中转 relay 瞬态重试的 body message 子串（精确匹配，不扩大）。 */
const RELAY_STALE_CALL_MESSAGE = "No function call found for function call output";

/**
 * 中转瞬态类的单请求重试上限（V3b Loop 实证：74 连败——持续坏时循环内永不恢复，
 * 与 429/瞬断"等一会儿就好"不同。5 次（约 31s）不清即快速失败、可见，不烧 200 次预算黑洞）。
 */
const RELAY_STALE_CALL_MAX_TRIES = 5;

/**
 * 判断是否为可重试的中转瞬态错误：HTTP 400 + JSON body error.message 命中。
 * SSE 流式不可能是 400（400 都是短 JSON），照抄讯飞判定的 clone+读 body 模式，
 * 原始 response 不消费，可完整返回。
 */
async function isRetryableRelayStaleCall(response: Response): Promise<boolean> {
  if (response.status !== 400) return false;
  const ct = response.headers.get("content-type") ?? "";
  if (!ct.includes("json")) return false;
  const clone = response.clone();
  try {
    const parsed = JSON.parse(await clone.text()) as { error?: { message?: unknown } };
    const msg = parsed?.error?.message;
    return typeof msg === "string" && msg.includes(RELAY_STALE_CALL_MESSAGE);
  } catch {
    return false;
  }
}

/** 可重试的 HTTP status（通用重试，不限 provider）。 */
const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);

/**
 * 判断响应是否为可重试的通用错误（看 HTTP status）。
 * 429/502/503/504 可重试；401/403/400/其他 4xx/2xx 不可重试。
 * 不读 body（通用重试靠 status，避免消费 SSE body）。
 */
function isRetryableGenericStatus(response: Response): boolean {
  return RETRYABLE_STATUS.has(response.status);
}

/**
 * 从 429 响应读 Retry-After header（秒数或 HTTP date）。返回退避毫秒数。
 * 无 Retry-After 或解析失败返回 null（调用方 fallback 到指数退避）。
 */
function retryAfterMs(response: Response): number | null {
  const header = response.headers.get("retry-after");
  if (!header) return null;
  // 数字形式：秒
  const asNum = Number(header);
  if (!Number.isNaN(asNum) && asNum >= 0) {
    return Math.min(asNum * 1000, 60_000); // 上限 60s，避免过长退避
  }
  // HTTP date 形式
  const asDate = Date.parse(header);
  if (!Number.isNaN(asDate)) {
    return Math.min(Math.max(0, asDate - Date.now()), 60_000);
  }
  return null;
}

/**
 * 包裹一个 fetch 函数，对 LLM 可重试错误（429/5xx/网络瞬断 + 讯飞 10310）做指数
 * 退避重试。maxAttempts=0 时不重试（直接透传）。预算耗尽后透传最后一次响应，
 * 交给 AI SDK 处理（不吞错）。每次尝试（含重试）都经过 inner（即 createLoggingFetch），
 * 所以每次都有日志。abort 期间立即停止。
 */
export function createRetryingFetch(inner: FetchFunction, opts: RetryOptions): FetchFunction {
  const { maxAttempts, backoffBase, backoffMax } = resolveTiming(opts);
  // maxAttempts=0：完全不重试，零开销透传
  if (maxAttempts <= 0) return inner;
  const isXunfei = !!opts.provider && XUNFEI_PROVIDERS.has(opts.provider);

  return async (input, init) => {
    let last: Response | null = null;
    let relayTries = 0;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      // 循环顶检查：sleep 期间被 abort 会先抛，这里是防御性兜底
      if (init?.signal?.aborted) throw abortError();

      // fetch reject（网络瞬断）也算可重试，但 AbortError 立即 re-throw 不重试
      let response: Response;
      try {
        response = await inner(input, init);
      } catch (err) {
        // AbortError 是用户/调用方主动取消，立即抛出，不重试
        if (err instanceof LlmProxyError || (err instanceof Error && err.name === "AbortError")) throw err;
        last = null;
        if (attempt < maxAttempts) {
          logWarn("[llm-fetch] network error, retrying", {
            attempt, maxAttempts,
            provider: opts.provider,
            err: err instanceof Error ? err.message : String(err),
          });
          await sleep(backoffDelayMs(attempt, backoffBase, backoffMax), init?.signal ?? undefined);
          continue;
        }
        throw err;
      }
      last = response;

      // 判定可重试：通用 status（429/5xx）/ 讯飞专用（200+body 10310）/ 中转瞬态（400+stale-call）
      const genericRetryable = isRetryableGenericStatus(response);
      const xunfeiRetryable = isXunfei ? await isRetryableXunfeiError(response) : false;
      const relayRetryable = !genericRetryable && !xunfeiRetryable
        ? await isRetryableRelayStaleCall(response)
        : false;
      if (!genericRetryable && !xunfeiRetryable && !relayRetryable) return response;
      // 中转瞬态单独封顶：持续坏时循环内不恢复（74 连败实证），不清即放行失败
      if (relayRetryable) {
        relayTries++;
        if (relayTries >= RELAY_STALE_CALL_MAX_TRIES) {
          logWarn("[llm-fetch] relay stale-call still failing after cap, passing through to AI SDK", {
            tries: relayTries,
            status: response.status,
            provider: opts.provider,
          });
          return response;
        }
      }

      logWarn("[llm-fetch] retryable error, retrying", {
        attempt, maxAttempts,
        status: response.status,
        provider: opts.provider,
        kind: xunfeiRetryable ? "xunfei-10310" : relayRetryable ? "relay-stale-call" : "generic",
      });

      if (attempt < maxAttempts) {
        // 429 优先用 Retry-After header 退避，否则指数退避
        const delay = (genericRetryable && response.status === 429)
          ? (retryAfterMs(response) ?? backoffDelayMs(attempt, backoffBase, backoffMax))
          : backoffDelayMs(attempt, backoffBase, backoffMax);
        await sleep(delay, init?.signal ?? undefined);
      }
    }
    // 重试预算耗尽：返回最后一次响应，交给 AI SDK 处理
    logWarn("[llm-fetch] retry budget exhausted, passing through to AI SDK", {
      maxAttempts,
      status: last?.status,
      provider: opts.provider,
    });
    return last!;
  };
}
