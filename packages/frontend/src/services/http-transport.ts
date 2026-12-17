/**
 * HTTP Transport — browser / server mode.
 *
 * Uses `fetch` for request-response calls and SSE (ReadableStream) for
 * streaming. Channel names map to URL paths via a prefix convention:
 *   "map:readFull" → "/api/map/{userId}"
 * The mapping is handled inside each api.ts function, not here — this
 * transport only does generic fetch + SSE parsing.
 *
 * In desktop (Electron) mode, `baseUrl` is set to the fork'd backend
 * origin (e.g. "http://localhost:3001") so requests go directly to the
 * HTTP server instead of through Vite's dev proxy.
 */

import type { Transport, StreamCallbacks, SSEEventData } from "./transport.js";
import { dispatchSSEEvent } from "./transport.js";
import { rewriteLegacyApiUrlForMap } from "./map-scope.js";

export interface HttpTransportOptions {
  /** Base URL prepended to params._url (e.g. "http://localhost:3001").
   *  Empty string (default) means relative paths — resolved by the browser
   *  against the page origin, or by Vite's dev proxy. */
  baseUrl?: string;
  /** Custom fetch implementation (defaults to globalThis.fetch) */
  fetchFn?: typeof fetch;
}

export class HttpTransport implements Transport {
  private fetchFn: typeof fetch;
  private baseUrl: string;

  constructor(options: HttpTransportOptions = {}) {
    this.baseUrl = options.baseUrl ?? "";
    this.fetchFn = options.fetchFn ?? fetch.bind(globalThis);
  }

  async request(channel: string, params: Record<string, unknown>): Promise<unknown> {
    const { url, method, body } = this.channelToHttpRequest(channel, params);
    const headers: Record<string, string> = {};
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    // Extract abort signal from params (convention: _signal key)
    const signal = params._signal as AbortSignal | undefined;

    const res = await this.fetchFn(url, { method, headers, body, signal, cache: "no-store" as RequestCache });
    if (!res.ok) {
      const err = await res.text().catch(() => `HTTP ${res.status}`);
      throw new Error(`Request failed: ${res.status} ${err}`);
    }
    return res.json();
  }

  async stream(
    channel: string,
    params: Record<string, unknown>,
    callbacks: StreamCallbacks,
    signal?: AbortSignal,
  ): Promise<void> {
    const { url, method, body } = this.channelToHttpRequest(channel, params);
    const res = await this.fetchFn(url, {
      method,
      headers: { "Content-Type": "application/json" },
      body,
      signal,
      cache: "no-store" as RequestCache,
    });

    if (signal?.aborted) return;

    if (!res.ok) {
      const err = await res.text();
      callbacks.onError(`Chat failed: ${res.status} ${err}`);
      return;
    }

    const reader = res.body?.getReader();
    if (!reader) {
      callbacks.onError("No response body");
      return;
    }

    const decoder = new TextDecoder();
    let buffer = "";
    let doneReceived = false;

    // Abort observability + connection teardown: when the caller aborts, break
    // the read loop promptly AND cancel the underlying body stream. Breaking
    // alone may leave the socket open (the server never sees the client go
    // away → backend keeps running). reader.cancel() actively tears the
    // connection down so the backend's req.raw 'close' fires — the first
    // redundancy layer behind the application-layer abort channel.
    let onAbort: (() => void) | null = null;
    if (signal) {
      onAbort = () => {
        console.warn("[abort-debug] transport: abort signal fired during stream", {
          url, doneReceived, aborted: signal.aborted,
        });
        void reader.cancel().catch(() => {
          console.warn("[abort-debug] transport: reader.cancel() failed (best-effort)", { url });
        });
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }

    while (true) {
      if (signal?.aborted) break;
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (err) {
        // fetch abort / reader.cancel() make read() reject (AbortError). That
        // is the expected user-initiated stop path — break silently; any OTHER
        // read error is real and must propagate to the caller.
        if (signal?.aborted) {
          console.warn("[abort-debug] transport: reader.read() rejected due to abort", { url });
          break;
        }
        throw err;
      }
      const { done, value } = chunk;
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      for (const line of lines) {
        if (line.startsWith("data: ")) {
          const data = line.slice(6);
          try {
            const parsed: SSEEventData = JSON.parse(data);
            if (parsed.type === "tool_call_start" || parsed.type === "tool_call_end" || parsed.type === "done" || parsed.type === "intent") {
              const detail = parsed.type === "tool_call_end" ? `call_id=${parsed.call_id as string}`
                : parsed.type === "tool_call_start" ? `tool=${parsed.tool_name as string} call_id=${parsed.call_id as string}`
                : parsed.type === "intent" ? `intent_type=${(parsed.intent as Record<string, unknown>)?.type}`
                : `updated_nodes=${JSON.stringify(parsed.updated_nodes)}`;
              console.warn(`[map-debug] SSE event: type=${parsed.type} ${detail}`);
            }
            dispatchSSEEvent(parsed, callbacks);
            if (parsed.type === "done") {
              doneReceived = true;
            }
          } catch (e) {
            console.warn(`[map-debug] SSE parse error, data length=${data.length}, error=`, e instanceof Error ? e.message : String(e));
          }
        }
      }
    }

    if (!doneReceived && !signal?.aborted) {
      // C2 fix: the stream ended abnormally — no `done` event was received and
      // the user did not abort. This means the server crashed, the connection
      // dropped, or the stream was severed mid-flight. Reporting this as a
      // silent "done" (the previous behavior) made the UI think the turn
      // completed normally — no error shown, partial reply left dangling.
      // Instead surface it as an error so ChatPanel's onError path fires
      // completeCurrentMessage("error"), which forces a map refresh and shows
      // a network-error notice. (User-initiated abort stays silent: that
      // branch is guarded by `signal?.aborted` above.)
      console.warn(`[map-debug] SSE stream ended without 'done' event and without abort — treating as error (truncated stream)`);
      callbacks.onError("SSE stream ended without 'done' event (connection may have been interrupted)");
    } else if (doneReceived) {
      console.warn(`[map-debug] SSE stream ended normally, 'done' event was received`);
    }

    // The stream is over on every path above (abort / done / error). Detach the
    // abort listener so a long-lived/reused signal does not accumulate stale
    // closures holding this reader (and so a later abort cannot cancel a
    // finished stream's reader). `once: true` already removes it on fire; this
    // covers the normal-completion path.
    if (onAbort && signal) {
      signal.removeEventListener("abort", onAbort);
    }
  }

  async requestBlob(channel: string, params: Record<string, unknown>): Promise<Blob> {
    const { url, method } = this.channelToHttpRequest(channel, params);
    const signal = params._signal as AbortSignal | undefined;
    const res = await this.fetchFn(url, { method, signal, cache: "no-store" as RequestCache });
    if (!res.ok) {
      const err = await res.text().catch(() => `HTTP ${res.status}`);
      throw new Error(`Request failed: ${res.status} ${err}`);
    }
    return res.blob();
  }

  async requestBlobEx(
    channel: string,
    params: Record<string, unknown>,
  ): Promise<{ blob: Blob; filename?: string; note?: string | null; deadLinks?: number }> {
    const { url, method } = this.channelToHttpRequest(channel, params);
    const signal = params._signal as AbortSignal | undefined;
    const res = await this.fetchFn(url, { method, signal, cache: "no-store" as RequestCache });
    if (!res.ok) {
      const err = await res.text().catch(() => `HTTP ${res.status}`);
      throw new Error(`Request failed: ${res.status} ${err}`);
    }
    const disposition = res.headers.get("content-disposition") ?? "";
    const filename = /filename="([^"]+)"/.exec(disposition)?.[1];
    const note = res.headers.get("x-export-note");
    const deadRaw = res.headers.get("x-dead-links");
    const deadLinks = deadRaw !== null && deadRaw !== "" ? Number(deadRaw) : undefined;
    return {
      blob: await res.blob(),
      ...(filename ? { filename } : {}),
      ...(note ? { note } : {}),
      ...(deadLinks !== undefined && Number.isFinite(deadLinks) ? { deadLinks } : {}),
    };
  }

  async sendBlob(channel: string, params: Record<string, unknown>, blob: Blob): Promise<unknown> {
    const { url, method } = this.channelToHttpRequest(channel, params);
    const signal = params._signal as AbortSignal | undefined;
    const res = await this.fetchFn(url, {
      method,
      headers: { "Content-Type": "application/zip" },
      body: blob,
      signal,
      cache: "no-store" as RequestCache,
    });
    if (!res.ok) {
      const err = await res.text().catch(() => `HTTP ${res.status}`);
      throw new Error(`Request failed: ${res.status} ${err}`);
    }
    return res.json();
  }

  // ---------------------------------------------------------------------------
  // Channel → HTTP request mapping
  // ---------------------------------------------------------------------------

  /**
   * Convert a logical channel + params into an HTTP request descriptor.
   *
   * When `baseUrl` is set, the full URL is `baseUrl + params._url`.
   * When `baseUrl` is empty (server mode), the URL is just `params._url`
   * and resolves relative to the page origin / Vite proxy.
   */
  private channelToHttpRequest(
    _channel: string,
    params: Record<string, unknown>,
  ): { url: string; method: string; body: string | undefined } {
    const rawUrl = params._url as string;
    const absolute = this.baseUrl ? `${this.baseUrl}${rawUrl}` : rawUrl;
    // I07 过渡层：当前地图存在时把地图级旧地址改写到显式地图地址。
    // 共享设置（config/skills/dependency-graph）与清单地址不改写。
    const url = rewriteLegacyApiUrlForMap(absolute);
    const method = (params._method as string) || "GET";
    // Strip internal keys before sending over HTTP
    const { _url, _method, userId, ...rest } = params;
    const body = method !== "GET" && Object.keys(rest).length > 0
      ? JSON.stringify(rest)
      : undefined;
    return { url, method, body };
  }
}
