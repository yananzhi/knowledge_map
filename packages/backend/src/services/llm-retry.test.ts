import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createRetryingFetch } from "./llm/llm-retry.js";
import { createModel, normalizeResponsesBaseUrl } from "./llm/llm.js";
import { streamText } from "ai";
import type { FetchFunction } from "./llm/llm.js";

// ---------------------------------------------------------------------------
// 讯飞 Coding Plan 503 (code 10310) 透明重试 —— TDD
//
// Bug：讯飞系统繁忙返回 HTTP 503 + body {"error":{"code":10310,"The system is busy"}}。
// AI SDK 自带 maxRetries=2（3 次，2s/4s 退避）重试 503，但讯飞繁忙常持续更久 →
// 3 次全失败 → 抛 AI_RetryError → fullStream 出 error part → agent-flow yield
// error SSE → 聊天框报错。修复在 fetch 层透明重试 5 次（1/2/4/8/16s，移植自
// cc-switch proxy/server.js），成功即返回 200，AI SDK 永远看不到 503 → 不触发
// AI SDK 自己的重试 → 聊天框不报错。
// ---------------------------------------------------------------------------

// ── 测试用 Response 规格构造器 ──────────────────────────────
// 用"规格"而非 Response 实例，因为 Response body 只能读一次，重试场景每次需新实例。

interface ResSpec {
  status: number;
  contentType: string;
  body: string;
}

function xunfeiBusy(status = 503): ResSpec {
  return {
    status,
    contentType: "application/json",
    body: JSON.stringify({
      error: { code: 10310, message: "The system is busy, please try again later.", type: "api_error" },
      id: "cht_mock",
      type: "error",
    }),
  };
}

function successSSE(): ResSpec {
  // 合法的 anthropic 协议 SSE 成功响应（格式取自 cc-switch mock/mock-server.js sendSSE）
  const events = [
    ["message_start", { type: "message_start", message: { id: "msg_mock", type: "message", role: "assistant", model: "mock-model", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } }],
    ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } }],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } }],
    ["message_stop", { type: "message_stop" }],
  ] as const;
  const body = events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join("");
  return { status: 200, contentType: "text/event-stream", body };
}

function resFromSpec(spec: ResSpec): Response {
  return new Response(spec.body, { status: spec.status, headers: { "content-type": spec.contentType } });
}

/** 构造一个按规格序列返回 Response 的 mock fetch；记录调用次数。 */
function sequenceFetch(sequence: ResSpec[]): { fetch: FetchFunction; calls: number } {
  let i = 0;
  const calls = { value: 0 };
  const fetch: FetchFunction = async () => {
    calls.value++;
    const spec = sequence[Math.min(i, sequence.length - 1)];
    i++;
    return resFromSpec(spec);
  };
  return { fetch, calls };
}

// ── 单元测试：createRetryingFetch 重试逻辑 ───────────────────

describe("createRetryingFetch — 讯飞 503/10310 重试", () => {
  const FAST = { maxAttempts: 5, backoffMs: 1, backoffMaxMs: 8 };

  it("retries xunfei 503+10310 until success", async () => {
    const { fetch, calls } = sequenceFetch([xunfeiBusy(503), xunfeiBusy(503), successSSE()]);
    const retrying = createRetryingFetch(fetch, { provider: "xunfei", ...FAST });

    const res = await retrying("https://xunfei.mock/v1/messages", { method: "POST", body: "{}" });

    assert.equal(calls.value, 3, "应重试到第 3 次成功");
    assert.equal(res.status, 200, "最终返回成功响应");
  });

  it("retries xunfei 200-busy (HTTP 200 + body code 10310) — 讯飞最坑形态", async () => {
    // 讯飞真实出现过：HTTP 200 但 body 是错误结构。重试层按 body code 判定，不依赖 status。
    const { fetch, calls } = sequenceFetch([xunfeiBusy(200), successSSE()]);
    const retrying = createRetryingFetch(fetch, { provider: "xunfei", ...FAST });

    const res = await retrying("https://xunfei.mock/v1/messages", { method: "POST", body: "{}" });

    assert.equal(calls.value, 2, "200-busy 也应重试");
    assert.equal(res.status, 200);
  });

  it("非讯飞 provider 的 503 也重试（通用重试，翻转：原只讯飞重试）", async () => {
    // 通用重试上线后，deepseek 的 503 也重试到预算耗尽透传
    const { fetch, calls } = sequenceFetch([xunfeiBusy(503)]);
    const retrying = createRetryingFetch(fetch, { provider: "deepseek", ...FAST });

    const res = await retrying("https://deepseek.mock/v1/chat/completions", { method: "POST", body: "{}" });

    assert.equal(calls.value, 5, "deepseek 503 也重试到预算耗尽");
    assert.equal(res.status, 503);
  });

  it("非 10310 的 503 也由通用重试覆盖（翻转：原只 10310 重试）", async () => {
    // 其他 503（如 code 50399）现在也走通用 status 重试
    const spec: ResSpec = {
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: { code: 50399, message: "other 503", type: "api_error" } }),
    };
    const { fetch, calls } = sequenceFetch([spec]);
    const retrying = createRetryingFetch(fetch, { provider: "xunfei", ...FAST });

    const res = await retrying("https://xunfei.mock/v1/messages", { method: "POST", body: "{}" });

    assert.equal(calls.value, 5, "非 10310 的 503 也由通用重试覆盖");
    assert.equal(res.status, 503);
  });

  it("passes through last response when retry budget exhausted", async () => {
    const { fetch, calls } = sequenceFetch([xunfeiBusy(503)]);
    const retrying = createRetryingFetch(fetch, { provider: "xunfei", ...FAST });

    const res = await retrying("https://xunfei.mock/v1/messages", { method: "POST", body: "{}" });

    assert.equal(calls.value, 5, "重试 5 次耗尽预算");
    assert.equal(res.status, 503, "预算耗尽后透传最后一次 503，不吞错");
  });

  it("does not consume body of SSE success response (streaming preserved)", async () => {
    // 成功的流式响应 content-type 是 text/event-stream，重试层不能读 body
    const { fetch, calls } = sequenceFetch([successSSE()]);
    const retrying = createRetryingFetch(fetch, { provider: "xunfei", ...FAST });

    const res = await retrying("https://xunfei.mock/v1/messages", { method: "POST", body: "{}" });

    assert.equal(calls.value, 1);
    assert.equal(res.status, 200);
    // body 必须仍可读（未被重试层消费），否则流式被破坏
    assert.ok(res.body, "SSE body 应未被消费");
    const text = await res.text();
    assert.ok(text.includes("message_start"), "SSE 内容应完整保留");
  });

  it("respects abort signal during backoff", async () => {
    const { fetch, calls } = sequenceFetch([xunfeiBusy(503)]);
    const retrying = createRetryingFetch(fetch, { provider: "xunfei", maxAttempts: 5, backoffMs: 5000, backoffMaxMs: 5000 });
    const ac = new AbortController();

    const promise = retrying("https://xunfei.mock/v1/messages", {
      method: "POST",
      body: "{}",
      signal: ac.signal,
    });
    // 第一次 attempt 立即返回 503，进入 5s backoff；中途 abort
    setTimeout(() => ac.abort(), 20);

    await assert.rejects(() => promise, (err: unknown) => {
      const name = (err as Error)?.name ?? "";
      return name === "AbortError" || /abort/i.test(String((err as Error)?.message ?? name));
    });
    assert.equal(calls.value, 1, "abort 后不应继续重试");
  });
});

// ── 集成测试：createModel 真实接入 + agent 路径不再报错 ───────
//
// 这是"复现 bug"的关键用例：mock globalThis.fetch 返回 [503×3, 200-SSE]，走真实
// createModel + streamText + fullStream 消费（mirrors agent-flow）。
// 修复前：AI SDK 自带 maxRetries=2（3 次）→ 503,503,503 全失败 → RetryError
//         → fullStream error part（bug：聊天框报错）。fetchCalls=3。
// 修复后：fetch 层重试 5 次 → 503,503,503,200 第 4 次成功 → AI SDK 看到 200
//         → 不触发 AI SDK 重试 → fullStream 出 text，无 error。fetchCalls=4。

describe("createModel + streamText — 讯飞 503 在 agent 路径的端到端行为", () => {
  const originalFetch = globalThis.fetch;
  const envKeys = ["XUNFEI_RETRY_MAX_ATTEMPTS", "XUNFEI_RETRY_BACKOFF_MS", "XUNFEI_RETRY_BACKOFF_MAX_MS"];
  const originalEnv: Record<string, string | undefined> = {};
  for (const k of envKeys) originalEnv[k] = process.env[k];
  let fetchCalls = 0;
  let sequence: ResSpec[] = [];

  beforeEach(() => {
    fetchCalls = 0;
    // 极速退避，避免测试等真实 1-16s
    process.env.XUNFEI_RETRY_MAX_ATTEMPTS = "5";
    process.env.XUNFEI_RETRY_BACKOFF_MS = "1";
    process.env.XUNFEI_RETRY_BACKOFF_MAX_MS = "8";
    sequence = [];
    let i = 0;
    globalThis.fetch = async () => {
      const spec = sequence[Math.min(i, sequence.length - 1)];
      i++;
      fetchCalls++;
      return resFromSpec(spec);
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    for (const k of envKeys) {
      if (originalEnv[k] === undefined) delete process.env[k];
      else process.env[k] = originalEnv[k];
    }
  });

  it("讯飞 503+10310 被透明重试，agent 路径不报错（修复前 3 次失败=bug 复现）", async () => {
    // 3 次 503 后第 4 次成功：足以击败 AI SDK 自带的 3 次重试（修复前会报错），
    // 又能被 fetch 层 5 次重试覆盖（修复后第 4 次成功）。
    sequence = [xunfeiBusy(503), xunfeiBusy(503), xunfeiBusy(503), successSSE()];

    const model = createModel({
      protocol: "anthropic",
      provider: "xunfei",
      model: "spark-coding",
      api_key: "mock-key",
      base_url: "http://xunfei.mock/v1",
    });

    const result = streamText({ model, prompt: "hi", maxOutputTokens: 16 });

    let sawError = false;
    let sawText = false;
    try {
      for await (const part of result.fullStream) {
        if (part.type === "error") sawError = true;
        if (part.type === "text-delta") sawText = true;
      }
    } catch {
      // provider 也可能以 throw 形式冒泡（修复前的 RetryError），同样算 error 到达 agent
      sawError = true;
    }

    // 修复前：AI SDK 3 次重试全 503 → fetchCalls=3, sawError=true（bug：报错到聊天框）
    // 修复后：fetch 层重试到第 4 次成功 → fetchCalls=4, sawText=true, sawError=false
    assert.equal(
      fetchCalls,
      4,
      `应重试到第 4 次成功，实际 ${fetchCalls} 次` +
        (fetchCalls === 3 ? "（bug 复现：AI SDK 自带 3 次重试全失败，503 冒到聊天框）" : ""),
    );
    assert.ok(sawText, "应收到模型文本回复（重试成功）");
    assert.equal(sawError, false, "不应有 error 到达 fullStream（重试透明，聊天框不报错）");
  });
});

// ── 通用 LLM 重试（429/5xx/网络，不限 provider）—— TDD 先失败 ──────────────
//
// 现状：createRetryingFetch 只对讯飞 10310 重试，其他 provider 透传不重试。
// 429/5xx/网络瞬断直接报错给用户。本批测试断言"通用重试"行为，实现前全失败。

describe("createRetryingFetch — 通用 429/5xx/网络重试（不限 provider）", () => {
  const FAST = { maxAttempts: 3, backoffMs: 1, backoffMaxMs: 8 };

  function statusSpec(status: number, body = "{}"): ResSpec {
    return { status, contentType: "application/json", body };
  }

  function rateLimitSpec(retryAfter?: string): ResSpec {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (retryAfter !== undefined) headers["retry-after"] = retryAfter;
    return {
      status: 429,
      contentType: "application/json",
      body: JSON.stringify({ error: { message: "rate limit exceeded", type: "rate_limit_error" } }),
    };
  }

  function resFromSpecWithHeaders(spec: ResSpec, extraHeaders?: Record<string, string>): Response {
    return new Response(spec.body, {
      status: spec.status,
      headers: { "content-type": spec.contentType, ...extraHeaders },
    });
  }

  /** sequenceFetch 支持 Retry-After 等额外 header（按 spec 携带）。calls 是 {value} 对象，测试用 calls.value 访问。 */
  function sequenceFetchWithHeaders(sequence: Array<{ spec: ResSpec; headers?: Record<string, string> }>): { fetch: FetchFunction; calls: { value: number } } {
    let i = 0;
    const calls = { value: 0 };
    const fetch: FetchFunction = async () => {
      calls.value++;
      const item = sequence[Math.min(i, sequence.length - 1)];
      i++;
      return resFromSpecWithHeaders(item.spec, item.headers);
    };
    return { fetch, calls };
  }

  it("重试非讯飞 provider 的 429（通用重试，不限讯飞）", async () => {
    const seq = [
      { spec: rateLimitSpec() },
      { spec: rateLimitSpec() },
      { spec: successSSE() },
    ];
    const { fetch, calls } = sequenceFetchWithHeaders(seq);
    const retrying = createRetryingFetch(fetch, { provider: "deepseek", ...FAST });

    const res = await retrying("https://deepseek.mock/v1/chat/completions", { method: "POST", body: "{}" });

    assert.equal(calls.value, 3, "deepseek 429 也应重试到第 3 次成功");
    assert.equal(res.status, 200);
  });

  it("重试任意 provider 的 503（非讯飞、非 10310）", async () => {
    const seq = [{ spec: statusSpec(503) }, { spec: successSSE() }];
    const { fetch, calls } = sequenceFetchWithHeaders(seq);
    const retrying = createRetryingFetch(fetch, { provider: "openai", ...FAST });

    const res = await retrying("https://openai.mock/v1/chat/completions", { method: "POST", body: "{}" });

    assert.equal(calls.value, 2, "openai 503 应重试");
    assert.equal(res.status, 200);
  });

  it("不重试 401 authorization failed（不可重试错误，直接透传）", async () => {
    const seq = [{ spec: statusSpec(401, JSON.stringify({ error: { message: "authorization failed" } })) }];
    const { fetch, calls } = sequenceFetchWithHeaders(seq);
    const retrying = createRetryingFetch(fetch, { provider: "deepseek", ...FAST });

    const res = await retrying("https://deepseek.mock/v1/chat/completions", { method: "POST", body: "{}" });

    assert.equal(calls.value, 1, "401 不可重试，直接透传");
    assert.equal(res.status, 401);
  });

  it("不重试 403 forbidden", async () => {
    const seq = [{ spec: statusSpec(403) }];
    const { fetch, calls } = sequenceFetchWithHeaders(seq);
    const retrying = createRetryingFetch(fetch, { provider: "deepseek", ...FAST });

    const res = await retrying("https://deepseek.mock/v1/chat/completions", { method: "POST", body: "{}" });

    assert.equal(calls.value, 1, "403 不可重试");
    assert.equal(res.status, 403);
  });

  it("不重试 400 bad request", async () => {
    const seq = [{ spec: statusSpec(400) }];
    const { fetch, calls } = sequenceFetchWithHeaders(seq);
    const retrying = createRetryingFetch(fetch, { provider: "deepseek", ...FAST });

    const res = await retrying("https://deepseek.mock/v1/chat/completions", { method: "POST", body: "{}" });

    assert.equal(calls.value, 1, "400 不可重试");
    assert.equal(res.status, 400);
  });

  it("429 带 Retry-After header 时按它退避（不指数）", async () => {
    // 用极小 Retry-After 避免测试等真实秒数
    const seq = [
      { spec: rateLimitSpec("0"), headers: { "retry-after": "0" } },
      { spec: successSSE() },
    ];
    const { fetch, calls } = sequenceFetchWithHeaders(seq);
    const retrying = createRetryingFetch(fetch, { provider: "deepseek", ...FAST });

    const res = await retrying("https://deepseek.mock/v1/chat/completions", { method: "POST", body: "{}" });

    assert.equal(calls.value, 2, "429 带 Retry-After 应重试");
    assert.equal(res.status, 200);
  });

  it("网络瞬断（fetch reject）应重试", async () => {
    let i = 0;
    const calls = { value: 0 };
    const fetch: FetchFunction = async () => {
      calls.value++;
      i++;
      if (i < 2) throw new TypeError("fetch failed: ECONNRESET");
      return resFromSpec(successSSE());
    };
    const retrying = createRetryingFetch(fetch, { provider: "deepseek", ...FAST });

    const res = await retrying("https://deepseek.mock/v1/chat/completions", { method: "POST", body: "{}" });

    assert.equal(calls.value, 2, "网络瞬断应重试");
    assert.equal(res.status, 200);
  });

  it("AbortError 立即 re-throw 不重试（用户取消不应走重试退避）", async () => {
    let calls = 0;
    const fetch: FetchFunction = async () => {
      calls++;
      const e = new Error("Aborted");
      e.name = "AbortError";
      throw e;
    };
    const retrying = createRetryingFetch(fetch, { provider: "deepseek", ...FAST });

    await assert.rejects(
      () => retrying("https://deepseek.mock/v1/chat/completions", { method: "POST", body: "{}" }),
      (err: unknown) => (err as Error)?.name === "AbortError",
    );
    assert.equal(calls, 1, "AbortError 不重试，立即抛出");
  });

  it("maxAttempts=0 时不重试，直接透传", async () => {
    const seq = [{ spec: rateLimitSpec() }];
    const { fetch, calls } = sequenceFetchWithHeaders(seq);
    const retrying = createRetryingFetch(fetch, { provider: "deepseek", maxAttempts: 0, backoffMs: 1, backoffMaxMs: 8 });

    const res = await retrying("https://deepseek.mock/v1/chat/completions", { method: "POST", body: "{}" });

    assert.equal(calls.value, 1, "maxAttempts=0 不重试");
    assert.equal(res.status, 429);
  });

  it("讯飞 10310（HTTP 200+body）仍由专用逻辑重试，通用重试看 status=200 抓不到", async () => {
    // 通用重试看 HTTP status，讯飞 200+body 10310 的 status=200，通用逻辑不会重试。
    // 必须靠 isRetryableXunfeiError（读 body）专用逻辑。验证两者叠加：讯飞走专用+通用。
    const { fetch, calls } = sequenceFetch([xunfeiBusy(200), successSSE()]);
    const retrying = createRetryingFetch(fetch, { provider: "xunfei", ...FAST });

    const res = await retrying("https://xunfei.mock/v1/messages", { method: "POST", body: "{}" });

    assert.equal(calls.value, 2, "讯飞 200+10310 应由专用逻辑重试");
    assert.equal(res.status, 200);
  });

  it("重试预算耗尽后透传最后响应（不吞错）", async () => {
    const { fetch, calls } = sequenceFetch([rateLimitSpec()]);
    const retrying = createRetryingFetch(fetch, { provider: "deepseek", ...FAST });

    const res = await retrying("https://deepseek.mock/v1/chat/completions", { method: "POST", body: "{}" });

    assert.equal(calls.value, 3, "重试 3 次耗尽预算");
    assert.equal(res.status, 429, "透传最后 429");
  });
});

// ── openai-responses 协议（OpenAI Responses API）—— URL 构造与归一化 ──────
// 新增协议：provider.responses() 内部固定拼 baseURL + "/responses"。
// 因 retry/concurrency fetch 会捕获 URL，这里通过抛错的方式只验证 URL，不做完整流解析。
// 注意：responses 模型在 fetch 抛错时 stream 不会自然结束，必须给 abortSignal 兜底防悬挂。

describe("openai-responses protocol URL construction", () => {
  it("normalizeResponsesBaseUrl: strips trailing /responses and slashes", () => {
    assert.equal(normalizeResponsesBaseUrl("https://opencode.ai/zen/go/v1/responses"), "https://opencode.ai/zen/go/v1");
    assert.equal(normalizeResponsesBaseUrl("https://opencode.ai/zen/go/v1/responses/"), "https://opencode.ai/zen/go/v1");
    assert.equal(normalizeResponsesBaseUrl("https://opencode.ai/zen/go/v1///"), "https://opencode.ai/zen/go/v1");
    assert.equal(normalizeResponsesBaseUrl("https://opencode.ai/zen/go/v1"), "https://opencode.ai/zen/go/v1");
  });

  it("normalizeResponsesBaseUrl: /responses in the middle is preserved (service root only strips suffix)", () => {
    assert.equal(normalizeResponsesBaseUrl("https://x.com/responses/v1"), "https://x.com/responses/v1");
    assert.equal(normalizeResponsesBaseUrl("https://x.com/api/responses"), "https://x.com/api");
  });

  it("normalizeResponsesBaseUrl: strips repeated /responses suffix (idempotent)", () => {
    // 对任意层数的尾部 /responses 重复段都剥净，保证不会与 SDK 自动追加的 /responses 叠加。
    assert.equal(
      normalizeResponsesBaseUrl("https://opencode.ai/zen/go/v1/responses/responses"),
      "https://opencode.ai/zen/go/v1",
    );
    assert.equal(
      normalizeResponsesBaseUrl("https://opencode.ai/zen/go/v1/responses/responses/"),
      "https://opencode.ai/zen/go/v1",
    );
  });

  it("normalizeResponsesBaseUrl: degenerate inputs do not crash (empty / bare / single)", () => {
    // 正回归：异常但可能的输入不应抛错，也不应误剥真实路径段。
    assert.equal(normalizeResponsesBaseUrl(""), "");
    assert.equal(normalizeResponsesBaseUrl("responses"), "responses");
    assert.equal(normalizeResponsesBaseUrl("https://x.com/responses"), "https://x.com");
    assert.equal(normalizeResponsesBaseUrl("https://x.com/v1"), "https://x.com/v1");
  });

  it("createModel with openai-responses hits {base}/responses (not /chat/completions)", async () => {
    const urls: string[] = [];
    const originalFetch = globalThis.fetch;
    const captureFetch: typeof fetch = async (input: unknown) => {
      urls.push(typeof input === "string" ? input : String(input));
      throw new Error("captured URL only");
    };
    globalThis.fetch = captureFetch;
    try {
      const model = createModel({
        protocol: "openai-responses",
        provider: "muse",
        model: "muse-spark-1.2-contributor",
        api_key: "sk-key",
        base_url: "https://opencode.ai/zen/go/v1",
      });
      await streamText({ model, prompt: "hi", maxOutputTokens: 16, abortSignal: AbortSignal.timeout(5000) }).text.catch(() => {});
    } finally {
      globalThis.fetch = originalFetch;
    }
    assert.ok(urls.length >= 1, "fetch should have been called");
    assert.ok(
      urls.some((u) => u.includes("opencode.ai/zen/go/v1/responses")),
      `expected …/v1/responses, got: ${urls.join(", ")}`,
    );
    assert.ok(
      !urls.some((u) => u.includes("/chat/completions")),
      `must not hit chat/completions: ${urls.join(", ")}`,
    );
  });

  it("createModel with openai-responses strips errantly-pasted trailing /responses from base_url", async () => {
    const urls: string[] = [];
    const originalFetch = globalThis.fetch;
    const captureFetch: typeof fetch = async (input: unknown) => {
      urls.push(typeof input === "string" ? input : String(input));
      throw new Error("captured URL only");
    };
    globalThis.fetch = captureFetch;
    try {
      const model = createModel({
        protocol: "openai-responses",
        provider: "muse",
        model: "muse-spark-1.2-contributor",
        api_key: "sk-key",
        base_url: "https://opencode.ai/zen/go/v1/responses",
      });
      await streamText({ model, prompt: "hi", maxOutputTokens: 16, abortSignal: AbortSignal.timeout(5000) }).text.catch(() => {});
    } finally {
      globalThis.fetch = originalFetch;
    }
    assert.ok(urls.length >= 1, "fetch should have been called");
    assert.ok(
      urls.some((u) => u.includes("/zen/go/v1/responses")),
      `expected exactly one /responses (no /responses/responses), got: ${urls.join(", ")}`,
    );
    assert.ok(
      !urls.some((u) => u.includes("/responses/responses")),
      `must not double-append /responses: ${urls.join(", ")}`,
    );
  });

  it("createModel with openai protocol still hits /chat/completions (no regression)", async () => {
    const urls: string[] = [];
    const originalFetch = globalThis.fetch;
    const captureFetch: typeof fetch = async (input: unknown) => {
      urls.push(typeof input === "string" ? input : String(input));
      throw new Error("captured URL only");
    };
    globalThis.fetch = captureFetch;
    try {
      const model = createModel({
        protocol: "openai",
        provider: "deepseek",
        model: "deepseek-v4-pro",
        api_key: "sk-key",
        base_url: "https://api.deepseek.com",
      });
      await streamText({ model, prompt: "hi", maxOutputTokens: 16, abortSignal: AbortSignal.timeout(5000) }).text.catch(() => {});
    } finally {
      globalThis.fetch = originalFetch;
    }
    assert.ok(urls.length >= 1, "fetch should have been called");
    assert.ok(
      urls.some((u) => u.includes("/chat/completions")),
      `expected /chat/completions, got: ${urls.join(", ")}`,
    );
  });
});

// ---------------------------------------------------------------------------
// 中转 relay 瞬态 400（stale function call）透明重试 —— V3b Loop TDD
//
// 实证：opencode 中转对 Responses item_reference 解析抖动——同形状请求有时成功
// 有时报 400 "No function call found for function call output"（请求本身无辜）。
// fetch 层对该精确串透明重试，成功即返回，AI SDK 看不到错误。
// ---------------------------------------------------------------------------

function relayStaleCall(): ResSpec {
  return {
    status: 400,
    contentType: "application/json",
    body: JSON.stringify({
      model: "muse-spark-1.3-contributor",
      error: {
        param: "call_id",
        type: "invalid_request_error",
        message: "Error from provider (Console Go): Upstream request failed: [invalid_request_error] No function call found for function call output with call_id 'call_mock123'",
      },
    }),
  };
}

function otherBadRequest(): ResSpec {
  return {
    status: 400,
    contentType: "application/json",
    body: JSON.stringify({
      error: { type: "invalid_request_error", message: "Some other client error" },
    }),
  };
}

describe("createRetryingFetch — relay stale-call 400 重试", () => {
  const FAST = { maxAttempts: 5, backoffMs: 1, backoffMaxMs: 8 };

  it("retries 400 stale-call until success", async () => {
    const { fetch, calls } = sequenceFetch([relayStaleCall(), relayStaleCall(), successSSE()]);
    const retrying = createRetryingFetch(fetch, { provider: "opencode-go", ...FAST });

    const res = await retrying("https://opencode.ai/zen/go/v1/responses", { method: "POST", body: "{}" });

    assert.equal(calls.value, 3, "应重试到第 3 次成功");
    assert.equal(res.status, 200, "最终返回成功响应");
  });

  it("does not retry other 400 (passthrough)", async () => {
    const { fetch, calls } = sequenceFetch([otherBadRequest()]);
    const retrying = createRetryingFetch(fetch, { provider: "opencode-go", ...FAST });

    const res = await retrying("https://opencode.ai/zen/go/v1/responses", { method: "POST", body: "{}" });

    assert.equal(calls.value, 1, "其他 400 不得重试");
    assert.equal(res.status, 400, "原样透传");
  });

  it("does not retry non-JSON 400 (passthrough)", async () => {
    const { fetch, calls } = sequenceFetch([{ status: 400, contentType: "text/plain", body: "bad" }]);
    const retrying = createRetryingFetch(fetch, { provider: "opencode-go", ...FAST });

    const res = await retrying("https://opencode.ai/zen/go/v1/responses", { method: "POST", body: "{}" });

    assert.equal(calls.value, 1, "非 JSON 400 不得重试");
    assert.equal(res.status, 400, "原样透传");
  });

  it("caps stale-call retries at 5 tries (no 200-attempt black hole)", async () => {
    const { fetch, calls } = sequenceFetch([
      relayStaleCall(), relayStaleCall(), relayStaleCall(),
      relayStaleCall(), relayStaleCall(), relayStaleCall(), successSSE(),
    ]);
    const retrying = createRetryingFetch(fetch, { provider: "opencode-go", maxAttempts: 200, backoffMs: 1, backoffMaxMs: 8 });

    const res = await retrying("https://opencode.ai/zen/go/v1/responses", { method: "POST", body: "{}" });

    assert.equal(calls.value, 5, "持续坏时 5 次即停，不烧完 200 预算");
    assert.equal(res.status, 400, "透传最后一次失败");
  });
});

