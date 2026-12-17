/**
 * 并发互斥异常分析测试 — C2: SSE 流中途截断不应被误判为正常完成
 *
 * 场景：server 崩溃 / 网络中断导致 SSE 流在未发送 done 事件的情况下被关闭。
 * http-transport 的 reader.read() 返回 { done: true }，当前代码（修复前）
 * 在 `!doneReceived && !signal?.aborted` 时 fallback 调 onDone() —— 把"流截断"
 * 伪装成"正常完成"，用户看不到任何错误，回复像被正常结束。
 *
 * 缺陷：流截断应报错（onError），让 ChatPanel 走 completeCurrentMessage("error")
 * 强制刷新 map + 显示网络错误提示，而非静默"完成"。
 *
 * 本测试用 controllable stream 模拟：发一个 text chunk 后 close()（不发 done），
 * 断言修复后调 onError 而非 onDone。注意：abort 路径仍静默（M2 契约不变），
 * 这里测的是「非 abort 的异常结束」。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { HttpTransport } from "./http-transport.js";
import type { StreamCallbacks } from "./transport.js";

const encoder = new TextEncoder();
function encode(text: string): Uint8Array {
  return encoder.encode(text);
}
function sseEvent(payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}
function textEvent(content: string): string {
  return sseEvent({ type: "text", content });
}

interface ControllableStream {
  stream: ReadableStream<Uint8Array>;
  enqueue: (chunk: string) => void;
  close: () => void;
}
function makeControllableStream(): ControllableStream {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(c) { controller = c; },
  });
  return {
    stream,
    enqueue: (chunk: string) => {
      try { controller?.enqueue(encode(chunk)); } catch { /* closed */ }
    },
    close: () => {
      try { controller?.close(); } catch { /* already closed */ }
    },
  };
}

function sseResponse(stream: ReadableStream<Uint8Array>): Response {
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function streamParams(): Record<string, unknown> {
  return { _url: "/api/chat/default", _method: "POST", userId: "default", message: "hi" };
}

function recordingCallbacks(): StreamCallbacks & {
  chunks: string[];
  readonly doneCalls: number;
  readonly errorCalls: number;
  lastError?: string;
} {
  const chunks: string[] = [];
  let doneCalls = 0;
  let errorCalls = 0;
  let lastError: string | undefined;
  return {
    onChunk: (text: string) => { chunks.push(text); },
    onDone: () => { doneCalls++; },
    onError: (error: string) => { errorCalls++; lastError = error; },
    get chunks() { return chunks; },
    get doneCalls() { return doneCalls; },
    get errorCalls() { return errorCalls; },
    get lastError() { return lastError; },
  };
}

describe("C2: SSE stream truncated mid-flight is reported as error, not silent done", () => {
  let transport: HttpTransport;
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockFetch = vi.fn();
    transport = new HttpTransport({ fetchFn: mockFetch });
  });

  it("BUG: stream closed without done event (no abort) reports onError not onDone", async () => {
    // Simulate server crash / network drop: stream emits one chunk then closes
    // WITHOUT a done event and WITHOUT an abort signal.
    const cs = makeControllableStream();
    mockFetch.mockResolvedValue(sseResponse(cs.stream));

    const cbs = recordingCallbacks();
    const streamPromise = transport.stream("chat:send", streamParams(), cbs);

    cs.enqueue(textEvent("partial reply"));
    await Promise.resolve();
    await Promise.resolve();
    // Close the stream without a done event — mimics a severed connection.
    cs.close();

    await streamPromise;

    // C2 fix: a truncated stream (no done, no abort) must be reported as an
    // error so the UI can refresh the map + show a network error, rather than
    // silently looking like a normal completion.
    expect(cbs.chunks).toEqual(["partial reply"]);
    expect(cbs.errorCalls).toBe(1);
    expect(cbs.doneCalls).toBe(0, "fallback onDone must NOT fire for a truncated stream");
    expect(cbs.lastError).toBeTruthy();
  });

  it("abort path unchanged: aborted mid-stream stays silent (no onError, no onDone)", async () => {
    // Regression guard for M2 contract: user-initiated abort is still silent.
    // The C2 fix must NOT turn aborts into errors.
    const controller = new AbortController();
    const cs = makeControllableStream();
    // Wire abort → close so reader.read() resolves with { done: true } (same
    // technique as transport.cross-func-m2-stream-abort.test.ts).
    controller.signal.addEventListener("abort", () => cs.close());
    mockFetch.mockResolvedValue(sseResponse(cs.stream));

    const cbs = recordingCallbacks();
    const streamPromise = transport.stream("chat:send", streamParams(), cbs, controller.signal);

    cs.enqueue(textEvent("x"));
    await Promise.resolve();
    await Promise.resolve();

    controller.abort();
    await streamPromise;

    expect(cbs.errorCalls).toBe(0, "abort must remain silent — not turned into an error");
    expect(cbs.doneCalls).toBe(0);
  });

  it("normal completion with done event unchanged: onDone fires exactly once, no onError", async () => {
    // Regression guard: a properly-terminated stream (done event received) is
    // unaffected by the C2 fix.
    mockFetch.mockResolvedValue(
      new Response(textEvent("hi") + sseEvent({ type: "done", trace_id: "t1" }), {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      }),
    );
    const cbs = recordingCallbacks();
    await transport.stream("chat:send", streamParams(), cbs);

    expect(cbs.chunks).toEqual(["hi"]);
    expect(cbs.doneCalls).toBe(1);
    expect(cbs.errorCalls).toBe(0);
  });
});
