import { ProxyAgent, fetch as undiciFetch } from "undici";

/**
 * 按 URL 主机名拦截的代理 fetch 包装。
 *
 * @google/genai SDK 内部直接调全局 fetch（无 per-client fetch 注入孔），而本项目
 * OpenAI/Anthropic 走注入 fetch。为了让 google 主机（或用户配置的 base_url 主机）能走
 * 代理，把全局 fetch 包一层：命中目标主机时改用 undici + ProxyAgent，其余 URL 原样透传。
 * 这样对项目内其他 fetch 调用零副作用（设计文档 §2.5）。
 *
 * 注意（已知限制）：走此路由的 google 请求不经 createLoggingFetch / createRetryingFetch /
 * 并发信号量链路（那些包装硬编码调用 globalThis.fetch，套进来会无限递归）。代理路由只管
 * 传输层；429 配额错误由上层 agent 可见。
 */

const DEFAULT_GOOGLE_HOST = "generativelanguage.googleapis.com";

/** 宽松的 fetch 签名：桥接 undici 与 DOM 两套 Response 类型，避免泛型冲突。 */
export type FetchFn = (input: unknown, init?: unknown) => Promise<unknown>;

export interface GoogleFetchRouterOptions {
  proxyUrl?: string;
  endpointHost?: string;
}

export interface BuildGoogleFetchRouterOptions {
  baseFetch: FetchFn;
  proxyFetch?: FetchFn;
  proxyUrl: string;
  host: string;
}

/** 纯函数：返回一个 fetch，命中 host 走 proxyFetch(+dispatcher)，否则 baseFetch 透传。 */
export function buildGoogleFetchRouter(opts: BuildGoogleFetchRouterOptions): FetchFn {
  const { baseFetch, host, proxyUrl } = opts;
  const proxyFetch: FetchFn = (opts.proxyFetch ?? undiciFetch) as FetchFn;
  const proxyAgent = new ProxyAgent(proxyUrl);

  return async (input, init) => {
    let hostname: string | null = null;
    try {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as { url?: string }).url;
      if (raw !== undefined) hostname = new URL(raw).hostname;
    } catch {
      hostname = null;
    }
    if (hostname !== null && hostname === host) {
      return proxyFetch(input, { ...((init ?? {}) as Record<string, unknown>), dispatcher: proxyAgent });
    }
    return baseFetch(input, init);
  };
}

let nativeFetch: FetchFn | null = null;
let installedProxyUrl: string | null = null;
let installedHost: string | null = null;

/**
 * 幂等安装全局 fetch 路由：只对目标主机走代理，其余主机透传原生 fetch。
 * 同一 (proxyUrl, host) 重复调用不重建；proxy_url 清除时恢复原生 fetch。
 */
export function installGoogleFetchRouter(opts: GoogleFetchRouterOptions): void {
  const proxyUrl = opts.proxyUrl?.trim();
  const host = opts.endpointHost?.trim() || DEFAULT_GOOGLE_HOST;

  if (!proxyUrl) {
    if (installedProxyUrl !== null && nativeFetch !== null) {
      globalThis.fetch = nativeFetch as typeof globalThis.fetch;
      installedProxyUrl = null;
      installedHost = null;
    }
    return;
  }

  if (nativeFetch === null) {
    nativeFetch = globalThis.fetch as FetchFn;
  }

  if (installedProxyUrl === proxyUrl && installedHost === host) return;

  const router = buildGoogleFetchRouter({ baseFetch: nativeFetch, proxyUrl, host });
  installedProxyUrl = proxyUrl;
  installedHost = host;
  globalThis.fetch = router as typeof globalThis.fetch;
}