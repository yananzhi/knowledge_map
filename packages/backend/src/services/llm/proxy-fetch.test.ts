import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { buildHostProxyFetch as buildGoogleFetchRouter, withGoogleFetchRouter } from "./proxy-fetch.js";

const ORIGINAL_FETCH = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
});

function stubResponse(status = 200): Response {
  return new Response("ok", { status });
}

describe("buildGoogleFetchRouter", () => {
  it("matches a gateway with a non-default port, but not other ports", async () => {
    const route = buildGoogleFetchRouter({
      host: "gateway.example:9443", proxyUrl: "http://127.0.0.1:7890",
      proxyFetch: async () => "proxy", baseFetch: async () => "direct",
    });
    assert.equal(await route("https://gateway.example:9443/models"), "proxy");
    assert.equal(await route("https://gateway.example:9444/models"), "direct");
  });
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

describe("withGoogleFetchRouter", () => {
  it("isolates overlapping Google calls from each other and direct requests to the same gateway", async () => {
    const url = "https://generativelanguage.googleapis.com/v1beta/models";
    const direct = async () => new Response("direct");
    globalThis.fetch = direct;
    const request = async () => (await fetch(url)).text();
    const run = (port: number) => withGoogleFetchRouter({
      proxyUrl: "http://127.0.0.1:" + port, proxyFetch: async () => new Response(String(port)),
    }, async () => {
      await new Promise<void>(resolve => setImmediate(resolve));
      return request();
    });
    assert.deepEqual(await Promise.all([run(7890), request(), run(8080), withGoogleFetchRouter({}, request)]),
      ["7890", "direct", "8080", "direct"]);
    assert.equal(globalThis.fetch, direct);
  });

  it("restores fetch on SDK errors and passes unrelated calls through", async () => {
    const direct = async () => stubResponse();
    globalThis.fetch = direct;
    await assert.rejects(withGoogleFetchRouter({
      endpointHost: "gateway.example", proxyUrl: "http://127.0.0.1:7890",
      proxyFetch: async () => { throw new Error("proxy offline"); },
    }, async () => {
      assert.ok((await fetch("https://other.example")).ok);
      return fetch("https://gateway.example");
    }), /proxy offline/);
    assert.equal(globalThis.fetch, direct);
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
