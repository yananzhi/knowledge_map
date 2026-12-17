/**
 * 应用层中止通道 — HttpTransport.stream abort 行为（T1/T2/T3）
 *
 * 对应 plan/tmp/2026-08-12-chat-abort-application-channel.md：
 *   T1 abort 时 reader.cancel 被调用（拆 TCP 连接，让后端 req.raw close 生效）
 *   T2 reader.read() 抛 AbortError（fetch abort 中断读循环）→ 不逃逸、静默
 *   T3 正常完成不调 cancel
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { HttpTransport } from "./http-transport.js";
import type { StreamCallbacks } from "./transport.js";

const encoder = new TextEncoder();

function sseResponse(stream: ReadableStream<Uint8Array>): Response {
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function streamParams(): Record<string, unknown> {
  return { _url: "/api/chat/default", _method: "POST", userId: "default", message: "hi" };
}

function recordingCallbacks(): StreamCallbacks {
  return {
    onChunk: () => {},
    onDone: () => {},
    onError: () => {},
  };
}

interface ControllableStream {
  stream: ReadableStream<Uint8Array>;
  enqueue: (chunk: string) => void;
  close: () => void;
  cancelCalls: number;
}

function makeControllableStream(): ControllableStream {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const cancelCalls = { count: 0 };
  const stream = new ReadableStream<Uint8Array>({
    start(c) { controller = c; },
    cancel() { cancelCalls.count++; },
  });
  return {
    stream,
    enqueue: (chunk: string) => {
      try { controller?.enqueue(encoder.encode(chunk)); } catch { /* closed */ }
    },
    close: () => {
      try { controller?.close(); } catch { /* already closed */ }
    },
    get cancelCalls() { return cancelCalls.count; },
  };
}

describe("HttpTransport.stream — abort 时拆连接（reader.cancel）+ AbortError 静默", () => {
  let transport: HttpTransport;
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockFetch = vi.fn();
    transport = new HttpTransport({ fetchFn: mockFetch });
  });

  it("T1: abort signal 触发时调用 reader.cancel()（拆 TCP，让后端 close 生效）", async () => {
    const controller = new AbortController();
    // fake reader：read() 在 abort 时 reject AbortError（模拟真实 fetch abort
    // 中断读循环），cancel() 记录调用。用 fake 而非 jsdom 的 Response(stream)
    // —— jsdom 的 body stream cancel 钩子不保证被转发，fake 精确可控。
    const cancelSpy = vi.fn(() => Promise.resolve());
    const readP = new Promise<ReadableStreamReadResult<Uint8Array>>((_resolve, reject) => {
      controller.signal.addEventListener("abort", () => {
        reject(new DOMException("aborted", "AbortError"));
      }, { once: true });
    });
    const fakeReader = { read: () => readP, cancel: cancelSpy };
    const fakeRes = { ok: true, body: { getReader: () => fakeReader } };
    mockFetch.mockResolvedValue(fakeRes as unknown as Response);

    const cbs = recordingCallbacks();
    const streamPromise = transport.stream("chat:send", streamParams(), cbs, controller.signal);

    await new Promise<void>((r) => setTimeout(r, 20));
    expect(cancelSpy).not.toHaveBeenCalled();

    controller.abort();
    await streamPromise;

    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });

  it("T2: read() 抛 AbortError 不逃逸、不调 onError/onDone（保持 M2 静默契约）", async () => {
    const controller = new AbortController();
    // 自定义 stream：read() 直接 reject AbortError（模拟真实 fetch abort）
    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.error(new DOMException("aborted", "AbortError"));
      },
      cancel() {},
    });
    mockFetch.mockResolvedValue(sseResponse(stream));

    const cbs = recordingCallbacks();
    const onError = vi.fn();
    const onDone = vi.fn();
    const transport2 = new HttpTransport({ fetchFn: mockFetch });
    const p = transport2.stream("chat:send", streamParams(), {
      onChunk: () => {},
      onError,
      onDone,
    }, controller.signal);

    // 先让 stream 进入 error 状态，read() 会 reject
    controller.abort();
    await expect(p).resolves.toBeUndefined();
    expect(onError).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
    void cbs;
  });

  it("T3: 正常完成（收到 done）不调用 reader.cancel", async () => {
    const cs = makeControllableStream();
    mockFetch.mockResolvedValue(sseResponse(cs.stream));

    const cbs = recordingCallbacks();
    const streamPromise = transport.stream("chat:send", streamParams(), cbs);

    cs.enqueue(`data: ${JSON.stringify({ type: "text", content: "hello" })}\n\n`);
    await Promise.resolve();
    await Promise.resolve();
    cs.enqueue(`data: ${JSON.stringify({ type: "done" })}\n\n`);
    await Promise.resolve();
    await Promise.resolve();
    cs.close();
    await streamPromise;

    expect(cs.cancelCalls).toBe(0, "正常完成不应 cancel");
  });

  it("T4: stream 正常结束后，abort listener 必须被移除（同一 signal 复用不累积 cancel）", async () => {
    const controller = new AbortController();
    const first = makeControllableStream();
    const second = makeControllableStream();
    mockFetch
      .mockResolvedValueOnce(sseResponse(first.stream))
      .mockResolvedValueOnce(sseResponse(second.stream));

    // 第一次 stream 正常完成（复用同一个 signal）
    const p1 = transport.stream("chat:send", streamParams(), recordingCallbacks(), controller.signal);
    first.enqueue(`data: ${JSON.stringify({ type: "done" })}\n\n`);
    await Promise.resolve();
    first.close();
    await p1;

    // 第二次 stream 用同一 signal
    const p2 = transport.stream("chat:send", streamParams(), recordingCallbacks(), controller.signal);
    second.enqueue(`data: ${JSON.stringify({ type: "done" })}\n\n`);
    await Promise.resolve();
    second.close();
    await p2;

    // 若 listener 未被移除，abort 会同时 cancel 两个已结束 stream 的 reader
    controller.abort();
    expect(first.cancelCalls).toBe(0, "已结束的 stream 不应再被 cancel（listener 已清理）");
    expect(second.cancelCalls).toBe(0, "已结束的 stream 不应再被 cancel（listener 已清理）");
  });
});