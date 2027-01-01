import { AsyncLocalStorage } from "node:async_hooks";
import { ProxyAgent, fetch as undiciFetch } from "undici";

const DEFAULT_GOOGLE_HOST = "generativelanguage.googleapis.com";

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
  const proxyAgent = new ProxyAgent(proxyUrl);

  return async (input, init) => {
    let target: string | null = null;
    try {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as { url?: string }).url;
      if (raw !== undefined) target = new URL(raw).host;
    } catch {
      target = null;
    }
    if (target === host) {
      return proxyFetch(input, { ...((init ?? {}) as Record<string, unknown>), dispatcher: proxyAgent });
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
