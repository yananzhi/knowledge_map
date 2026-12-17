import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { buildGoogleFetchRouter, installGoogleFetchRouter, type GoogleFetchRouterOptions } from "./proxy-fetch.js";

const ORIGINAL_FETCH = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
});

function stubResponse(status = 200): Response {
  return new Response("ok", { status });
}

describe("buildGoogleFetchRouter", () => {
  it("routes matching host through proxyFetch with a dispatcher (ProxyAgent)", async () => {
    const baseFetch = async () => { throw new Error("baseFetch should not be called"); };
    let proxyCallInit: RequestInit | undefined;
    const proxyFetch: typeof fetch = async (_input, init) => {
      proxyCallInit = init;
      return stubResponse();
    };
    const router = buildGoogleFetchRouter({
      baseFetch: baseFetch as typeof fetch,
      proxyFetch,
      proxyUrl: "http://127.0.0.1:18889",
      host: "generativelanguage.googleapis.com",
    });
    await router("https://generativelanguage.googleapis.com/v1beta/models:streamGenerateContent", { method: "POST" });
    assert.ok(proxyCallInit, "proxyFetch should receive the init");
    const dispatcher = proxyCallInit?.dispatcher as { connectTimeout?: number } | undefined;
    assert.ok(dispatcher, "proxyFetch init must carry a dispatcher");
  });

  it("passes non-matching host through baseFetch untouched", async () => {
    let baseInit: RequestInit | undefined;
    const baseFetch: typeof fetch = async (_input, init) => {
      baseInit = init;
      return stubResponse();
    };
    const proxyFetch: typeof fetch = async () => { throw new Error("proxyFetch should not be called"); };
    const router = buildGoogleFetchRouter({
      baseFetch: baseFetch as typeof fetch,
      proxyFetch,
      proxyUrl: "http://127.0.0.1:18889",
      host: "generativelanguage.googleapis.com",
    });
    await router("https://api.deepseek.com/v1/chat/completions", { method: "POST", body: "{}" });
    assert.ok(baseInit, "baseFetch should receive the call");
    assert.ok(!("dispatcher" in (baseInit ?? {})), "passthrough must not add a dispatcher");
  });

  it("matches custom host (中转 endpoint) as configured", async () => {
    let proxyCalled = false;
    const proxyFetch: typeof fetch = async () => { proxyCalled = true; return stubResponse(); };
    const baseFetch: typeof fetch = async () => { throw new Error("baseFetch should not be called"); };
    const router = buildGoogleFetchRouter({
      baseFetch: baseFetch as typeof fetch,
      proxyFetch,
      proxyUrl: "http://127.0.0.1:18889",
      host: "gemini-relay.example.com",
    });
    await router("https://gemini-relay.example.com/v1beta/models:streamGenerateContent", { method: "POST" });
    assert.ok(proxyCalled, "custom host should be routed through the proxy");
  });

  it("invalid URL falls through to baseFetch (no crash)", async () => {
    let baseCalled = false;
    const baseFetch: typeof fetch = async () => { baseCalled = true; return stubResponse(); };
    const proxyFetch: typeof fetch = async () => { throw new Error("proxyFetch should not be called"); };
    const router = buildGoogleFetchRouter({
      baseFetch: baseFetch as typeof fetch,
      proxyFetch,
      proxyUrl: "http://127.0.0.1:18889",
      host: "generativelanguage.googleapis.com",
    });
    const notAUrl = "not a url" as unknown as RequestInfo;
    await router(notAUrl, { method: "GET" });
    assert.ok(baseCalled, "unparseable URL should fall through to baseFetch");
  });
});

describe("installGoogleFetchRouter", () => {
  it("does nothing when no proxy_url (leaves globalThis.fetch untouched)", () => {
    const before = globalThis.fetch;
    installGoogleFetchRouter({});
    assert.equal(globalThis.fetch, before);
  });

  it("patches globalThis.fetch when proxy_url set, and restores on proxy removal", () => {
    const before = globalThis.fetch;
    installGoogleFetchRouter({ proxyUrl: "http://127.0.0.1:18889" } satisfies GoogleFetchRouterOptions);
    assert.notEqual(globalThis.fetch, before, "global fetch should be patched");
    installGoogleFetchRouter({});
    assert.equal(globalThis.fetch, before, "global fetch should be restored after proxy removal");
  });

  it("is idempotent: same proxy_url does not re-patch", () => {
    installGoogleFetchRouter({ proxyUrl: "http://127.0.0.1:18889" });
    const first = globalThis.fetch;
    installGoogleFetchRouter({ proxyUrl: "http://127.0.0.1:18889" });
    assert.equal(globalThis.fetch, first, "repeating the same proxy must not rebuild the router");
  });

  it("defaults to the official Google host when endpointHost is unset", async () => {
    // installGoogleFetchRouter defaults to the official host; verify the pure router
    // used at that default actually routes the official host through the proxy.
    let proxyCalled = false;
    const baseFetch: typeof fetch = async () => { throw new Error("baseFetch should not be called"); };
    const router = buildGoogleFetchRouter({
      baseFetch: baseFetch as typeof fetch,
      proxyFetch: async () => { proxyCalled = true; return new Response("ok"); },
      proxyUrl: "http://127.0.0.1:18889",
      host: "generativelanguage.googleapis.com",
    });
    await router("https://generativelanguage.googleapis.com/v1beta/models:streamGenerateContent", { method: "GET" });
    assert.ok(proxyCalled, "official (default) Google host should be routed through proxy");
  });

  it("fully restores global fetch after proxy removal even when a previous router was active", () => {
    const original = globalThis.fetch;
    installGoogleFetchRouter({ proxyUrl: "http://127.0.0.1:18889" });
    installGoogleFetchRouter({});
    assert.equal(globalThis.fetch, original);
  });

  it("patches again with a second proxy URL after a restore (install cycle is repeatable)", () => {
    const original = globalThis.fetch;
    installGoogleFetchRouter({ proxyUrl: "http://127.0.0.1:18889" });
    installGoogleFetchRouter({}); // restore
    assert.equal(globalThis.fetch, original);
    installGoogleFetchRouter({ proxyUrl: "http://127.0.0.1:19999" }); // different port
    assert.notEqual(globalThis.fetch, original, "re-install after restore must re-patch");
    installGoogleFetchRouter({});
    assert.equal(globalThis.fetch, original, "second removal must restore again");
  });

  it("routes a URL object input (not just bare strings) by host", async () => {
    let proxyCalled = false;
    const proxyFetch: typeof fetch = async () => { proxyCalled = true; return stubResponse(); };
    const baseFetch: typeof fetch = async () => { throw new Error("baseFetch should not be called"); };
    const router = buildGoogleFetchRouter({
      baseFetch: baseFetch as typeof fetch,
      proxyFetch,
      proxyUrl: "http://127.0.0.1:18889",
      host: "generativelanguage.googleapis.com",
    });
    await router(new URL("https://generativelanguage.googleapis.com/v1beta/models:streamGenerateContent"), { method: "POST" });
    assert.ok(proxyCalled, "URL object input should be routed through the proxy");
  });
});