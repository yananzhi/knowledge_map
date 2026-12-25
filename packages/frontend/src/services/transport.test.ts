/**
 * Transport layer + dual-mode constraint tests.
 *
 * These tests verify that the Electron/IPC integration does not break
 * the browser (HTTP) mode and that the Transport abstraction correctly
 * isolates the two deployment modes.
 *
 * Constraints under test:
 *   1. HttpTransport strips internal keys (_url, _method, userId) from body
 *   2. HttpTransport does NOT strip business fields from body
 *   3. GET requests must not include body
 *   4. ElectronTransport delegates to window.electronAPI correctly
 *   5. dispatchSSEEvent handles all known event types and ignores unknowns
 *   6. config.ts: isDesktopMode() / getUserId() work in browser (no electronAPI)
 *   7. API functions pass correct channel names and internal keys
 *   8. extractUserId logic (from _url path patterns)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { HttpTransport } from "./http-transport.js";
import { ElectronTransport } from "./ipc-transport.js";
import { dispatchSSEEvent } from "./transport.js";
import type { Transport, StreamCallbacks, SSEEventData } from "./transport.js";

// ---------------------------------------------------------------------------
// 1. HttpTransport — internal key stripping
// ---------------------------------------------------------------------------

describe("HttpTransport: internal key stripping", () => {
  let transport: HttpTransport;
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    transport = new HttpTransport({ fetchFn: mockFetch });
  });

  it("should strip _url, _method, and userId from request body", async () => {
    await transport.request("config:updateLLM", {
      _url: "/api/config/default/llms/deepseek",
      _method: "PUT",
      userId: "default",
      name: "deepseek",
      api_key: "sk-test",
    });

    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe("PUT");
    const body = JSON.parse(init.body as string);
    expect(body).not.toHaveProperty("_url");
    expect(body).not.toHaveProperty("_method");
    expect(body).not.toHaveProperty("userId");
    expect(body.name).toBe("deepseek");
    expect(body.api_key).toBe("sk-test");
  });

  it("should NOT strip business fields from request body", async () => {
    await transport.request("config:addLLM", {
      _url: "/api/config/default/llms",
      _method: "POST",
      userId: "default",
      name: "my-config",
      config: { protocol: "openai", provider: "deepseek", model: "v3", api_key: "sk-123", base_url: "https://api.deepseek.com" },
      selected_node_id: "math-fraction",
      node_ids: ["a", "b"],
    });

    const body = JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string);
    expect(body.name).toBe("my-config");
    expect(body.config).toBeDefined();
    expect(body.selected_node_id).toBe("math-fraction");
    expect(body.node_ids).toEqual(["a", "b"]);
  });

  it("should use GET method by default and not include body for GET requests", async () => {
    await transport.request("map:readFull", {
      _url: "/api/map/default",
      userId: "default",
    });

    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe("GET");
    expect(init.body).toBeUndefined();
  });

  it("should build URL from params._url", async () => {
    await transport.request("map:readFull", {
      _url: "/api/map/user42",
      userId: "user42",
    });

    const [url] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/map/user42");
  });

  it("should throw on non-ok HTTP response with status text", async () => {
    mockFetch = vi.fn().mockResolvedValue(
      new Response("not found", { status: 404 }),
    );
    transport = new HttpTransport({ fetchFn: mockFetch });

    await expect(
      transport.request("map:readFull", { _url: "/api/map/x", userId: "x" }),
    ).rejects.toThrow("Request failed: 404");
  });
});

// ---------------------------------------------------------------------------
// 2. HttpTransport — SSE stream parsing
// ---------------------------------------------------------------------------

describe("HttpTransport: SSE stream parsing", () => {
  let transport: HttpTransport;

  beforeEach(() => {
    transport = new HttpTransport();
  });

  it("should parse multiline SSE events with data: prefix", async () => {
    const sseData = [
      'data: {"type":"text","content":"Hello"}\n\n',
      'data: {"type":"text","content":" World"}\n\n',
      'data: {"type":"done","trace_id":"t1"}\n\n',
    ].join("");

    const mockFetch = vi.fn().mockResolvedValue(
      new Response(sseData, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      }),
    );
    transport = new HttpTransport({ fetchFn: mockFetch });

    const chunks: string[] = [];
    let doneData: Record<string, unknown> | undefined;

    await transport.stream("chat:send", {
      _url: "/api/chat/default",
      _method: "POST",
      userId: "default",
      message: "hi",
    }, {
      onChunk: (text) => chunks.push(text),
      onDone: (data) => { doneData = data; },
      onError: () => {},
    });

    expect(chunks).toEqual(["Hello", " World"]);
    expect((doneData as Record<string, unknown>)?.trace_id).toBe("t1");
  });

  it("should call onError when stream ends without done event (truncated stream)", async () => {
    // C2 fix: a stream that ends without a done event (and without an abort)
    // is a TRUNCATED stream (server crash / network drop), not a normal
    // completion. The transport reports it via onError so the UI can refresh
    // the map + show a network error, instead of silently "finishing".
    const sseData = 'data: {"type":"text","content":"partial"}\n\n';

    const mockFetch = vi.fn().mockResolvedValue(
      new Response(sseData, { status: 200 }),
    );
    transport = new HttpTransport({ fetchFn: mockFetch });

    let doneCalled = false;
    let errorCalled = false;
    await transport.stream("chat:send", {
      _url: "/api/chat/default",
      _method: "POST",
      userId: "default",
      message: "hi",
    }, {
      onChunk: () => {},
      onDone: () => { doneCalled = true; },
      onError: () => { errorCalled = true; },
    });

    expect(errorCalled).toBe(true);
    expect(doneCalled).toBe(false);
  });

  it("should call onError on HTTP failure and not onDone", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response("bad", { status: 500 }),
    );
    transport = new HttpTransport({ fetchFn: mockFetch });

    let errorMsg = "";
    let doneCalled = false;
    await transport.stream("chat:send", {
      _url: "/api/chat/default",
      _method: "POST",
      userId: "default",
      message: "hi",
    }, {
      onChunk: () => {},
      onDone: () => { doneCalled = true; },
      onError: (e) => { errorMsg = e; },
    });

    expect(errorMsg).toContain("500");
    expect(doneCalled).toBe(false);
  });

  it("should skip malformed SSE data lines without crashing", async () => {
    const sseData = [
      'data: {"type":"text","content":"good"}\n\n',
      'data: {invalid json}\n\n',
      'data: {"type":"done"}\n\n',
    ].join("");

    const mockFetch = vi.fn().mockResolvedValue(
      new Response(sseData, { status: 200 }),
    );
    transport = new HttpTransport({ fetchFn: mockFetch });

    const chunks: string[] = [];
    let doneCalled = false;

    await transport.stream("chat:send", {
      _url: "/api/chat/default",
      _method: "POST",
      userId: "default",
      message: "hi",
    }, {
      onChunk: (text) => chunks.push(text),
      onDone: () => { doneCalled = true; },
      onError: () => {},
    });

    // Only the valid event should be processed
    expect(chunks).toEqual(["good"]);
    expect(doneCalled).toBe(true);
  });

  it("should stop reading on abort signal", async () => {
    const controller = new AbortController();

    const sseData = [
      'data: {"type":"text","content":"before-abort"}\n\n',
    ].join("");

    const mockFetch = vi.fn().mockResolvedValue(
      new Response(sseData, { status: 200 }),
    );
    transport = new HttpTransport({ fetchFn: mockFetch });

    const chunks: string[] = [];
    const streamPromise = transport.stream("chat:send", {
      _url: "/api/chat/default",
      _method: "POST",
      userId: "default",
      message: "hi",
    }, {
      onChunk: (text) => {
        chunks.push(text);
        controller.abort();
      },
      onDone: () => {},
      onError: () => {},
    }, controller.signal);

    await streamPromise;
    expect(chunks).toEqual(["before-abort"]);
  });
});

// ---------------------------------------------------------------------------
// 3. ElectronTransport — IPC delegation
// ---------------------------------------------------------------------------

describe("ElectronTransport: IPC delegation", () => {
  let mockElectronAPI: {
    invoke: ReturnType<typeof vi.fn>;
    onStream: ReturnType<typeof vi.fn>;
    deploymentMode: string;
  };

  beforeEach(() => {
    mockElectronAPI = {
      invoke: vi.fn(),
      onStream: vi.fn(),
      deploymentMode: "desktop",
    };
    // Inject mock into window
    (window as unknown as { electronAPI: unknown }).electronAPI = mockElectronAPI;
  });

  afterEach(() => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it("should call window.electronAPI.invoke for request()", async () => {
    mockElectronAPI.invoke.mockResolvedValue({ ok: true });
    const transport = new ElectronTransport();

    await transport.request("config:read", { userId: "default" });

    expect(mockElectronAPI.invoke).toHaveBeenCalledWith("config:read", { userId: "default" });
  });

  it("should invoke streaming channel, subscribe to events, and dispatch them", async () => {
    const streamId = "s_abc123_xyz";
    mockElectronAPI.invoke.mockResolvedValue({ streamId });

    let unsubCalled = false;
    mockElectronAPI.onStream.mockImplementation((_id: string, callback: (e: Record<string, unknown>) => void) => {
      // Simulate events
      setTimeout(() => callback({ type: "text", content: "hello" }), 0);
      setTimeout(() => callback({ type: "done", trace_id: "t1" }), 10);
      return () => { unsubCalled = true; };
    });

    const transport = new ElectronTransport();
    const chunks: string[] = [];
    let doneData: Record<string, unknown> | undefined;

    await transport.stream("chat:send", { userId: "default", message: "hi" }, {
      onChunk: (text) => chunks.push(text),
      onDone: (data) => { doneData = data; },
      onError: () => {},
    });

    // Wait for setTimeout callbacks
    await new Promise((r) => setTimeout(r, 50));

    expect(mockElectronAPI.invoke).toHaveBeenCalledWith("chat:send", { userId: "default", message: "hi" });
    expect(mockElectronAPI.onStream).toHaveBeenCalledWith(streamId, expect.any(Function));
    expect(chunks).toEqual(["hello"]);
    expect((doneData as Record<string, unknown>)?.trace_id).toBe("t1");
  });

  it("should send chat:abort on abort signal", async () => {
    const streamId = "s_abort_test";
    const controller = new AbortController();

    mockElectronAPI.invoke.mockResolvedValue({ streamId });

    mockElectronAPI.onStream.mockImplementation((_id: string, _cb: (e: Record<string, unknown>) => void) => {
      return () => {}; // unsub function
    });

    const transport = new ElectronTransport();

    // Start stream, then abort
    const streamPromise = transport.stream("chat:send", { userId: "default", message: "hi" }, {
      onChunk: () => {},
      onDone: () => {},
      onError: () => {},
    }, controller.signal);

    // Abort after a tick
    await new Promise((r) => setTimeout(r, 5));
    controller.abort();

    await streamPromise;

    // Should have invoked chat:abort with the streamId
    expect(mockElectronAPI.invoke).toHaveBeenCalledWith("chat:abort", { streamId });
  });

  it("should handle pre-aborted signal by calling abort immediately", async () => {
    const streamId = "s_pre_abort";
    const controller = new AbortController();
    controller.abort(); // Already aborted

    mockElectronAPI.invoke.mockResolvedValue({ streamId });

    // The onStream mock must return an unsubscribe function,
    // because pre-aborted signal calls unsub() immediately.
    mockElectronAPI.onStream.mockImplementation((_id: string, _cb: (e: Record<string, unknown>) => void) => {
      return () => {}; // unsub function
    });

    const transport = new ElectronTransport();

    await transport.stream("chat:send", { userId: "default", message: "hi" }, {
      onChunk: () => {},
      onDone: () => {},
      onError: () => {},
    }, controller.signal);

    // Should have called chat:abort
    expect(mockElectronAPI.invoke).toHaveBeenCalledWith("chat:abort", { streamId });
  });

  it("should throw/reject if window.electronAPI is not available", async () => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    const transport = new ElectronTransport();

    await expect(transport.request("test", {})).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// 4. dispatchSSEEvent — shared event dispatcher
// ---------------------------------------------------------------------------

describe("dispatchSSEEvent: event type dispatching", () => {
  let callbacks: StreamCallbacks;

  beforeEach(() => {
    callbacks = {
      onChunk: vi.fn(),
      onDone: vi.fn(),
      onError: vi.fn(),
      onIntent: vi.fn(),
      onToolCallStart: vi.fn(),
      onToolCallEnd: vi.fn(),
      onSessionTitle: vi.fn(),
      onContextWarning: vi.fn(),
      onValidationWarning: vi.fn(),
    };
  });

  it("should dispatch 'text' event to onChunk", () => {
    dispatchSSEEvent({ type: "text", content: "hello" }, callbacks);
    expect(callbacks.onChunk).toHaveBeenCalledWith("hello");
  });

  it("should dispatch 'intent' event to onIntent", () => {
    const intent = { type: "update_map", node_id: "math" };
    dispatchSSEEvent({ type: "intent", intent, updated_nodes: ["math"] }, callbacks);
    expect(callbacks.onIntent).toHaveBeenCalledWith(intent, ["math"]);
  });

  it("should dispatch 'tool_call_start' event to onToolCallStart", () => {
    dispatchSSEEvent({
      type: "tool_call_start",
      tool_name: "update_map",
      args: { action: "create" },
      call_id: "c1",
    }, callbacks);
    expect(callbacks.onToolCallStart).toHaveBeenCalledWith({
      tool_name: "update_map",
      args: { action: "create" },
      call_id: "c1",
    });
  });

  it("should dispatch 'tool_call_end' event to onToolCallEnd", () => {
    const result = { tool_name: "update_map", result: "ok", display: "done" };
    dispatchSSEEvent({ type: "tool_call_end", call_id: "c1", result }, callbacks);
    expect(callbacks.onToolCallEnd).toHaveBeenCalledWith({
      call_id: "c1",
      result,
    });
  });

  it("should dispatch 'done' event to onDone with optional fields", () => {
    dispatchSSEEvent({
      type: "done",
      updated_nodes: ["math"],
      trace_id: "t1",
      error: false,
    }, callbacks);
    expect(callbacks.onDone).toHaveBeenCalledWith({
      updated_nodes: ["math"],
      trace_id: "t1",
      error: false,
    });
  });

  it("should dispatch 'done' event without optional fields", () => {
    dispatchSSEEvent({ type: "done" }, callbacks);
    expect(callbacks.onDone).toHaveBeenCalledWith({
      updated_nodes: undefined,
      trace_id: undefined,
      error: undefined,
    });
  });

  it("should dispatch 'error' event to onError", () => {
    dispatchSSEEvent({ type: "error", content: "timeout", errorType: "provider_error" }, callbacks);
    expect(callbacks.onError).toHaveBeenCalledWith("timeout", "provider_error");
  });

  it("should dispatch 'session_title' event to onSessionTitle", () => {
    dispatchSSEEvent({ type: "session_title", session_id: "s1", title: "Chat about math" }, callbacks);
    expect(callbacks.onSessionTitle).toHaveBeenCalledWith("s1", "Chat about math");
  });

  it("should dispatch 'context_warning' event to onContextWarning", () => {
    dispatchSSEEvent({
      type: "context_warning",
      message_count: 50,
      suggestion: "Start a new session",
    }, callbacks);
    expect(callbacks.onContextWarning).toHaveBeenCalledWith({
      message_count: 50,
      suggestion: "Start a new session",
    });
  });

  it("should dispatch 'html_validation_warning' event to onValidationWarning", () => {
    dispatchSSEEvent({
      type: "html_validation_warning",
      node_id: "n1",
      errors: ["页面检查：2 个问题未解决"],
    }, callbacks);
    expect(callbacks.onValidationWarning).toHaveBeenCalledWith({
      node_id: "n1",
      errors: ["页面检查：2 个问题未解决"],
    });
  });

  it("should dispatch 'html_validation_warning' with missing errors as empty array", () => {
    dispatchSSEEvent({ type: "html_validation_warning", node_id: "n1" }, callbacks);
    expect(callbacks.onValidationWarning).toHaveBeenCalledWith({ node_id: "n1", errors: [] });
  });

  it("should dispatch 'chat_guidance' event to onChatGuidance", () => {
    const onChatGuidance = vi.fn();
    const cbs: StreamCallbacks = {
      onChunk: vi.fn(),
      onDone: vi.fn(),
      onError: vi.fn(),
      onChatGuidance,
    };
    const words = [
      { text: "这跟生活有啥关系？", message: "这个知识在现实生活中哪里用得到？给我举个例子" },
      { text: "跟我学过的有啥联系？", message: "这个跟我已经知道的什么知识有联系？" },
    ];

    dispatchSSEEvent({ type: "chat_guidance", words }, cbs);

    expect(onChatGuidance).toHaveBeenCalledWith(words);
    expect(onChatGuidance).toHaveBeenCalledTimes(1);
  });

  it("should not crash when onChatGuidance is undefined", () => {
    const minimalCallbacks: StreamCallbacks = {
      onChunk: vi.fn(),
      onDone: vi.fn(),
      onError: vi.fn(),
      // onChatGuidance not provided
    };

    expect(() => {
      dispatchSSEEvent({
        type: "chat_guidance",
        words: [{ text: "test", message: "test message" }],
      }, minimalCallbacks);
    }).not.toThrow();
  });

  it("should silently ignore unknown event types", () => {
    dispatchSSEEvent({ type: "step_progress" as string, step: 3 } as SSEEventData, callbacks);
    // No callbacks should be called for unknown type
    expect(callbacks.onChunk).not.toHaveBeenCalled();
    expect(callbacks.onDone).not.toHaveBeenCalled();
    expect(callbacks.onError).not.toHaveBeenCalled();
  });

  // S11：批次进度事件分发
  it("should dispatch batch_start event to onBatchProgress", () => {
    const onBatchProgress = vi.fn();
    const cb = { ...callbacks, onBatchProgress };
    dispatchSSEEvent({
      type: "batch_start",
      batchId: "batch-abc",
      rootRequest: "生成 3 个数学页面",
      taskCount: 3,
      concurrency: 2,
    }, cb);
    expect(onBatchProgress).toHaveBeenCalledWith({
      type: "batch_start",
      batchId: "batch-abc",
      rootRequest: "生成 3 个数学页面",
      taskCount: 3,
      concurrency: 2,
    });
  });

  it("should dispatch subtask_start event to onBatchProgress", () => {
    const onBatchProgress = vi.fn();
    const cb = { ...callbacks, onBatchProgress };
    dispatchSSEEvent({
      type: "subtask_start",
      taskId: "task-1",
      taskType: "explore",
      parentId: "root",
      label: "探索节点 A",
    }, cb);
    expect(onBatchProgress).toHaveBeenCalledWith({
      type: "subtask_start",
      taskId: "task-1",
      taskType: "explore",
      parentId: "root",
      label: "探索节点 A",
    });
  });

  it("should dispatch subtask_end event to onBatchProgress", () => {
    const onBatchProgress = vi.fn();
    const cb = { ...callbacks, onBatchProgress };
    dispatchSSEEvent({
      type: "subtask_end",
      taskId: "task-1",
      status: "completed",
      reportSummary: "找到目标 line 5-10",
    }, cb);
    expect(onBatchProgress).toHaveBeenCalledWith({
      type: "subtask_end",
      taskId: "task-1",
      status: "completed",
      reportSummary: "找到目标 line 5-10",
    });
  });

  it("should dispatch batch_review and batch_done events to onBatchProgress", () => {
    const onBatchProgress = vi.fn();
    const cb = { ...callbacks, onBatchProgress };
    dispatchSSEEvent({ type: "batch_review", batchId: "batch-abc", phase: "reviewing" }, cb);
    dispatchSSEEvent({
      type: "batch_done",
      batchId: "batch-abc",
      status: "completed",
      summary: "批次完成",
    }, cb);
    expect(onBatchProgress).toHaveBeenCalledTimes(2);
    expect(onBatchProgress).toHaveBeenNthCalledWith(1, {
      type: "batch_review", batchId: "batch-abc", phase: "reviewing",
    });
    expect(onBatchProgress).toHaveBeenNthCalledWith(2, {
      type: "batch_done", batchId: "batch-abc", status: "completed", summary: "批次完成",
    });
  });

  it("should not crash when onBatchProgress is undefined for batch events", () => {
    // callbacks 不含 onBatchProgress
    expect(() => dispatchSSEEvent({ type: "batch_start", batchId: "b", rootRequest: "", taskCount: 0, concurrency: 0 }, callbacks)).not.toThrow();
    expect(() => dispatchSSEEvent({ type: "subtask_start", taskId: "t", taskType: "explore", parentId: null, label: "" }, callbacks)).not.toThrow();
    expect(() => dispatchSSEEvent({ type: "batch_done", batchId: "b", status: "completed", summary: "" }, callbacks)).not.toThrow();
  });

  it("should not crash when optional callbacks are undefined", () => {
    const minimalCallbacks: StreamCallbacks = {
      onChunk: vi.fn(),
      onDone: vi.fn(),
      onError: vi.fn(),
      // onIntent, onToolCallStart, etc. are undefined
    };

    // These should not throw
    expect(() => dispatchSSEEvent({ type: "intent", intent: {} }, minimalCallbacks)).not.toThrow();
    expect(() => dispatchSSEEvent({ type: "tool_call_start", tool_name: "x", args: {}, call_id: "c" }, minimalCallbacks)).not.toThrow();
    expect(() => dispatchSSEEvent({ type: "session_title", session_id: "s", title: "t" }, minimalCallbacks)).not.toThrow();
    expect(() => dispatchSSEEvent({ type: "context_warning", message_count: 1, suggestion: "s" }, minimalCallbacks)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// 5. config.ts — isDesktopMode / getUserId in browser environment
// ---------------------------------------------------------------------------

describe("config: deployment mode and userId in browser environment", () => {
  // Use dynamic import for config.js since the module caches `window` at import time.
  // We reset modules between tests to get fresh imports.

  afterEach(() => {
    // Clean up window.electronAPI
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    vi.resetModules();
  });

  it("isDesktopMode should return false when window.electronAPI is absent", async () => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    const { isDesktopMode } = await import("./config.js");
    expect(isDesktopMode()).toBe(false);
  });

  it("isDesktopMode should return false when window.electronAPI has no deploymentMode", async () => {
    (window as unknown as { electronAPI: unknown }).electronAPI = {};
    const { isDesktopMode } = await import("./config.js");
    expect(isDesktopMode()).toBe(false);
  });

  it("isDesktopMode should return true when window.electronAPI.deploymentMode is 'desktop'", async () => {
    (window as unknown as { electronAPI: unknown }).electronAPI = { deploymentMode: "desktop" };
    const { isDesktopMode } = await import("./config.js");
    expect(isDesktopMode()).toBe(true);
  });

  it("getUserId should return 'default' in desktop mode", async () => {
    (window as unknown as { electronAPI: unknown }).electronAPI = { deploymentMode: "desktop" };
    const { getUserId } = await import("./config.js");
    expect(getUserId()).toBe("default");
  });

  it("getUserId should derive from URL param ?user=xxx in server mode", async () => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    // jsdom's window.location.search is settable via URL
    const url = new URL("http://localhost:5173/?user=alice");
    Object.defineProperty(window, "location", {
      value: url,
      writable: true,
      configurable: true,
    });

    const { getUserId } = await import("./config.js");
    expect(getUserId()).toBe("alice");

    // Restore
    Object.defineProperty(window, "location", {
      value: new URL("http://localhost:5173/"),
      writable: true,
      configurable: true,
    });
  });

  it("getUserId should return 'default' in server mode when no user param", async () => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    // Ensure no ?user param
    Object.defineProperty(window, "location", {
      value: new URL("http://localhost:5173/"),
      writable: true,
      configurable: true,
    });

    const { getUserId } = await import("./config.js");
    expect(getUserId()).toBe("default");
  });
});

// ---------------------------------------------------------------------------
// 6. API functions pass correct channel names and internal keys
// ---------------------------------------------------------------------------

describe("API functions: channel names and internal key passing", () => {
  let mockTransport: Transport;

  beforeEach(() => {
    mockTransport = {
      request: vi.fn().mockResolvedValue({ ok: true }),
      stream: vi.fn().mockResolvedValue(undefined),
    };
  });

  it("apiHealth should use 'health' channel with _url /api/health", async () => {
    const { apiHealth } = await import("./api/index.js");
    await apiHealth(mockTransport);
    expect(mockTransport.request).toHaveBeenCalledWith("health", { _url: "/api/health" });
  });

  it("apiGetMap should use 'map:readFull' channel with userId", async () => {
    const { apiGetMap } = await import("./api/index.js");
    await apiGetMap("user1", mockTransport);
    expect(mockTransport.request).toHaveBeenCalledWith("map:readFull", {
      _url: "/api/map/user1",
      userId: "user1",
    });
  });

  it("apiSendMessage should use 'chat:send' channel for streaming", async () => {
    const { apiSendMessage } = await import("./api/index.js");
    const callbacks = { onChunk: vi.fn(), onDone: vi.fn(), onError: vi.fn() };
    await apiSendMessage("default", "hello", callbacks, "math", "s1", mockTransport);

    const callArgs = (mockTransport.stream as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(callArgs[0]).toBe("chat:send");
    expect(callArgs[2]).toBe(callbacks);
    // Check that _url and _method are set
    expect(callArgs[1]._url).toBe("/api/chat/default");
    expect(callArgs[1]._method).toBe("POST");
    expect(callArgs[1].userId).toBe("default");
    expect(callArgs[1].message).toBe("hello");
    expect(callArgs[1].selected_node_id).toBe("math");
    expect(callArgs[1].session_id).toBe("s1");
  });

  it("apiSendMessage should omit selected_node_id and session_id when not provided", async () => {
    const { apiSendMessage } = await import("./api/index.js");
    const callbacks = { onChunk: vi.fn(), onDone: vi.fn(), onError: vi.fn() };
    await apiSendMessage("default", "hello", callbacks, undefined, undefined, mockTransport);

    const params = (mockTransport.stream as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect(params).not.toHaveProperty("selected_node_id");
    expect(params).not.toHaveProperty("session_id");
  });

  it("apiUpdateContentGen should nest contentGen inside content_gen key", async () => {
    const { apiUpdateContentGen } = await import("./api/index.js");
    await apiUpdateContentGen("default", { intro_generation_mode: "single-file" }, mockTransport);

    const callArgs = (mockTransport.request as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(callArgs[0]).toBe("config:updateContentGen");
    // IPC handler reads params.content_gen — the API must nest it there
    expect(callArgs[1].content_gen).toEqual({ intro_generation_mode: "single-file" });
    // intro_generation_mode must NOT be at top level (would be missed by IPC handler)
    expect(callArgs[1].intro_generation_mode).toBeUndefined();
  });

  it("apiAuthStatus should use 'auth:status' channel without userId", async () => {
    const { apiAuthStatus } = await import("./api/index.js");
    (mockTransport.request as ReturnType<typeof vi.fn>).mockResolvedValue({
      authenticated: false,
      authConfigured: true,
    });
    await apiAuthStatus(mockTransport);
    expect(mockTransport.request).toHaveBeenCalledWith("auth:status", { _url: "/api/auth/status" });
  });
});

// ---------------------------------------------------------------------------
// 7. extractUserId logic (from _url path patterns)
// ---------------------------------------------------------------------------

describe("extractUserId: URL path pattern matching", () => {
  // We can't directly import extractUserId from ipc-handlers (it's in electron package),
  // so we replicate its logic here to verify the constraint.

  function extractUserId(params: Record<string, unknown>): string {
    if (typeof params.userId === "string") return params.userId;
    const url = params._url as string | undefined;
    if (typeof url === "string") {
      const match = url.match(/^\/api\/(?:map|chat|config|history|share)\/([^/]+)/);
      if (match) return match[1];
    }
    return "default";
  }

  it("should prefer explicit userId over URL extraction", () => {
    expect(extractUserId({ userId: "explicit", _url: "/api/map/from-url" })).toBe("explicit");
  });

  it("should extract userId from /api/map/{userId}", () => {
    expect(extractUserId({ _url: "/api/map/alice" })).toBe("alice");
  });

  it("should extract userId from /api/chat/{userId}/sessions", () => {
    expect(extractUserId({ _url: "/api/chat/bob/sessions" })).toBe("bob");
  });

  it("should extract userId from /api/config/{userId}", () => {
    expect(extractUserId({ _url: "/api/config/charlie" })).toBe("charlie");
  });

  it("should extract userId from /api/history/{userId}/commits", () => {
    expect(extractUserId({ _url: "/api/history/diana/commits" })).toBe("diana");
  });

  it("should extract userId from /api/share/{userId}/export", () => {
    expect(extractUserId({ _url: "/api/share/eve/export/node1" })).toBe("eve");
  });

  it("should return 'default' when no userId and no _url", () => {
    expect(extractUserId({})).toBe("default");
  });

  it("should return 'default' for unmatched _url patterns", () => {
    expect(extractUserId({ _url: "/api/auth/status" })).toBe("default");
    expect(extractUserId({ _url: "/api/health" })).toBe("default");
    expect(extractUserId({ _url: "/api/pages/default/math/page.html" })).toBe("default");
  });

  it("should return 'default' for non-string userId", () => {
    // In the actual implementation, if userId is not a string, it falls through
    // to URL extraction. So userId:123 with _url containing a valid path
    // would extract from the URL. This is the expected behavior.
    expect(extractUserId({ userId: 123, _url: "/api/map/alice" })).toBe("alice");
    // But if no URL pattern, returns default
    expect(extractUserId({ userId: 123 })).toBe("default");
  });
});

// ---------------------------------------------------------------------------
// 8. Transport interface contract: both implementations satisfy the interface
// ---------------------------------------------------------------------------

describe("Transport interface contract", () => {
  it("HttpTransport should implement Transport interface", () => {
    const t: Transport = new HttpTransport();
    expect(typeof t.request).toBe("function");
    expect(typeof t.stream).toBe("function");
  });

  it("ElectronTransport should implement Transport interface", () => {
    // Provide a mock electronAPI so construction doesn't fail
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      invoke: vi.fn(),
      onStream: vi.fn(),
      deploymentMode: "desktop",
    };
    const t: Transport = new ElectronTransport();
    expect(typeof t.request).toBe("function");
    expect(typeof t.stream).toBe("function");

    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });
});

// ---------------------------------------------------------------------------
// 9. Dual-mode safety: API functions must work with both transports
// ---------------------------------------------------------------------------

describe("Dual-mode safety: API functions with both transports", () => {
  it("apiGetMap should produce same channel+params for both transport types", async () => {
    const { apiGetMap } = await import("./api/index.js");

    const httpMock: Transport = {
      request: vi.fn().mockResolvedValue({ id: "root", nodes: {} }),
      stream: vi.fn(),
    };
    const ipcMock: Transport = {
      request: vi.fn().mockResolvedValue({ id: "root", nodes: {} }),
      stream: vi.fn(),
    };

    await apiGetMap("default", httpMock);
    await apiGetMap("default", ipcMock);

    // Both transports receive the same channel and params
    const httpCall = (httpMock.request as ReturnType<typeof vi.fn>).mock.calls[0];
    const ipcCall = (ipcMock.request as ReturnType<typeof vi.fn>).mock.calls[0];

    expect(httpCall[0]).toBe(ipcCall[0]); // same channel
    expect(httpCall[1]).toEqual(ipcCall[1]); // same params
  });

  it("apiSendMessage should produce same channel+params for both transport types", async () => {
    const { apiSendMessage } = await import("./api/index.js");

    const httpMock: Transport = {
      request: vi.fn(),
      stream: vi.fn().mockResolvedValue(undefined),
    };
    const ipcMock: Transport = {
      request: vi.fn(),
      stream: vi.fn().mockResolvedValue(undefined),
    };

    const callbacks = { onChunk: vi.fn(), onDone: vi.fn(), onError: vi.fn() };

    await apiSendMessage("default", "hello", callbacks, "math", "s1", httpMock);
    await apiSendMessage("default", "hello", callbacks, "math", "s1", ipcMock);

    const httpCall = (httpMock.stream as ReturnType<typeof vi.fn>).mock.calls[0];
    const ipcCall = (ipcMock.stream as ReturnType<typeof vi.fn>).mock.calls[0];

    expect(httpCall[0]).toBe(ipcCall[0]); // same channel
    expect(httpCall[1]).toEqual(ipcCall[1]); // same params
    expect(httpCall[2]).toBe(ipcCall[2]); // same callbacks
  });
});

// ---------------------------------------------------------------------------
// 10. IPC channel name consistency
// ---------------------------------------------------------------------------

describe("IPC channel name consistency", () => {
  it("frontend api.ts channel names should match ipc-channels.ts constants", async () => {
    // Read ipc-channels.ts source directly from filesystem to verify consistency
    // without importing from the electron package (which vitest can't resolve).
    const fs = await import("node:fs");
    const path = await import("node:path");
    const ipcChannelsSource = fs.readFileSync(
      path.resolve(import.meta.dirname ?? ".", "../../../electron/src/ipc-channels.ts"),
      "utf-8",
    );

    // Extract channel constant values from source
    const channelRegex = /\w+:\s*"([^"]+)"/g;
    const ipcChannels: string[] = [];
    let match: RegExpExecArray | null;
    while ((match = channelRegex.exec(ipcChannelsSource)) !== null) {
      ipcChannels.push(match[1]);
    }

    // These channels are used by api.ts via transport.request/stream
    const frontendChannels = [
      "map:readFull",
      "map:batchDelete",
      "chat:listSessions",
      "chat:getSession",
      "chat:createSession",
      "chat:activateSession",
      "chat:deleteSession",
      "chat:archiveSession",
      "chat:updateTitle",
      "chat:setSessionModel",
      "chat:getHistory",
      "chat:send",
      "chat:abort",
      "chat:guidance",
      "config:read",
      "config:write",
      "config:updateAutoCompaction",
      "config:addLLM",
      "config:updateLLM",
      "config:deleteLLM",
      "config:setActiveLLM",
      "config:testLLM",
      "config:listModels",
      "config:llmCatalog",
      "config:updateContentGen",
      "config:reseed",
      "share:exportSubtree",
      "share:exportFull",
      "share:previewImport",
      "share:importSubtree",
      "history:listCommits",
      "history:revert",
      "history:previewCommit",
      "page:read",
      "content:search",
      "auth:status",
      "auth:login",
      "auth:logout",
      "git:status",
      "view-state:get",
      "view-state:put",
    ];

    // "health" doesn't have an IPC channel (it's HTTP-only), skip it
    const channelsWithIpc = frontendChannels;

    for (const ch of channelsWithIpc) {
      expect(ipcChannels).toContain(ch);
    }

    // Also verify that all IPC channels are used by frontend (bidirectional check)
    // Channels not in frontend:
    //   desktop:selectDataDir, desktop:getDataDir — desktop-only, called directly from preload
    //   map:addNode, map:updateNodeStatus — used by drag-and-drop in desktop mode
    //   config:readRaw — used internally by desktop IPC handlers
    const desktopOnlyChannels = [
      "desktop:selectDataDir",
      "desktop:getDataDir",
      "desktop:pickDirectory",
      "map:addNode",
      "map:updateNodeStatus",
      "config:readRaw",
      "node:getGuidance",
    ];
    const ipcOnlyChannels = ipcChannels.filter(
      (ch) => !frontendChannels.includes(ch) && !desktopOnlyChannels.includes(ch),
    );
    expect(ipcOnlyChannels).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 11. HttpTransport — baseUrl URL construction
// ---------------------------------------------------------------------------

describe("HttpTransport: baseUrl URL construction", () => {
  it("should prepend baseUrl to params._url", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    const transport = new HttpTransport({ baseUrl: "http://localhost:3001", fetchFn: mockFetch });

    await transport.request("map:readFull", {
      _url: "/api/map/default",
      userId: "default",
    });

    const [url] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:3001/api/map/default");
  });

  it("should use relative URL when no baseUrl is set", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    const transport = new HttpTransport({ fetchFn: mockFetch });

    await transport.request("map:readFull", {
      _url: "/api/map/default",
      userId: "default",
    });

    const [url] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/map/default");
  });

  it("should handle baseUrl without trailing slash + _url with leading slash", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    // baseUrl has no trailing slash, _url starts with /
    const transport = new HttpTransport({ baseUrl: "http://192.168.1.100:3001", fetchFn: mockFetch });

    await transport.request("config:read", {
      _url: "/api/config/default",
      userId: "default",
    });

    const [url] = mockFetch.mock.calls[0] as [string, RequestInit];
    // "http://192.168.1.100:3001" + "/api/config/default" → "http://192.168.1.100:3001/api/config/default"
    expect(url).toBe("http://192.168.1.100:3001/api/config/default");
  });

  it("should prepend baseUrl for SSE stream requests too", async () => {
    const sseData = 'data: {"type":"done"}\n\n';
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(sseData, { status: 200 }),
    );
    const transport = new HttpTransport({ baseUrl: "http://localhost:3001", fetchFn: mockFetch });

    await transport.stream("chat:send", {
      _url: "/api/chat/default",
      _method: "POST",
      userId: "default",
      message: "hi",
    }, {
      onChunk: () => {},
      onDone: () => {},
      onError: () => {},
    });

    const [url] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:3001/api/chat/default");
  });
});
