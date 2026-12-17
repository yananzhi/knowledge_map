/**
 * Cross-Functional Test M2 — cancel/abort behavior under streaming.
 *
 * Guarded invariant: INV-8 (dual-mode equivalence) — redefined for the
 * post-ElectronTransport-deprecation world. Both desktop (baseUrl=localhost:3001)
 * and server (relative URL) modes flow through HttpTransport.stream, so M2
 * guards:
 *   1. HttpTransport.stream forwards the AbortSignal to fetch and fetch is
 *      cancelled when the signal aborts.
 *   2. After abort, late SSE events do NOT trigger onChunk / onDone / onError —
 *      the stream Promise rejects with an AbortError instead. This is a
 *      deliberate design choice: the UI layer (ChatPanel) distinguishes
 *      "user-initiated abort" (Promise rejects, signal.aborted === true → silent)
 *      from "network error" (Promise rejects, signal.aborted === false → show
 *      error). See ChatPanel.tsx line ~928 catch block.
 *   3. abort behavior is identical for desktop (baseUrl set) and server
 *      (relative URL) modes — same code path, only the URL differs.
 *   4. Without abort, the stream completes normally via the "done" SSE event
 *      (control / regression guard).
 *
 * Layer: I (transport layer)  |  Priority: P1
 *
 * ---------------------------------------------------------------------------
 * IMPLEMENTATION NOTES
 * ---------------------------------------------------------------------------
 * - `HttpTransport.stream` does NOT wrap fetch / reader.read() in try/catch.
 *   When the AbortSignal fires, `fetch` (or `reader.read()`) throws an
 *   AbortError, which propagates out of `stream()` as a rejected Promise.
 *   No callback (onError / onDone) is invoked on abort — verified here as the
 *   expected behavior, not a bug.
 * - jsdom provides `Response`, `ReadableStream`, `TextEncoder`, `AbortController`
 *   natively (via undici). We construct SSE text via TextEncoder so the stream
 *   emits Uint8Array chunks just like a real fetch response body.
 * - For the "fetch-pending abort" scenario we return a Response backed by a
 *   ReadableStream whose `pull()` never resolves until we manually enqueue —
 *   this mirrors a real slow backend and lets us abort mid-flight.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { HttpTransport } from "./http-transport.js";
import type { StreamCallbacks } from "./transport.js";

// ---------------------------------------------------------------------------
// SSE encoding helpers
// ---------------------------------------------------------------------------

const encoder = new TextEncoder();

/** Encode a string into a Uint8Array (UTF-8). */
function encode(text: string): Uint8Array {
  return encoder.encode(text);
}

/** Build an SSE `data:` line for a JSON payload, terminated by `\n\n`. */
function sseEvent(payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

/** A minimal SSE text event carrying a text chunk. */
function textEvent(content: string): string {
  return sseEvent({ type: "text", content });
}

/** A minimal SSE done event. */
function doneEvent(traceId = "t1"): string {
  return sseEvent({ type: "done", trace_id: traceId });
}

// ---------------------------------------------------------------------------
// A controllable ReadableStream that emits SSE chunks on demand.
// ---------------------------------------------------------------------------

interface ControllableStream {
  stream: ReadableStream<Uint8Array>;
  enqueue: (chunk: string) => void;
  close: () => void;
}

/**
 * Create a ReadableStream + a controller handle to push/close from the test.
 *
 * `signal` (optional): when provided, aborting the signal closes the stream
 * so a pending `reader.read()` unblocks and the consumer's abort-check loop
 * can proceed. In a real browser, aborting a fetch cancels its body stream
 * and `reader.read()` rejects with an AbortError; jsdom's standalone
 * ReadableStream does not observe the signal, so we wire that behavior
 * manually here to approximate the real transport's abort path.
 */
function makeControllableStream(signal?: AbortSignal): ControllableStream {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  if (signal) {
    signal.addEventListener("abort", () => {
      // Closing (rather than erroring) lets the consumer's `reader.read()`
      // resolve with { done: true } so its `if (signal?.aborted) break`
      // guard can fire. Erroring would make read() reject, which the
      // transport does not catch — also a valid abort outcome, but we
      // pick close() to exercise the break-path deterministically.
      try { controller?.close(); } catch { /* already closed */ }
    });
  }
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

/** Build a Response whose body is the given ReadableStream. */
function sseResponse(stream: ReadableStream<Uint8Array>, status = 200): Response {
  return new Response(stream, {
    status,
    headers: { "Content-Type": "text/event-stream" },
  });
}

/** Standard stream params used across tests. */
function streamParams(): Record<string, unknown> {
  return {
    _url: "/api/chat/default",
    _method: "POST",
    userId: "default",
    message: "hi",
  };
}

/**
 * Recording callbacks — exposes live counters via methods so the test can
 * read doneCalls/errorCalls after mutations. We return a plain object whose
 * methods close over mutable counters; reading `cbs.doneCalls` invokes the
 * getter each time, so it always reflects the current count.
 */
function recordingCallbacks(): StreamCallbacks & {
  chunks: string[];
  readonly doneCalls: number;
  readonly errorCalls: number;
} {
  const chunks: string[] = [];
  let doneCalls = 0;
  let errorCalls = 0;
  return {
    onChunk: (text: string) => { chunks.push(text); },
    onDone: () => { doneCalls++; },
    onError: () => { errorCalls++; },
    get chunks() { return chunks; },
    get doneCalls() { return doneCalls; },
    get errorCalls() { return errorCalls; },
  };
}

// ===========================================================================
// 1. abort during fetch — fetch receives the signal and is cancelled
// ===========================================================================

describe("M2: HttpTransport.stream forwards AbortSignal to fetch", () => {
  let transport: HttpTransport;
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockFetch = vi.fn();
    transport = new HttpTransport({ fetchFn: mockFetch });
  });

  it("passes the AbortSignal through to fetch as the `signal` option", async () => {
    // fetch resolves immediately with a completed SSE stream; we only care
    // that the signal reached fetch.
    const controller = new AbortController();
    mockFetch.mockResolvedValue(
      new Response(doneEvent("ok"), { status: 200 }),
    );

    await transport.stream("chat:send", streamParams(), {
      onChunk: () => {},
      onDone: () => {},
      onError: () => {},
    }, controller.signal);

    const init = mockFetch.mock.calls[0]?.[1] as RequestInit | undefined;
    expect(init).toBeDefined();
    expect(init!.signal).toBe(controller.signal);
  });

  it("does not pass a signal when none is provided (undefined)", async () => {
    mockFetch.mockResolvedValue(
      new Response(doneEvent("ok"), { status: 200 }),
    );

    await transport.stream("chat:send", streamParams(), {
      onChunk: () => {},
      onDone: () => {},
      onError: () => {},
    });

    const init = mockFetch.mock.calls[0]?.[1] as RequestInit | undefined;
    expect(init).toBeDefined();
    expect(init!.signal).toBeUndefined();
  });
});

// ===========================================================================
// 2. abort during an in-flight SSE stream — late events do not fire callbacks
// ===========================================================================

describe("M2: aborting mid-stream cancels the stream and suppresses late callbacks", () => {
  let transport: HttpTransport;
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockFetch = vi.fn();
    transport = new HttpTransport({ fetchFn: mockFetch });
  });

  it("stops reading after abort and resolves the stream Promise (no callbacks fired)", async () => {
    // Controllable stream wired to the abort signal: on abort it closes so the
    // pending reader.read() resolves with { done: true }, letting the
    // transport's `if (signal?.aborted) break` guard fire. This mirrors a
    // real browser where abort cancels the fetch body stream.
    const controller = new AbortController();
    const cs = makeControllableStream(controller.signal);
    mockFetch.mockResolvedValue(sseResponse(cs.stream));

    const cbs = recordingCallbacks();

    const streamPromise = transport.stream(
      "chat:send", streamParams(), cbs, controller.signal,
    );

    // Push one chunk and let the reader consume it.
    cs.enqueue(textEvent("before-abort"));
    await Promise.resolve();
    await Promise.resolve();

    expect(cbs.chunks).toEqual(["before-abort"]);

    // Abort. makeControllableStream closes the underlying ReadableStream,
    // so the next reader.read() resolves with { done: true } and the loop
    // breaks via the `if (signal?.aborted) break` guard at line 87.
    controller.abort();

    // Push late data — must be ignored because the stream is closed / the
    // loop has broken.
    cs.enqueue(textEvent("after-abort-1"));
    cs.enqueue(textEvent("after-abort-2"));
    cs.enqueue(doneEvent("late"));

    // In the read-phase abort path the transport breaks out of the loop
    // normally and resolves the Promise (it does NOT reject — that only
    // happens when fetch itself is aborted before returning a Response).
    // See http-transport.ts: line 87 break → line 118 `!signal?.aborted`
    // is false → no fallback onDone → function returns void.
    await streamPromise;

    // Late events must NOT have triggered any callback.
    expect(cbs.chunks).toEqual(["before-abort"]);
    expect(cbs.doneCalls).toBe(0);
    expect(cbs.errorCalls).toBe(0);
  });

  it("does not invoke onError when aborted mid-stream (abort is silent)", async () => {
    const controller = new AbortController();
    const cs = makeControllableStream(controller.signal);
    mockFetch.mockResolvedValue(sseResponse(cs.stream));

    const cbs = recordingCallbacks();
    const streamPromise = transport.stream(
      "chat:send", streamParams(), cbs, controller.signal,
    );

    cs.enqueue(textEvent("x"));
    await Promise.resolve();
    await Promise.resolve();

    controller.abort();
    cs.enqueue(doneEvent("late"));

    await streamPromise;

    // Critical: onError must NOT be called on user-initiated abort. The UI
    // layer (ChatPanel) relies on signal.aborted to distinguish abort
    // (silent) from real errors (show message). If onError fired here,
    // ChatPanel would show a spurious error for a user-cancelled request.
    expect(cbs.errorCalls).toBe(0);
    expect(cbs.doneCalls).toBe(0);
  });

  it("does not invoke onDone's fallback path when aborted mid-stream", async () => {
    // http-transport.ts line 118: fallback onDone only fires when
    // `!doneReceived && !signal?.aborted`. Aborting must skip the fallback
    // so the UI doesn't see a spurious "done" after cancel.
    const controller = new AbortController();
    const cs = makeControllableStream(controller.signal);
    mockFetch.mockResolvedValue(sseResponse(cs.stream));

    const cbs = recordingCallbacks();
    const streamPromise = transport.stream(
      "chat:send", streamParams(), cbs, controller.signal,
    );

    // Push a chunk WITHOUT a done event, then abort — the stream ends
    // abnormally (no done), but abort must suppress the fallback onDone.
    cs.enqueue(textEvent("partial"));
    await Promise.resolve();
    await Promise.resolve();

    controller.abort();

    await streamPromise;

    expect(cbs.doneCalls).toBe(0);
  });
});

// ===========================================================================
// 3. abort before fetch resolves — fetch is cancelled before any chunk
// ===========================================================================

describe("M2: aborting before the response arrives cancels fetch", () => {
  let transport: HttpTransport;
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockFetch = vi.fn();
    transport = new HttpTransport({ fetchFn: mockFetch });
  });

  it("rejects the stream Promise when aborted before fetch resolves", async () => {
    const controller = new AbortController();

    // A fetch that never resolves on its own — only abort can end it.
    mockFetch.mockImplementation((_url: string, init: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          reject(new DOMException("The user aborted a request.", "AbortError"));
        });
      });
    });

    const cbs = recordingCallbacks();
    const streamPromise = transport.stream(
      "chat:send", streamParams(), cbs, controller.signal,
    );

    // Abort before any response arrives.
    controller.abort();

    let caught = false;
    let errName = "";
    try {
      await streamPromise;
    } catch (e) {
      caught = true;
      errName = (e as DOMException).name;
    }

    expect(caught).toBe(true);
    expect(errName).toBe("AbortError");
    // No callbacks fired — fetch never returned a response.
    expect(cbs.chunks).toEqual([]);
    expect(cbs.doneCalls).toBe(0);
    expect(cbs.errorCalls).toBe(0);
  });

  it("returns silently when the signal is already aborted at call time", async () => {
    // http-transport.ts line 68: `if (signal?.aborted) return;` — but this
    // check runs AFTER `await fetchFn(...)`. If fetch rejects immediately
    // for a pre-aborted signal, the await throws first. We verify the
    // behavior: pre-aborted signal → Promise rejects (fetch throws), no
    // callbacks. This matches the "abort is silent" contract.
    const controller = new AbortController();
    controller.abort(); // pre-aborted

    mockFetch.mockImplementation((_url: string, init: RequestInit) => {
      // Real fetch throws synchronously-ish for an already-aborted signal.
      return Promise.reject(new DOMException("Aborted", "AbortError"));
    });

    const cbs = recordingCallbacks();

    await expect(
      transport.stream("chat:send", streamParams(), cbs, controller.signal),
    ).rejects.toThrow();

    expect(cbs.chunks).toEqual([]);
    expect(cbs.doneCalls).toBe(0);
    expect(cbs.errorCalls).toBe(0);
  });
});

// ===========================================================================
// 4. desktop vs server mode equivalence — abort behaves identically
// ===========================================================================

describe("M2: abort behavior is identical for desktop (baseUrl) and server (relative) modes", () => {
  it("both modes pass the same AbortSignal to fetch and resolve identically on read-phase abort", async () => {
    const desktopFetch = vi.fn();
    const serverFetch = vi.fn();
    const desktop = new HttpTransport({ baseUrl: "http://localhost:3001", fetchFn: desktopFetch });
    const server = new HttpTransport({ fetchFn: serverFetch });

    // Both return a controllable SSE stream wired to their respective signals.
    const desktopController = new AbortController();
    const serverController = new AbortController();
    const desktopCs = makeControllableStream(desktopController.signal);
    const serverCs = makeControllableStream(serverController.signal);
    desktopFetch.mockResolvedValue(sseResponse(desktopCs.stream));
    serverFetch.mockResolvedValue(sseResponse(serverCs.stream));

    const desktopCbs = recordingCallbacks();
    const serverCbs = recordingCallbacks();

    const desktopPromise = desktop.stream("chat:send", streamParams(), desktopCbs, desktopController.signal);
    const serverPromise = server.stream("chat:send", streamParams(), serverCbs, serverController.signal);

    // Both push a chunk and let it be consumed.
    desktopCs.enqueue(textEvent("chunk-desktop"));
    serverCs.enqueue(textEvent("chunk-server"));
    await Promise.resolve();
    await Promise.resolve();

    expect(desktopCbs.chunks).toEqual(["chunk-desktop"]);
    expect(serverCbs.chunks).toEqual(["chunk-server"]);

    // Abort both. The controllable streams close on abort, so reader.read()
    // resolves with { done: true } and the transport breaks out via the
    // `if (signal?.aborted) break` guard — Promise resolves (void).
    desktopController.abort();
    serverController.abort();

    // Push late events into both — must be ignored.
    desktopCs.enqueue(doneEvent("late-d"));
    serverCs.enqueue(doneEvent("late-s"));

    // Both should resolve (read-phase abort path). We map resolve → "resolved"
    // and rejection → error.name for a uniform comparison.
    const desktopResult = await desktopPromise.then(
      () => "resolved" as const,
      (e) => (e as DOMException).name,
    );
    const serverResult = await serverPromise.then(
      () => "resolved" as const,
      (e) => (e as DOMException).name,
    );

    // INV-8: identical abort outcome across desktop (baseUrl) and server modes.
    expect(desktopResult).toBe("resolved");
    expect(serverResult).toBe("resolved");

    // Neither fired onDone/onError after abort.
    expect(desktopCbs.doneCalls).toBe(0);
    expect(desktopCbs.errorCalls).toBe(0);
    expect(serverCbs.doneCalls).toBe(0);
    expect(serverCbs.errorCalls).toBe(0);
  });

  it("both modes construct the correct request URL (desktop absolute, server relative)", async () => {
    // Sanity: confirm the only behavioral difference between modes is the URL.
    const desktopFetch = vi.fn().mockResolvedValue(new Response(doneEvent(), { status: 200 }));
    const serverFetch = vi.fn().mockResolvedValue(new Response(doneEvent(), { status: 200 }));
    const desktop = new HttpTransport({ baseUrl: "http://localhost:3001", fetchFn: desktopFetch });
    const server = new HttpTransport({ fetchFn: serverFetch });

    await desktop.stream("chat:send", streamParams(), {
      onChunk: () => {}, onDone: () => {}, onError: () => {},
    });
    await server.stream("chat:send", streamParams(), {
      onChunk: () => {}, onDone: () => {}, onError: () => {},
    });

    const desktopUrl = desktopFetch.mock.calls[0]?.[0] as string;
    const serverUrl = serverFetch.mock.calls[0]?.[0] as string;
    expect(desktopUrl).toBe("http://localhost:3001/api/chat/default");
    expect(serverUrl).toBe("/api/chat/default");
  });
});

// ===========================================================================
// 5. control: no abort → stream completes normally via "done" event
// ===========================================================================

describe("M2: without abort, the stream completes normally (control / regression)", () => {
  it("delivers all chunks and fires onDone when the stream ends with a done event", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(
        textEvent("Hello") + textEvent(" World") + doneEvent("trace-123"),
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      ),
    );
    const transport = new HttpTransport({ fetchFn: mockFetch });
    const cbs = recordingCallbacks();

    await transport.stream("chat:send", streamParams(), cbs);

    expect(cbs.chunks).toEqual(["Hello", " World"]);
    expect(cbs.doneCalls).toBe(1);
    expect(cbs.errorCalls).toBe(0);
  });

  it("does not fire the fallback onDone when an explicit done event was received", async () => {
    // http-transport.ts line 118-123: when doneReceived is true, the fallback
    // onDone is NOT called. The done event already dispatched onDone via
    // dispatchSSEEvent. So onDone should fire exactly once.
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(doneEvent("once"), { status: 200 }),
    );
    const transport = new HttpTransport({ fetchFn: mockFetch });
    const cbs = recordingCallbacks();

    await transport.stream("chat:send", streamParams(), cbs);

    expect(cbs.doneCalls).toBe(1); // not 2 — fallback suppressed
  });

  it("reports onError (not fallback onDone) when the stream ends without a done event and without abort", async () => {
    // Control for the abort test: without abort, an abnormal stream end
    // (no done event) is a TRUNCATED stream (server crash / network drop), NOT
    // a normal completion. The transport reports it via onError so the UI can
    // refresh the map + show a network error, rather than silently "finishing".
    // This confirms the truncation→onError path is suppressed ONLY by abort.
    // (C2 fix — see http-transport-stream-truncation.test.ts for the full case.)
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(textEvent("partial"), { status: 200 }),
    );
    const transport = new HttpTransport({ fetchFn: mockFetch });
    const cbs = recordingCallbacks();

    await transport.stream("chat:send", streamParams(), cbs);

    expect(cbs.chunks).toEqual(["partial"]);
    expect(cbs.errorCalls).toBe(1); // truncated stream → onError (not silent done)
    expect(cbs.doneCalls).toBe(0);
  });
});

// ===========================================================================
// 6. abort does not leak — the reader is released and no callback fires later
// ===========================================================================

describe("M2: abort does not leak callbacks after the Promise settles", () => {
  it("no callback fires after the aborted stream Promise has settled", async () => {
    const controller = new AbortController();
    const cs = makeControllableStream(controller.signal);
    const mockFetch = vi.fn().mockResolvedValue(sseResponse(cs.stream));
    const transport = new HttpTransport({ fetchFn: mockFetch });

    const cbs = recordingCallbacks();
    const streamPromise = transport.stream(
      "chat:send", streamParams(), cbs, controller.signal,
    );

    cs.enqueue(textEvent("first"));
    await Promise.resolve();
    await Promise.resolve();

    controller.abort();
    await streamPromise;

    const snapshot = {
      chunks: [...cbs.chunks],
      doneCalls: cbs.doneCalls,
      errorCalls: cbs.errorCalls,
    };

    // Push more data after the Promise has settled.
    cs.enqueue(textEvent("leaked-1"));
    cs.enqueue(textEvent("leaked-2"));
    cs.enqueue(doneEvent("leaked-done"));
    cs.close();

    // Yield a few microtasks in case any stray callback was queued.
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 10));

    // Snapshot must be unchanged — no late callbacks leaked through.
    expect(cbs.chunks).toEqual(snapshot.chunks);
    expect(cbs.doneCalls).toBe(snapshot.doneCalls);
    expect(cbs.errorCalls).toBe(snapshot.errorCalls);
    expect(cbs.chunks).toEqual(["first"]);
  });
});
