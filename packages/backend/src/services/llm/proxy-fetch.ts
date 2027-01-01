import { AsyncLocalStorage } from "node:async_hooks";
import { ProxyAgent, fetch as undiciFetch } from "undici";

const DEFAULT_GOOGLE_HOST = "generativelanguage.googleapis.com";

const PROXY_MESSAGES = {
  invalid: "模型代理地址无效，请在模型设置中检查代理协议、地址和端口。",
  unreachable: "无法连接模型代理，请检查代理服务是否已启动、地址和端口是否正确。",
  auth: "模型代理拒绝连接（HTTP 407），请检查代理身份验证设置。",
  rejected: "模型代理拒绝建立连接，请检查代理规则和模型服务地址。",
};

/** Only this safe message may travel to chat/trace: proxy URLs can contain credentials. */
export class LlmProxyError extends Error {
  constructor(reason: keyof typeof PROXY_MESSAGES) {
    super(PROXY_MESSAGES[reason]);
    this.name = "LlmProxyError";
  }
}

const PROXY_CONNECT_ERRORS = new Set(["ECONNREFUSED", "ENOTFOUND", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);

function classifyProxyFailure(err: unknown): LlmProxyError | undefined {
  if (!(err instanceof Error) || err.name === "AbortError") return;
  // undici 7 wraps CONNECT refusals in fetch failed → DOMException → RequestAbortedError.
  // UND_ERR_ABORTED alone can also mean that the user stopped the request.
  let cause = err.cause;
  for (let depth = 0; depth < 2 && cause instanceof Error; depth++, cause = cause.cause) {
    if (!("code" in cause) || typeof cause.code !== "string") continue;
    if (PROXY_CONNECT_ERRORS.has(cause.code)) return new LlmProxyError("unreachable");
    if (cause.code === "UND_ERR_ABORTED") {
      const match = /^Proxy response \((\d{3})\) !== 200 when HTTP Tunneling$/.exec(cause.message);
      if (match) return new LlmProxyError(match[1] === "407" ? "auth" : "rejected");
    }
  }
}

function createProxyAgent(url: string): ProxyAgent {
  try {
    return new ProxyAgent(url);
  } catch {
    throw new LlmProxyError("invalid");
  }
}

/** 宽松的 fetch 签名：桥接 undici 与 DOM 两套 Response 类型，避免泛型冲突。 */
export type FetchFn = (input: unknown, init?: unknown) => Promise<unknown>;

export interface GoogleFetchRouterOptions {
  proxyUrl?: string;
  endpointHost?: string;
  proxyFetch?: FetchFn;
}

export interface HostProxyFetchOptions {
  baseFetch: FetchFn;
  proxyFetch?: FetchFn;
  proxyUrl: string;
  host: string;
}

/** 纯函数：返回一个 fetch，命中 host 走 proxyFetch(+dispatcher)，否则 baseFetch 透传。 */
export function buildHostProxyFetch(opts: HostProxyFetchOptions): FetchFn {
  const { baseFetch, host, proxyUrl } = opts;
  const proxyFetch: FetchFn = (opts.proxyFetch ?? undiciFetch) as FetchFn;
  const proxyAgent = createProxyAgent(proxyUrl);

  return async (input, init) => {
    let target: string | null = null;
    try {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as { url?: string }).url;
      if (raw !== undefined) target = new URL(raw).host;
    } catch {
      target = null;
    }
    if (target === host) {
      try {
        return await proxyFetch(input, { ...((init ?? {}) as Record<string, unknown>), dispatcher: proxyAgent });
      } catch (err) {
        throw classifyProxyFailure(err) ?? err;
      }
    }
    return baseFetch(input, init);
  };
}

// Google SDK uses global fetch. Keep routes local to each asynchronous SDK call;
// other clients and the model picker must never inherit a Google proxy.
const routes = new AsyncLocalStorage<FetchFn>();
let active: { base: typeof fetch; wrapper: typeof fetch; count: number } | undefined;

export async function withGoogleFetchRouter<T>(
  options: GoogleFetchRouterOptions, call: () => Promise<T>,
): Promise<T> {
  const proxyUrl = options.proxyUrl?.trim();
  if (!proxyUrl) return call();
  const base = active?.base ?? globalThis.fetch;
  const route = buildHostProxyFetch({
    baseFetch: base as FetchFn, proxyUrl, host: options.endpointHost || DEFAULT_GOOGLE_HOST,
    proxyFetch: options.proxyFetch,
  });
  if (!active) {
    const wrapper: typeof fetch = (input, init) => {
      const current = routes.getStore();
      return current ? current(input, init) as Promise<Response> : base(input, init);
    };
    active = { base, wrapper, count: 0 };
    globalThis.fetch = wrapper;
  }
  active.count++;
  try {
    return await routes.run(route, call);
  } finally {
    if (--active.count === 0) {
      if (globalThis.fetch === active.wrapper) globalThis.fetch = active.base;
      active = undefined;
    }
  }
}
