import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildListModelsRequest,
  parseModelsBody,
  listAvailableModels,
} from "./list-models.js";
import type { LLMConfig } from "./llm.js";

function u(config: Partial<LLMConfig> & { protocol: LLMConfig["protocol"] }): LLMConfig {
  return {
    protocol: config.protocol,
    provider: "test",
    model: "test-model",
    api_key: "sk-test",
    base_url: "https://example.com",
    ...config,
  };
}

function mockFetch(responses: Array<{ status: number; body: string }>) {
  const calls: Array<{ url: string; init?: RequestInit & { dispatcher?: unknown } }> = [];
  const fetchFn = async (input: unknown, init?: RequestInit & { dispatcher?: unknown }) => {
    const url = typeof input === "string" ? input : (input as { url?: string }).url ?? "";
    calls.push({ url, init });
    const spec = responses.shift() ?? { status: 500, body: "no more responses" };
    return new Response(spec.body, {
      status: spec.status,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetchFn, calls };
}

function baseConfig(): LLMConfig {
  return {
    protocol: "openai",
    provider: "deepseek",
    model: "x",
    api_key: "sk-key",
    base_url: "https://api.deepseek.com",
  };
}

describe("buildListModelsRequest", () => {
  it("openai: GET {base}/models with Bearer auth", () => {
    const req = buildListModelsRequest(baseConfig());
    assert.equal(req.url, "https://api.deepseek.com/models");
    assert.equal(req.method, "GET");
    assert.equal(req.headers.Authorization, "Bearer sk-key");
  });

  it("openai: strips trailing slashes from base_url", () => {
    const req = buildListModelsRequest(u({ protocol: "openai", base_url: "https://x.com///" }));
    assert.equal(req.url, "https://x.com/models");
  });

  it("openai-responses: GET {base}/models with Bearer auth (same as openai)", () => {
    const req = buildListModelsRequest(u({ protocol: "openai-responses", base_url: "https://opencode.ai/zen/go/v1" }));
    assert.equal(req.url, "https://opencode.ai/zen/go/v1/models");
    assert.equal(req.method, "GET");
    assert.equal(req.headers.Authorization, "Bearer sk-test");
  });

  it("openai-responses: strips errantly-pasted trailing /responses before /models", () => {
    const req = buildListModelsRequest(u({ protocol: "openai-responses", base_url: "https://opencode.ai/zen/go/v1/responses" }));
    assert.equal(req.url, "https://opencode.ai/zen/go/v1/models");
  });

  it("openai-responses: strips trailing slash + /responses combined", () => {
    const req = buildListModelsRequest(u({ protocol: "openai-responses", base_url: "https://opencode.ai/zen/go/v1/responses/" }));
    assert.equal(req.url, "https://opencode.ai/zen/go/v1/models");
  });

  it("openai-responses: does not strip /responses when it is a real path segment after v1 (keeps path)", () => {
    // base_url 是 v1 前的服务根，不误剥；只有尾部 /responses 才剥
    const req = buildListModelsRequest(u({ protocol: "openai-responses", base_url: "https://x.com/v1" }));
    assert.equal(req.url, "https://x.com/v1/models");
  });

  it("anthropic: auto-appends /v1", () => {
    const req = buildListModelsRequest(u({ protocol: "anthropic", base_url: "https://api.anthropic.com" }));
    assert.equal(req.url, "https://api.anthropic.com/v1/models");
    assert.equal(req.headers["x-api-key"], "sk-test");
    assert.equal(req.headers["anthropic-version"], "2023-06-01");
  });

  it("anthropic: does not duplicate /v1 when already present", () => {
    const req = buildListModelsRequest(u({ protocol: "anthropic", base_url: "https://api.anthropic.com/v1" }));
    assert.equal(req.url, "https://api.anthropic.com/v1/models");
  });

  it("google: auto-appends /v1beta", () => {
    const req = buildListModelsRequest(u({ protocol: "google", base_url: "https://generativelanguage.googleapis.com" }));
    assert.equal(req.url, "https://generativelanguage.googleapis.com/v1beta/models");
    assert.equal(req.headers["x-goog-api-key"], "sk-test");
  });

  it("google: does not duplicate /v1beta when already present", () => {
    const req = buildListModelsRequest(u({ protocol: "google", base_url: "https://x.com/v1beta" }));
    assert.equal(req.url, "https://x.com/v1beta/models");
  });

  it("google: custom relay base_url with path prefix keeps prefix", () => {
    const req = buildListModelsRequest(u({ protocol: "google", base_url: "https://gemini-relay.example.com/api" }));
    assert.equal(req.url, "https://gemini-relay.example.com/api/v1beta/models");
  });

  it("google: does not treat a path segment that merely contains /v1beta as suffixed", () => {
    const req = buildListModelsRequest(u({ protocol: "google", base_url: "https://x.com/v1betalol" }));
    assert.equal(req.url, "https://x.com/v1betalol/v1beta/models");
  });

  it("google: nested /v1beta segment is recognized (no duplicate)", () => {
    const req = buildListModelsRequest(u({ protocol: "google", base_url: "https://x.com/custom/path/v1beta" }));
    assert.equal(req.url, "https://x.com/custom/path/v1beta/models");
  });

  it("includes dispatcher when provided (proxy)", () => {
    const req = buildListModelsRequest(baseConfig(), { marker: "proxy-agent" });
    assert.ok(req.dispatcher, "dispatcher should be attached");
  });

  it("openai-responses: strips repeated /responses suffix (idempotent)", () => {
    // 用户误粘完整端点两次（…/v1/responses/responses）时必须剥到只剩 base，
    // 否则 /models 会被拼到残余的 /responses 段上 → …/v1/responses/models。
    const req = buildListModelsRequest(u({ protocol: "openai-responses", base_url: "https://opencode.ai/zen/go/v1/responses/responses" }));
    assert.equal(req.url, "https://opencode.ai/zen/go/v1/models");
  });

  it("openai-responses: repeated suffix with trailing slash is fully stripped", () => {
    const req = buildListModelsRequest(u({ protocol: "openai-responses", base_url: "https://opencode.ai/zen/go/v1/responses/responses/" }));
    assert.equal(req.url, "https://opencode.ai/zen/go/v1/models");
  });

  it("openai-responses: degenerate base_url inputs do not crash", () => {
    // 正回归：空串/裸段等异常输入只做可预期拼接，不抛错。
    assert.equal(buildListModelsRequest(u({ protocol: "openai-responses", base_url: "" })).url, "/models");
    assert.equal(buildListModelsRequest(u({ protocol: "openai-responses", base_url: "responses" })).url, "responses/models");
  });
});

describe("parseModelsBody", () => {
  it("openai: extracts data[].id", () => {
    const ids = parseModelsBody("openai", JSON.stringify({ data: [{ id: "gpt-4o" }, { id: "gpt-4o-mini" }] }));
    assert.deepEqual(ids, ["gpt-4o", "gpt-4o-mini"]);
  });

  it("openai-responses: extracts data[].id (same shape as openai)", () => {
    const ids = parseModelsBody(
      "openai-responses",
      JSON.stringify({ data: [{ id: "muse-spark-1.2-contributor" }, { id: "muse-spark-1.2-base" }] }),
    );
    assert.deepEqual(ids, ["muse-spark-1.2-contributor", "muse-spark-1.2-base"]);
  });

  it("anthropic: extracts data[].id", () => {
    const ids = parseModelsBody("anthropic", JSON.stringify({ data: [{ id: "claude-3-7" }] }));
    assert.deepEqual(ids, ["claude-3-7"]);
  });

  it("google: strips models/ prefix from name", () => {
    const ids = parseModelsBody(
      "google",
      JSON.stringify({ models: [{ name: "models/gemini-3.5-flash" }, { name: "models/gemini-3.5-pro" }] }),
    );
    assert.deepEqual(ids, ["gemini-3.5-flash", "gemini-3.5-pro"]);
  });

  it("google: skips non-models/ names and empty data array", () => {
    const ids = parseModelsBody("google", JSON.stringify({ models: [{ name: "tunedModels/foo" }, { name: "models/ok" }] }));
    assert.deepEqual(ids, ["ok"]);
  });

  it("returns [] when data is missing or malformed", () => {
    assert.deepEqual(parseModelsBody("openai", JSON.stringify({ foo: 1 })), []);
    assert.deepEqual(parseModelsBody("openai", JSON.stringify({ data: "nope" })), []);
  });

  it("returns [] when the JSON body is null (valid JSON, no payload)", () => {
    assert.deepEqual(parseModelsBody("openai", "null"), []);
    assert.deepEqual(parseModelsBody("google", "null"), []);
  });

  it("throws on invalid JSON", () => {
    assert.throws(() => parseModelsBody("openai", "not json"));
  });
});

describe("listAvailableModels", () => {
  it("openai success returns model ids", async () => {
    const { fetchFn } = mockFetch([
      { status: 200, body: JSON.stringify({ data: [{ id: "a" }, { id: "b" }] }) },
    ]);
    const r = await listAvailableModels(baseConfig(), { fetchFn });
    assert.equal(r.ok, true);
    assert.deepEqual(r.models, ["a", "b"]);
    assert.equal(r.error, undefined);
  });

  it("401 with structured error message is surfaced", async () => {
    const { fetchFn } = mockFetch([
      { status: 401, body: JSON.stringify({ error: { message: "Invalid API key" } }) },
    ]);
    const r = await listAvailableModels(baseConfig(), { fetchFn });
    assert.equal(r.ok, false);
    assert.ok(r.error?.includes("Invalid API key"));
  });

  it("500 without JSON body surfaces HTTP status", async () => {
    const { fetchFn } = mockFetch([{ status: 500, body: "" }]);
    const r = await listAvailableModels(baseConfig(), { fetchFn });
    assert.equal(r.ok, false);
    assert.ok(r.error?.includes("500"));
  });

  it("non-JSON 200 body → error, not crash", async () => {
    const { fetchFn } = mockFetch([{ status: 200, body: "<html>gateway</html>" }]);
    const r = await listAvailableModels(baseConfig(), { fetchFn });
    assert.equal(r.ok, false);
    assert.ok(r.error, "should have error on malformed JSON");
  });

  it("network failure surfaces message", async () => {
    const fetchFn = async () => { throw new Error("connect ECONNREFUSED"); };
    const r = await listAvailableModels(baseConfig(), { fetchFn });
    assert.equal(r.ok, false);
    assert.ok(r.error?.includes("ECONNREFUSED"));
  });

  it("empty model list → ok:true with empty models array", async () => {
    const { fetchFn } = mockFetch([{ status: 200, body: JSON.stringify({ data: [] }) }]);
    const r = await listAvailableModels(baseConfig(), { fetchFn });
    assert.equal(r.ok, true);
    assert.deepEqual(r.models, []);
  });

  it("proxy_url present passes a dispatcher to fetch", async () => {
    const { fetchFn, calls } = mockFetch([
      { status: 200, body: JSON.stringify({ data: [{ id: "a" }] }) },
    ]);
    await listAvailableModels({ ...baseConfig(), proxy_url: "http://127.0.0.1:7890" }, { fetchFn });
    assert.ok(calls[0]?.init?.dispatcher, "fetch should receive dispatcher when proxy_url set");
  });

  it("no proxy_url → no dispatcher in fetch init", async () => {
    const { fetchFn, calls } = mockFetch([
      { status: 200, body: JSON.stringify({ data: [{ id: "a" }] }) },
    ]);
    await listAvailableModels(baseConfig(), { fetchFn });
    assert.ok(!calls[0]?.init?.dispatcher, "no dispatcher for direct connection");
  });

  it("forwards an abort signal to fetch and surfaces abort as ok:false", async () => {
    const ac = new AbortController();
    const captured: Array<{ signal?: AbortSignal }> = [];
    const fetchFn = async (_input: unknown, init?: RequestInit & { dispatcher?: unknown }) => {
      captured.push({ signal: init?.signal });
      if (init?.signal?.aborted) {
        throw new DOMException("This operation was aborted", "AbortError");
      }
      return new Response(JSON.stringify({ data: [{ id: "a" }] }), { status: 200 });
    };
    ac.abort();
    const r = await listAvailableModels(baseConfig(), { fetchFn, signal: ac.signal });
    assert.ok(!r.ok, "aborted request must not succeed");
    assert.ok(r.error?.toLowerCase().includes("aborted"), `error should mention abort, got: ${r.error}`);
    assert.equal(captured[0]?.signal, ac.signal, "deps.signal must be forwarded to fetch init");
  });

  it("HTTP 200 with error body → surface the real error, not fake empty success", async () => {
    // 部分网关对无效 key 返回 HTTP 200 + {"error":{...}}。若仅因 data 缺失就报 ok:true，
    // 前端会显示"未获取到模型"而用户真正的错误被吞掉。
    const { fetchFn } = mockFetch([{ status: 200, body: JSON.stringify({ error: { message: "Invalid API key" } }) }]);
    const r = await listAvailableModels(baseConfig(), { fetchFn });
    assert.equal(r.ok, false);
    assert.ok(r.error?.includes("Invalid API key"), `should surface provider error, got: ${r.error}`);
  });

  it("HTTP 200 with string error body → surfaced", async () => {
    const { fetchFn } = mockFetch([{ status: 200, body: JSON.stringify({ error: "rate limited" }) }]);
    const r = await listAvailableModels(baseConfig(), { fetchFn });
    assert.equal(r.ok, false);
    assert.ok(r.error?.includes("rate limited"), `should surface provider error, got: ${r.error}`);
  });

  it("malformed proxy_url → surfaced as ok:false (not thrown)", async () => {
    const { fetchFn } = mockFetch([{ status: 200, body: JSON.stringify({ data: [{ id: "a" }] }) }]);
    const r = await listAvailableModels({ ...baseConfig(), proxy_url: "not-a-url" }, { fetchFn });
    assert.equal(r.ok, false);
    assert.ok(r.error, "should carry a non-empty error message");
  });
});

// api_key 混入非 Latin-1 字符（典型：中文输入法误提交/粘贴带入）时，undici 只会抛
// "Cannot convert argument to a ByteString because the character at index 7 has a
// value of 20320 which is greater than 255"，用户无从行动。修复 = 构造请求前逐字符
// 校验 api_key，给出可操作的中文错误（与 createModel 共用 llm.ts 的 guard）。
describe("api_key 非 Latin-1 字符防护", () => {
  it("openai + key 首字符中文「你」→ 抛可操作错误（指出字符+位置），不再泄漏 undici 原文", () => {
    assert.throws(
      () => buildListModelsRequest(u({ protocol: "openai", api_key: "你abc" })),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.ok(msg.includes("你"), `应指出问题字符，got: ${msg}`);
        assert.ok(msg.includes("第 1 个字符"), `位置应以 key 为基准 1-based，got: ${msg}`);
        assert.ok(!msg.includes("ByteString"), `不应泄漏 undici 内部术语，got: ${msg}`);
        return true;
      },
    );
  });

  it("anthropic + key 中部中文 → 抛可操作错误（x-api-key 裸 key 路径）", () => {
    assert.throws(
      () => buildListModelsRequest(u({ protocol: "anthropic", api_key: "sk-abc你def" })),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.ok(msg.includes("你"), `应指出问题字符，got: ${msg}`);
        assert.ok(msg.includes("第 7 个字符"), `位置应以 key 为基准，got: ${msg}`);
        return true;
      },
    );
  });

  it("google + key 中部中文 → 抛可操作错误（x-goog-api-key 路径）", () => {
    assert.throws(
      () => buildListModelsRequest(u({ protocol: "google", api_key: "sk-abc你def" })),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.ok(msg.includes("你"), `应指出问题字符，got: ${msg}`);
        return true;
      },
    );
  });

  it("openai-responses + key 首字符中文 → 同样拦截（与 openai 共享 Bearer 路径）", () => {
    assert.throws(
      () => buildListModelsRequest(u({ protocol: "openai-responses", api_key: "你abc", base_url: "https://opencode.ai/zen/go/v1" })),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.ok(msg.includes("你"), `应指出问题字符，got: ${msg}`);
        return true;
      },
    );
  });

  it("emoji（UTF-16 代理对，两个码元均 >255）同样被拦截", () => {
    assert.throws(
      () => buildListModelsRequest(u({ protocol: "openai", api_key: "sk-abc😀def" })),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.ok(msg.includes("第 7 个字符"), `代理对首码元位置应以 key 为基准，got: ${msg}`);
        // 按码点展示：必须回显完整 emoji 与真实码点，禁止半个代理码元（�/U+D83D）。
        assert.ok(msg.includes("😀"), `应回显完整 emoji 而非半个代理码元，got: ${msg}`);
        assert.ok(msg.includes("U+1F600"), `应报真实码点 U+1F600 而非代理区伪码点，got: ${msg}`);
        return true;
      },
    );
  });

  it("U+hex 至少 4 位补零（Ā=U+0100 不得报成 U+100）", () => {
    assert.throws(
      () => buildListModelsRequest(u({ protocol: "openai", api_key: "sk-Ādef" })),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.ok(msg.includes("Ā"), `应指出问题字符，got: ${msg}`);
        assert.ok(msg.includes("第 4 个字符"), `位置应以 key 为基准，got: ${msg}`);
        assert.ok(msg.includes("U+0100"), `hex 必须补零到至少 4 位，got: ${msg}`);
        return true;
      },
    );
  });

  it("集成层返回 ok:false + 友好错误，且 fetch 不被调用（校验先于网络短路）", async () => {
    const { fetchFn, calls } = mockFetch([
      { status: 200, body: JSON.stringify({ data: [{ id: "a" }] }) },
    ]);
    const r = await listAvailableModels(
      { ...baseConfig(), api_key: "你abc" },
      { fetchFn },
    );
    assert.equal(r.ok, false);
    assert.ok(r.error?.includes("你"), `error 应指出问题字符，got: ${r.error}`);
    assert.ok(!r.error?.includes("ByteString"), `不应泄漏 undici 内部术语，got: ${r.error}`);
    assert.equal(calls.length, 0, "非法 key 必须在 fetch 之前短路，不发请求");
    assert.deepEqual(r.models, []);
  });

  it("集成层 anthropic 协议同样短路且不发请求", async () => {
    const { fetchFn, calls } = mockFetch([
      { status: 200, body: JSON.stringify({ data: [{ id: "a" }] }) },
    ]);
    const r = await listAvailableModels(
      { ...baseConfig(), protocol: "anthropic", api_key: "sk-abc你def" },
      { fetchFn },
    );
    assert.equal(r.ok, false);
    assert.ok(r.error?.includes("你"), `error 应指出问题字符，got: ${r.error}`);
    assert.equal(calls.length, 0, "非法 key 必须短路");
  });

  it("Latin-1 补充字符（ä/à，charCode ≤255）是合法 ByteString，不得误伤", async () => {
    // 边界：只按 charCode>255 判定。ä=228、à=224 都 ≤255，必须照常构造并发出请求。
    const req = buildListModelsRequest(u({ protocol: "openai", api_key: "sk-äbc-àdef" }));
    assert.equal(req.headers.Authorization, "Bearer sk-äbc-àdef");
    const { fetchFn, calls } = mockFetch([
      { status: 200, body: JSON.stringify({ data: [{ id: "a" }] }) },
    ]);
    const r = await listAvailableModels({ ...baseConfig(), api_key: "sk-äbc-àdef" }, { fetchFn });
    assert.equal(r.ok, true);
    assert.equal(calls.length, 1, "合法 Latin-1 key 必须正常发请求");
  });

  it("api_key 缺席（undefined → apiKey=\"\"）不触发校验，请求照常发出", async () => {
    const { fetchFn, calls } = mockFetch([
      { status: 200, body: JSON.stringify({ data: [{ id: "a" }] }) },
    ]);
    const r = await listAvailableModels(
      { ...baseConfig(), api_key: undefined },
      { fetchFn },
    );
    assert.equal(r.ok, true);
    assert.equal(calls.length, 1, "空 key 是合法 ByteString，不应被拦截");
  });
});
