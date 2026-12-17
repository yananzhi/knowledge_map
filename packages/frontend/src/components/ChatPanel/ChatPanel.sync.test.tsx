/**
 * ChatPanel multi-page consistency tests (D6/D7/D8):
 * - F3: interrupted/error status messages render badges (server status wins)
 * - F5: revision poller change → re-pull active session → replaced with server truth
 * - F6: load with trailing user message + turn idle → align once, no 60s polling
 * - F6b: trailing user message + turn running → legacy polling recovery
 * - F7: SSE done → poller resumes → revision mismatch → immediate re-pull
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { DeviceContext, type DeviceType } from "../../contexts/DeviceContext.js";
import { ChatPanel, _clearRemountCache } from "./ChatPanel.js";
import type { StreamCallbacks } from "../../services/transport.js";

let capturedCallbacks: StreamCallbacks | null = null;

// Controllable backend state
let sessionStore: Record<string, unknown> = {};
let chatRevision = 0;
let turnStatus: "idle" | "queued" | "running" = "idle";

function makeSession(messages: { role: string; content: string; ts: string; id?: string; status?: string }[]) {
  return {
    id: "session-a",
    title: "Session A",
    created_at: "2026-01-01T00:00:00Z",
    messages,
  };
}

vi.mock("../../services/api/index.js", () => ({
  apiAbortChat: vi.fn(() => Promise.resolve({ aborted: true })),
  // M7-T15：会话缓存视图（默认无数据；需要数字的用例自行 mockResolvedValue）
  apiGetSessionCacheStats: vi.fn(() => Promise.resolve(null)),
  apiSendMessage: vi.fn((_userId: string, _message: string, callbacks: StreamCallbacks) => {
    capturedCallbacks = callbacks;
    return new Promise<void>(() => {});
  }),
  apiListSessions: vi.fn(() =>
    Promise.resolve({
      sessions: [
        { id: "session-a", title: "Session A", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", message_count: 1, archived: false },
      ],
    }),
  ),
  apiGetSession: vi.fn((_userId: string, sessionId: string) => {
    return Promise.resolve({ session: sessionId === "session-a" ? sessionStore : null });
  }),
  apiGetChatRevision: vi.fn(async (_userId: string, _sessionId: string): Promise<number> => chatRevision),
  apiGetTurnStatus: vi.fn(async (_userId: string, _sessionId: string) => ({ status: turnStatus })),
  apiCreateSession: vi.fn(() =>
    Promise.resolve({ session: { id: "session-new", messages: [], created_at: "2026-01-03T00:00:00Z" } }),
  ),
  apiActivateSession: vi.fn(() => Promise.resolve({ success: true })),
  apiDeleteSession: vi.fn(() => Promise.resolve({ success: true })),
  apiUpdateSessionTitle: vi.fn(() => Promise.resolve({ success: true })),
  apiGetGuidance: vi.fn(() => Promise.resolve({ words: [], is_fallback: false })),
  apiGetConfig: vi.fn(() =>
    Promise.resolve({
      _version: 4,
      privacyPolicyAccepted: false,
      active_llm: "test-llm",
      llms: { "test-llm": { protocol: "openai" as const, provider: "test", model: "test-model", base_url: "http://test" } },
    }),
  ),
}));

vi.mock("../../services/config.js", () => ({
  getUserId: () => "test-user",
  isDesktopMode: () => false,
}));

vi.mock("../SessionList/SessionList.js", () => ({
  SessionList: () => React.createElement("div", { "data-testid": "session-list" }, "SessionList"),
}));

vi.mock("../ToolResultCard/ToolResultCard.js", () => ({
  ToolResultCard: () => React.createElement("div", { "data-testid": "tool-result-card" }),
}));

vi.mock("./MessageContent.js", () => ({
  MessageContent: (props: { content: string; streaming: boolean }) =>
    React.createElement("div", { "data-testid": "msg", "data-streaming": String(props.streaming) }, props.content),
}));

function renderChatPanel(extraProps: Record<string, unknown> = {}) {
  return render(
    React.createElement(
      DeviceContext.Provider,
      { value: "desktop" as DeviceType },
      React.createElement(ChatPanel, extraProps),
    ),
  );
}

const LS_KEY = "study_ai_last_session_localhost";

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.clear();
  capturedCallbacks = null;
  _clearRemountCache();
  vi.clearAllMocks();
  chatRevision = 0;
  turnStatus = "idle";
});

afterEach(() => {
  vi.useRealTimers();
  capturedCallbacks = null;
  _clearRemountCache();
});

describe("ChatPanel multi-page consistency", () => {
  // =========================================================================
  // F3: status rendering — interrupted / error badges from server status
  // =========================================================================

  it("renders interrupted badge for a message with status interrupted", async () => {
    sessionStore = makeSession([
      { role: "user", content: "hello A", ts: "2026-01-01T00:00:00Z", id: "m1", status: "complete" },
      { role: "assistant", content: "partial reply", ts: "2026-01-01T00:01:00Z", id: "m2", status: "interrupted" },
    ]);
    localStorage.setItem(LS_KEY, "session-a");
    renderChatPanel();

    await waitFor(() => {
      expect(screen.getByText("partial reply")).toBeInTheDocument();
    });
    expect(screen.getByText("已中断")).toBeInTheDocument();
  });

  it("renders error badge for a message with status error", async () => {
    sessionStore = makeSession([
      { role: "user", content: "hello A", ts: "2026-01-01T00:00:00Z", id: "m1", status: "complete" },
      { role: "assistant", content: "boom", ts: "2026-01-01T00:01:00Z", id: "m2", status: "error" },
    ]);
    localStorage.setItem(LS_KEY, "session-a");
    renderChatPanel();

    await waitFor(() => {
      expect(screen.getByText("boom")).toBeInTheDocument();
    });
    expect(screen.getByText("错误")).toBeInTheDocument();
  });

  // =========================================================================
  // F5: revision change → re-pull active session → server truth replaces UI
  // =========================================================================

  it("re-pulls the active session when chat revision changes (other page wrote)", async () => {
    // This test exercises the 3s revision poll interval. Fake timers are
    // used (set in beforeEach), but we must carefully advance them and
    // flush the async chain: setInterval → poll → fetchRevision →
    // onStale → alignWithServer → fetchSession → setState. Each link in
    // the chain is a separate microtask/macrotask, so a single
    // advanceTimersByTimeAsync may not flush everything. We advance in
    // small steps and flush microtasks between each step.
    sessionStore = makeSession([
      { role: "user", content: "hello A", ts: "2026-01-01T00:00:00Z", id: "m1", status: "complete" },
      { role: "assistant", content: "hi from AI", ts: "2026-01-01T00:01:00Z", id: "m2", status: "complete" },
    ]);
    chatRevision = 1;
    localStorage.setItem(LS_KEY, "session-a");
    renderChatPanel();

    // Flush initial load (immediate poll + apiGetSession)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await waitFor(() => {
      expect(screen.getByText("hi from AI")).toBeInTheDocument();
    });

    // Another page aborts the turn → backend persists interrupted + bumps revision
    sessionStore = makeSession([
      { role: "user", content: "hello A", ts: "2026-01-01T00:00:00Z", id: "m1", status: "complete" },
      { role: "assistant", content: "hi from AI", ts: "2026-01-01T00:01:00Z", id: "m2", status: "complete" },
      { role: "user", content: "继续", ts: "2026-01-01T00:02:00Z", id: "m3", status: "complete" },
      { role: "assistant", content: "被打断的内容", ts: "2026-01-01T00:03:00Z", id: "m4", status: "interrupted" },
    ]);
    chatRevision = 2;

    // Advance past the 3s poll interval in small steps, flushing
    // microtasks after each step to allow the async chain to progress.
    await act(async () => {
      for (let i = 0; i < 40; i++) {
        await vi.advanceTimersByTimeAsync(100);
        await Promise.resolve();
      }
    });

    expect(screen.getByText("被打断的内容")).toBeInTheDocument();
    expect(screen.getByText("已中断")).toBeInTheDocument();
  }, 20000);

  it("does not re-pull when revision is unchanged", async () => {
    const { apiGetSession } = await import("../../services/api/index.js");
    sessionStore = makeSession([
      { role: "user", content: "hello A", ts: "2026-01-01T00:00:00Z", id: "m1", status: "complete" },
    ]);
    chatRevision = 1;
    localStorage.setItem(LS_KEY, "session-a");
    renderChatPanel();

    await waitFor(() => {
      expect(screen.getByText("hello A")).toBeInTheDocument();
    });
    const callsAfterLoad = vi.mocked(apiGetSession).mock.calls.length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(9000);
    });
    expect(vi.mocked(apiGetSession).mock.calls.length).toBe(callsAfterLoad);
  });

  // =========================================================================
  // F6: load with trailing user message + turn idle → align once, no polling
  // =========================================================================

  it("turn idle: no waiting status, no poll loop, session aligned once", async () => {
    const { apiGetSession } = await import("../../services/api/index.js");
    sessionStore = makeSession([
      { role: "user", content: "hello A", ts: "2026-01-01T00:00:00Z", id: "m1", status: "complete" },
      { role: "user", content: "pending", ts: "2026-01-01T00:01:00Z", id: "m2", status: "complete" },
    ]);
    turnStatus = "idle";
    localStorage.setItem(LS_KEY, "session-a");
    renderChatPanel();

    await waitFor(() => {
      expect(screen.getByText("pending")).toBeInTheDocument();
    });

    // Align re-pull ran (2 calls: initial load + one align)
    await waitFor(() => {
      expect(vi.mocked(apiGetSession).mock.calls.length).toBe(2);
    });

    // No waiting status — the page is idle, not pretending to stream
    expect(screen.queryByText(/等待AI回复/)).not.toBeInTheDocument();

    // No poll loop (no further apiGetSession calls in 6s)
    const calls = vi.mocked(apiGetSession).mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(vi.mocked(apiGetSession).mock.calls.length).toBe(calls);
  });

  // =========================================================================
  // F6b: trailing user message + turn running → legacy polling recovery
  // =========================================================================

  it("turn running: shows waiting status and polls until assistant reply", async () => {
    const { apiGetSession } = await import("../../services/api/index.js");
    sessionStore = makeSession([
      { role: "user", content: "hello A", ts: "2026-01-01T00:00:00Z", id: "m1", status: "complete" },
      { role: "user", content: "pending", ts: "2026-01-01T00:01:00Z", id: "m2", status: "complete" },
    ]);
    turnStatus = "running";
    localStorage.setItem(LS_KEY, "session-a");
    renderChatPanel();

    await waitFor(() => {
      expect(screen.getByText(/等待AI回复/)).toBeInTheDocument();
    });

    // Backend completes: poll finds the assistant reply
    sessionStore = makeSession([
      { role: "user", content: "hello A", ts: "2026-01-01T00:00:00Z", id: "m1", status: "complete" },
      { role: "user", content: "pending", ts: "2026-01-01T00:01:00Z", id: "m2", status: "complete" },
      { role: "assistant", content: "终于好了", ts: "2026-01-01T00:02:00Z", id: "m3", status: "complete" },
    ]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    await waitFor(() => {
      expect(screen.getByText("终于好了")).toBeInTheDocument();
    });
    expect(screen.queryByText(/等待AI回复/)).not.toBeInTheDocument();
  });

  // =========================================================================
  // F7: SSE done → poller resumes → revision mismatch → immediate re-pull
  // =========================================================================

  it("after done, the poller re-pulls server truth (id/status replace local)", async () => {
    const { apiGetSession } = await import("../../services/api/index.js");
    sessionStore = makeSession([
      { role: "user", content: "hello A", ts: "2026-01-01T00:00:00Z", id: "m1", status: "complete" },
      { role: "assistant", content: "hi from AI", ts: "2026-01-01T00:01:00Z", id: "m2", status: "complete" },
    ]);
    chatRevision = 1;
    localStorage.setItem(LS_KEY, "session-a");
    renderChatPanel();

    await waitFor(() => {
      expect(screen.getByText("hi from AI")).toBeInTheDocument();
    });

    // Send a message → local optimistic streaming
    const textarea = screen.getByPlaceholderText(/输入消息/);
    const { userEvent } = await import("@testing-library/user-event");
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.type(textarea, "新问题");
    await user.keyboard("{Enter}");

    await waitFor(() => {
      expect(capturedCallbacks).not.toBeNull();
    });

    // Backend persists the turn + bumps revision while this window streams
    sessionStore = makeSession([
      { role: "user", content: "hello A", ts: "2026-01-01T00:00:00Z", id: "m1", status: "complete" },
      { role: "assistant", content: "hi from AI", ts: "2026-01-01T00:01:00Z", id: "m2", status: "complete" },
      { role: "user", content: "新问题", ts: "2026-01-01T00:02:00Z", id: "m3", status: "complete" },
      { role: "assistant", content: "完整回答（服务端）", ts: "2026-01-01T00:03:00Z", id: "m4", status: "complete" },
    ]);
    chatRevision = 2;

    // Stream completes locally
    await act(async () => {
      capturedCallbacks!.onChunk("部分回答");
      capturedCallbacks!.onDone({ updated_nodes: [] });
    });

    // Poller resumes (streaming=false) → immediate poll → revision 2 ≠ 1 →
    // onStale → re-pull → server truth replaces the local message
    await waitFor(() => {
      expect(screen.getByText("完整回答（服务端）")).toBeInTheDocument();
    });
    expect(screen.queryByText("部分回答")).not.toBeInTheDocument();
    expect(screen.queryByText(/等待AI回复/)).not.toBeInTheDocument();
    expect(vi.mocked(apiGetSession).mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});
