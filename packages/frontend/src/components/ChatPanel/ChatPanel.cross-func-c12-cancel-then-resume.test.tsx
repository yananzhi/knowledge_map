/**
 * Cross-functional test C12 — after cancelling a streaming message, sending
 * a new message (same session OR a different session) does not get polluted
 * by the interrupted stream's late chunks, and the session state remains
 * usable (history preserved, no crash, input usable, fresh controller).
 *
 * Guarded invariant: INV-4a (concurrency does not crash; session state
 * remains consistent after interruption).
 * Priority: P1 | Layer: FE+I
 *
 * Risk being guarded:
 *   When the user cancels an in-flight stream (stop button), the SSE
 *   connection may still deliver a few late chunks before the backend
 *   observes the abort. Those late chunks must NOT append to the assistant
 *   message of a subsequent send. ChatPanel guards against this via:
 *     1. handleStop() calls controller.abort() — every onChunk callback
 *        captured by that controller early-returns on `signal.aborted`.
 *     2. handleStop() then calls completeCurrentMessage("stop") which
 *        nulls abortRef.current and streamingSessionIdRef.current.
 *     3. The next handleSendWithMessage() creates a brand-new
 *        AbortController and resets streamingSessionIdRef.
 *
 * Coverage dimensions exercised here:
 *   1. Same-session cancel-then-resume: late chunks from the cancelled
 *      stream do not appear in the new assistant message.
 *   2. Cross-session cancel-then-resume: after cancel + session switch,
 *      late chunks from the old stream do not leak into the new session.
 *   3. History preservation: cancel does not wipe already-completed
 *      messages from the session.
 *   4. No crash + input usable + fresh non-aborted controller for the
 *      new request (INV-4a).
 *
 * Mocking strategy mirrors ChatPanel.test.tsx and C5: apiSendMessage is
 * mocked to capture the streaming callbacks AND the AbortSignal (8th
 * positional arg — 2e8e473 起第 6 位插入 activePage；mock 兼容两种位置),
 * returning a never-resolving promise so the in-flight stream stays "open"
 * until the test simulates late chunks / cancel.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, waitFor, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";
import userEvent from "@testing-library/user-event";
import React from "react";
import { DeviceContext, type DeviceType } from "../../contexts/DeviceContext.js";
import { ChatPanel, _clearRemountCache } from "./ChatPanel.js";
import type { StreamCallbacks } from "../../services/transport.js";
import type { ToolResultItem } from "../../services/api/index.js";

// ---------------------------------------------------------------------------
// Captured callbacks + signal — set by the mock apiSendMessage.
// We keep a LIST so that late chunks from an OLD send can be distinguished
// from chunks of a NEW send (each send pushes a new entry).
// ---------------------------------------------------------------------------

interface CapturedSend {
  callbacks: StreamCallbacks;
  signal: AbortSignal;
  message: string;
}

let capturedSends: CapturedSend[] = [];
let mostRecentSend: CapturedSend | null = null;

// ---------------------------------------------------------------------------
// Captured SessionList props — for simulating session switches
// ---------------------------------------------------------------------------

let capturedSessionListProps: {
  onSessionSelect?: (id: string) => void;
  onNewSession?: () => void;
  [key: string]: unknown;
} | null = null;

// ---------------------------------------------------------------------------
// Mock api module — capture streaming callbacks + AbortSignal per send
// ---------------------------------------------------------------------------

vi.mock("../../services/api/index.js", () => ({
  apiAbortChat: vi.fn(() => Promise.resolve({ aborted: true })),
  // M7-T15：会话缓存视图（默认无数据；需要数字的用例自行 mockResolvedValue）
  apiGetSessionCacheStats: vi.fn(() => Promise.resolve(null)),
  apiSendMessage: vi.fn(
    (
      _userId: string,
      message: string,
      callbacks: StreamCallbacks,
      _selectedNodeId?: string | null,
      _sessionId?: string | null,
      _activePageOrTransport?: unknown,
      _transportOrSignal?: unknown,
      signal?: AbortSignal,
    ) => {
      // signal 在第 8 位（2e8e473 起第 6 位插入 activePage）；兼容旧 7 位签名。
      const captured =
        signal instanceof AbortSignal
          ? signal
          : _transportOrSignal instanceof AbortSignal
            ? _transportOrSignal
            : new AbortController().signal;
      const entry: CapturedSend = {
        callbacks,
        signal: captured,
        message,
      };
      capturedSends.push(entry);
      mostRecentSend = entry;
      // Never resolves — mirrors an in-flight stream that has not yet
      // received onDone/onError. The test simulates chunks and cancel.
      return new Promise<void>(() => {});
    },
  ),
  apiListSessions: vi.fn(() =>
    Promise.resolve({
      sessions: [
        { id: "session-a", title: "Session A", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", message_count: 2, archived: false },
        { id: "session-b", title: "Session B", created_at: "2026-01-02T00:00:00Z", updated_at: "2026-01-02T00:00:00Z", message_count: 0, archived: false },
      ],
    }),
  ),
  apiGetSession: vi.fn((_userId: string, sessionId: string) => {
    const sessions: Record<string, { id: string; title: string; created_at: string; messages: { role: "user" | "assistant"; content: string; ts: string }[] }> = {
      "session-a": {
        id: "session-a",
        title: "Session A",
        created_at: "2026-01-01T00:00:00Z",
        messages: [
          { role: "user" as const, content: "history-user", ts: "2026-01-01T00:00:00Z" },
          { role: "assistant" as const, content: "history-ai", ts: "2026-01-01T00:00:01Z" },
        ],
      },
      "session-b": {
        id: "session-b",
        title: "Session B",
        created_at: "2026-01-02T00:00:00Z",
        messages: [],
      },
    };
    const session = sessions[sessionId] ?? null;
    return Promise.resolve({ session });
  }),
  apiCreateSession: vi.fn(() =>
    Promise.resolve({ session: { id: "session-new", messages: [], created_at: "2026-01-03T00:00:00Z" } }),
  ),
  apiActivateSession: vi.fn(() => Promise.resolve({ success: true })),
  apiDeleteSession: vi.fn(() => Promise.resolve({ success: true })),
  apiUpdateSessionTitle: vi.fn(() => Promise.resolve({ success: true })),
  apiGetChatRevision: vi.fn(() => Promise.resolve(0)),
  apiGetTurnStatus: vi.fn(() => Promise.resolve({ status: "running" })),
  apiGetGuidance: vi.fn(() =>
    Promise.resolve({
      words: [
        { text: "学点啥？", message: "推荐一个学习话题" },
        { text: "有啥用？", message: "这个知识有什么用？" },
      ],
      is_fallback: false,
    }),
  ),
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

// Capture SessionList props so tests can trigger session switches
vi.mock("../SessionList/SessionList.js", () => ({
  SessionList: (props: Record<string, unknown>) => {
    capturedSessionListProps = props;
    return React.createElement("div", { "data-testid": "session-list" }, "SessionList");
  },
}));

vi.mock("../ToolResultCard/ToolResultCard.js", () => ({
  ToolResultCard: (props: ToolResultItem) =>
    React.createElement("div", { "data-testid": "tool-result-card", "data-call-id": props.call_id }, props.display),
}));

// ---------------------------------------------------------------------------
// Helper: render ChatPanel with DeviceContext (desktop)
// ---------------------------------------------------------------------------

function renderChatPanel(extraProps: Record<string, unknown> = {}) {
  return render(
    React.createElement(
      DeviceContext.Provider,
      { value: "desktop" as DeviceType },
      React.createElement(ChatPanel, { editMode: false, ...extraProps }),
    ),
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function waitForLoad() {
  await waitFor(() => {
    const welcome = screen.queryByText(/你好/);
    const textarea = screen.queryByPlaceholderText(/输入消息/);
    expect(welcome || textarea).toBeTruthy();
  }, { timeout: 3000 });
}

async function sendMessage(text: string) {
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  const textarea = screen.getByPlaceholderText(/输入消息/);
  await user.type(textarea, text);
  // userEvent.type 在 fake timers 下会吞首字符（见 ChatPanel.test.tsx 头部注释）：
  // 用 fireEvent.change 同步补全受控 input 的值，保证 Enter 时 input 非空。
  fireEvent.change(textarea, { target: { value: text } });
  await user.keyboard("{Enter}");
}

function getMostRecentSend(): CapturedSend {
  if (!mostRecentSend) throw new Error("apiSendMessage was not called yet");
  return mostRecentSend;
}

/** Simulate a session switch via the SessionList's onSessionSelect callback. */
async function switchToSession(sessionId: string) {
  if (!capturedSessionListProps?.onSessionSelect) {
    throw new Error("onSessionSelect not captured from SessionList");
  }
  await act(async () => {
    capturedSessionListProps!.onSessionSelect!(sessionId);
  });
  // Allow React useEffect for activeSessionIdRef to flush
  await act(async () => {
    vi.advanceTimersByTime(0);
  });
}

// ---------------------------------------------------------------------------
// Test setup / teardown
// ---------------------------------------------------------------------------

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.clear();
  capturedSends = [];
  mostRecentSend = null;
  capturedSessionListProps = null;
  _clearRemountCache();
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  vi.useRealTimers();
  capturedSends = [];
  mostRecentSend = null;
  capturedSessionListProps = null;
  _clearRemountCache();
});

// =============================================================================
// Tests
// =============================================================================

describe("ChatPanel C12 — cancel then resume: no stream pollution (INV-4a)", () => {
  // ===========================================================================
  // Scenario 1: same-session cancel → resume — late chunks from the cancelled
  // stream do NOT appear in the new assistant message.
  // ===========================================================================
  //
  // Flow:
  //   1. Send "msg-A" → streaming starts, abortRef set to controller-A
  //   2. Simulate a partial chunk ("partial-A") so the assistant msg has content
  //   3. Click stop → controller-A.abort(), completeCurrentMessage("stop")
  //   4. Simulate a LATE chunk ("late-A-from-cancelled") on controller-A's
  //      callbacks — this models the SSE delivering after abort.
  //   5. Send "msg-B" → new controller-B, new assistant message
  //   6. Assert: "late-A-from-cancelled" does NOT appear anywhere; msg-B's
  //      assistant bubble is clean; input usable; controller-B not aborted.
  // ===========================================================================

  it("same-session: late chunks from cancelled stream do not pollute the next message", async () => {
    localStorage.setItem("study_ai_last_session_localhost", "session-a");
    renderChatPanel();
    await waitForLoad();

    // --- Send msg-A and let a partial chunk land ---
    // NOTE: under vi.useFakeTimers({ shouldAdvanceTime: true }), userEvent.type
    // flakily drops the first character (documented in ChatPanel.test.tsx).
    // We never assert the exact typed text — only that a send was captured and
    // that the partial chunk we explicitly fire lands in the UI.
    await sendMessage("msg-A");
    await waitFor(() => expect(mostRecentSend).not.toBeNull());
    const sendA = getMostRecentSend();
    expect(sendA.signal.aborted).toBe(false);

    // Partial streaming content for A
    await act(async () => {
      sendA.callbacks.onChunk("partial-A");
    });
    expect(screen.getByText(/partial-A/)).toBeInTheDocument();

    // --- Cancel via stop button ---
    const stopButton = screen.getByTitle("停止生成");
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await act(async () => {
      await user.click(stopButton);
    });
    // controller-A is now aborted
    await waitFor(() => {
      expect(sendA.signal.aborted).toBe(true);
    });
    // UI back to idle
    await waitFor(() => {
      expect(screen.queryByTitle("停止生成")).not.toBeInTheDocument();
    });

    // --- Simulate a LATE chunk from the cancelled stream ---
    // In production this happens when SSE delivers a chunk that was already
    // in-flight before the backend observed the abort. ChatPanel's onChunk
    // early-returns on `controller.signal.aborted`, so this must be a no-op.
    act(() => {
      sendA.callbacks.onChunk("late-A-from-cancelled");
    });

    // The late chunk must NOT have been appended anywhere.
    expect(screen.queryByText(/late-A-from-cancelled/)).not.toBeInTheDocument();

    // --- Send msg-B (same session) ---
    await sendMessage("msg-B");
    await waitFor(() => expect(mostRecentSend).not.toBeNull());
    const sendB = getMostRecentSend();
    expect(sendB.message).toBe("msg-B");
    // Fresh controller, not aborted, distinct from A's
    expect(sendB.signal).not.toBe(sendA.signal);
    expect(sendB.signal.aborted).toBe(false);

    // Streaming is active again
    expect(screen.getByTitle("停止生成")).toBeInTheDocument();

    // msg-B's assistant bubble starts empty; feed it a clean chunk
    await act(async () => {
      sendB.callbacks.onChunk("clean-B-chunk");
    });
    expect(screen.getByText(/clean-B-chunk/)).toBeInTheDocument();

    // Final: late chunk never leaked into B's bubble either
    expect(screen.queryByText(/late-A-from-cancelled/)).not.toBeInTheDocument();

    // Input is disabled while streaming (proves state is consistent)
    const textarea = screen.getByPlaceholderText(/AI正在回复/);
    expect(textarea).toBeInTheDocument();
  });

  // ===========================================================================
  // Scenario 2: cancel → switch session → send in new session — late chunks
  // from the cancelled stream in session-A do NOT leak into session-B.
  // ===========================================================================
  //
  // Flow:
  //   1. In session-a, send "msg-A" → streaming, partial chunk "partial-A"
  //   2. Stop → controller-A aborted, streaming cleared
  //   3. Late chunk "late-A" on A's callbacks — discarded (signal aborted)
  //   4. Switch to session-b (empty)
  //   5. Send "msg-B" in session-b
  //   6. Assert: session-b shows NO trace of "partial-A" or "late-A";
  //      msg-B streams cleanly; no crash.
  // ===========================================================================

  it("cross-session: cancel in session-a, late chunks do not leak into session-b", async () => {
    localStorage.setItem("study_ai_last_session_localhost", "session-a");
    renderChatPanel();
    await waitForLoad();

    // --- Send msg-A in session-a ---
    await sendMessage("msg-A");
    await waitFor(() => expect(mostRecentSend).not.toBeNull());
    const sendA = getMostRecentSend();
    expect(sendA.signal.aborted).toBe(false);

    await act(async () => {
      sendA.callbacks.onChunk("partial-A");
    });
    expect(screen.getByText(/partial-A/)).toBeInTheDocument();

    // --- Cancel ---
    const stopButton = screen.getByTitle("停止生成");
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await act(async () => {
      await user.click(stopButton);
    });
    await waitFor(() => {
      expect(sendA.signal.aborted).toBe(true);
    });
    await waitFor(() => {
      expect(screen.queryByTitle("停止生成")).not.toBeInTheDocument();
    });

    // --- Late chunk from cancelled A ---
    act(() => {
      sendA.callbacks.onChunk("late-A");
    });
    expect(screen.queryByText(/late-A/)).not.toBeInTheDocument();

    // --- Switch to session-b (empty) ---
    await switchToSession("session-b");

    // session-b is blank — no history from session-a's stream
    expect(screen.queryByText(/partial-A/)).not.toBeInTheDocument();
    expect(screen.queryByText(/late-A/)).not.toBeInTheDocument();

    // --- Send msg-B in session-b ---
    await sendMessage("msg-B");
    await waitFor(() => expect(mostRecentSend).not.toBeNull());
    const sendB = getMostRecentSend();
    // Fresh controller, not aborted, distinct from A
    expect(sendB.signal.aborted).toBe(false);
    expect(sendB.signal).not.toBe(sendA.signal);

    // Clean chunk for B
    await act(async () => {
      sendB.callbacks.onChunk("clean-B-chunk");
    });
    expect(screen.getByText(/clean-B-chunk/)).toBeInTheDocument();

    // No leakage from A
    expect(screen.queryByText(/partial-A/)).not.toBeInTheDocument();
    expect(screen.queryByText(/late-A/)).not.toBeInTheDocument();

    // No crash, input in streaming state
    expect(screen.getByPlaceholderText(/AI正在回复/)).toBeInTheDocument();
  });

  // ===========================================================================
  // Scenario 3: cancel does not wipe already-completed session history.
  // The session had a completed user+assistant exchange (loaded from backend),
  // then a new send is cancelled mid-stream — the completed history must
  // remain visible.
  // ===========================================================================

  it("cancel preserves already-completed session history", async () => {
    localStorage.setItem("study_ai_last_session_localhost", "session-a");
    renderChatPanel();
    await waitForLoad();

    // session-a was loaded with history-user / history-ai from the mock
    await waitFor(() => {
      expect(screen.getByText("history-user")).toBeInTheDocument();
      expect(screen.getByText("history-ai")).toBeInTheDocument();
    });

    // Start a new stream and cancel it
    await sendMessage("msg-A");
    await waitFor(() => expect(mostRecentSend).not.toBeNull());
    const sendA = getMostRecentSend();

    await act(async () => {
      sendA.callbacks.onChunk("partial-A");
    });
    expect(screen.getByText(/partial-A/)).toBeInTheDocument();

    const stopButton = screen.getByTitle("停止生成");
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await act(async () => {
      await user.click(stopButton);
    });
    await waitFor(() => {
      expect(screen.queryByTitle("停止生成")).not.toBeInTheDocument();
    });

    // History is still present — cancel did not wipe loaded messages
    expect(screen.getByText("history-user")).toBeInTheDocument();
    expect(screen.getByText("history-ai")).toBeInTheDocument();

    // The interrupted assistant message itself remains (marked interrupted),
    // but its partial content is preserved — this is expected behavior,
    // not pollution of a NEW message.
    expect(screen.getByText(/partial-A/)).toBeInTheDocument();
  });

  // ===========================================================================
  // Scenario 4 (INV-4a guard): cancel then immediately resume does not crash
  // and leaves the component in a consistent, usable state. This is a
  // regression guard against any future change that might leave streaming
  // stuck at true or abortRef pointing at a stale controller.
  // ===========================================================================

  it("cancel-then-resume leaves component in consistent usable state (INV-4a)", async () => {
    localStorage.setItem("study_ai_last_session_localhost", "session-a");
    renderChatPanel();
    await waitForLoad();

    // First send + cancel
    await sendMessage("first");
    await waitFor(() => expect(mostRecentSend).not.toBeNull());
    const first = getMostRecentSend();

    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await act(async () => {
      await user.click(screen.getByTitle("停止生成"));
    });
    await waitFor(() => {
      expect(screen.queryByTitle("停止生成")).not.toBeInTheDocument();
    });
    expect(first.signal.aborted).toBe(true);

    // Second send right after cancel — must not throw
    await sendMessage("second");
    await waitFor(() => expect(mostRecentSend).not.toBeNull());
    const second = getMostRecentSend();
    expect(second.signal.aborted).toBe(false);
    expect(second.signal).not.toBe(first.signal);

    // Streaming indicator back
    expect(screen.getByTitle("停止生成")).toBeInTheDocument();

    // Feed the second stream and complete it normally
    await act(async () => {
      second.callbacks.onChunk("second-reply");
    });
    expect(screen.getByText(/second-reply/)).toBeInTheDocument();

    await act(async () => {
      second.callbacks.onDone({ updated_nodes: [] });
    });
    await waitFor(() => {
      expect(screen.queryByTitle("停止生成")).not.toBeInTheDocument();
    });

    // After normal completion, input is enabled again (truly idle)
    const textarea = screen.getByPlaceholderText(/输入消息/);
    expect(textarea).not.toBeDisabled();

    // The first stream's late chunks (if any arrived after done) are no-ops
    act(() => {
      first.callbacks.onChunk("first-late-after-second-done");
    });
    expect(screen.queryByText(/first-late-after-second-done/)).not.toBeInTheDocument();
  });
});
