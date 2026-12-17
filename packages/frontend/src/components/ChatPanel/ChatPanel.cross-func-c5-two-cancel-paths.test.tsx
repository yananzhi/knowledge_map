/**
 * Cross-functional test C5 — two cancel paths do not crash + correctly clean up
 * abortController / streaming state (no leaked in-flight request).
 *
 * Guarded invariant: INV-4a (concurrency does not crash).
 * Priority: P1 | Layer: FE
 *
 * ChatPanel has two cancel paths that must both abort the in-flight
 * AbortController and null out abortRef.current:
 *   Path 1 — user clicks "停止生成" button  → handleStop (ChatPanel.tsx ~line 422)
 *   Path 2 — entering edit mode             → editMode useEffect (ChatPanel.tsx ~line 403)
 *
 * abortRef.current is a React ref (internal state, not directly observable).
 * We assert cleanup *indirectly but rigorously* via the AbortController.signal
 * that apiSendMessage receives:
 *   - After a cancel, the captured signal must be `aborted === true` (abort() ran).
 *   - After a cancel, streaming must be false (UI returns to idle), proving
 *     completeCurrentMessage ran and state was cleaned.
 *   - After a cancel, sending a NEW message must produce a FRESH, non-aborted
 *     signal — proving the old controller is no longer referenced and a new
 *     AbortController was created (no leaked in-flight request).
 *   - The component must not throw across either path (INV-4a).
 *
 * Coverage dimensions actually exercised here:
 *   1. abort() is invoked on both cancel paths (signal.aborted === true)
 *   2. streaming state is cleared on both paths (UI idle)
 *   3. no leak: new request uses a new, non-aborted controller after cancel
 *   4. no crash on either path (INV-4a)
 *
 * Mocking strategy mirrors ChatPanel.test.tsx: apiSendMessage is mocked to
 * capture the streaming callbacks AND the AbortSignal (8th positional arg —
 * 2e8e473 起第 6 位插入 activePage，signal 从第 7 位后移到第 8 位；mock 兼容
 * 两种位置），returning a never-resolving promise so abortRef.current stays
 * set until a cancel path runs (just like in the existing tests).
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
// Captured callbacks + signal — set by the mock apiSendMessage
// ---------------------------------------------------------------------------

let capturedCallbacks: StreamCallbacks | null = null;
let capturedSignal: AbortSignal | null = null;
let sendCallCount = 0;

// ---------------------------------------------------------------------------
// Mock api module — capture streaming callbacks + AbortSignal
// ---------------------------------------------------------------------------

vi.mock("../../services/api/index.js", () => ({
  apiAbortChat: vi.fn(() => Promise.resolve({ aborted: true })),
  // M7-T15：会话缓存视图（默认无数据；需要数字的用例自行 mockResolvedValue）
  apiGetSessionCacheStats: vi.fn(() => Promise.resolve(null)),
  apiSendMessage: vi.fn(
    (
      _userId: string,
      _message: string,
      callbacks: StreamCallbacks,
      _selectedNodeId?: string | null,
      _sessionId?: string | null,
      _activePageOrTransport?: unknown,
      _transportOrSignal?: unknown,
      signal?: AbortSignal,
    ) => {
      capturedCallbacks = callbacks;
      // signal 取第 8 位；兼容旧 7 位签名（第 7 位是 AbortSignal 时取第 7 位）。
      capturedSignal =
        signal instanceof AbortSignal
          ? signal
          : _transportOrSignal instanceof AbortSignal
            ? _transportOrSignal
            : null;
      sendCallCount += 1;
      // Never resolves — mirrors the in-flight stream that has not yet received
      // onDone/onError. This keeps abortRef.current set until a cancel path runs.
      return new Promise<void>(() => {});
    },
  ),
  apiListSessions: vi.fn(() =>
    Promise.resolve({
      sessions: [
        { id: "session-a", title: "Session A", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", message_count: 2, archived: false },
      ],
    }),
  ),
  apiGetSession: vi.fn(() =>
    Promise.resolve({
      session: {
        id: "session-a",
        title: "Session A",
        created_at: "2026-01-01T00:00:00Z",
        messages: [
          { role: "user" as const, content: "hello A", ts: "2026-01-01T00:00:00Z" },
          { role: "assistant" as const, content: "hi from AI", ts: "2026-01-01T00:00:00Z" },
        ],
      },
    }),
  ),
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

function getCallbacks(): StreamCallbacks {
  if (!capturedCallbacks) throw new Error("apiSendMessage was not called yet");
  return capturedCallbacks;
}

function getSignal(): AbortSignal {
  if (!capturedSignal) throw new Error("no signal captured");
  return capturedSignal;
}

// ---------------------------------------------------------------------------
// Test setup / teardown
// ---------------------------------------------------------------------------

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.clear();
  capturedCallbacks = null;
  capturedSignal = null;
  sendCallCount = 0;
  _clearRemountCache();
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  vi.useRealTimers();
  capturedCallbacks = null;
  capturedSignal = null;
  _clearRemountCache();
});

// =============================================================================
// Tests
// =============================================================================

describe("ChatPanel C5 — two cancel paths abort + clean up (no leak)", () => {
  // Shared setup: load session-a and start streaming so abortRef.current is set.
  async function startStreaming(): Promise<{ signal: AbortSignal; callbacks: StreamCallbacks }> {
    localStorage.setItem("study_ai_last_session_localhost", "session-a");
    renderChatPanel();
    await waitForLoad();

    await sendMessage("hello");
    await waitFor(() => {
      expect(capturedCallbacks).not.toBeNull();
      expect(capturedSignal).not.toBeNull();
    });

    return { signal: getSignal(), callbacks: getCallbacks() };
  }

  // ===========================================================================
  // Path 1: user clicks "停止生成" → handleStop
  // ===========================================================================

  it("Path 1 (stop button): aborts the in-flight controller and clears streaming", async () => {
    const { signal } = await startStreaming();

    // Streaming is active: stop button is visible and input disabled
    const stopButton = screen.getByTitle("停止生成");
    expect(stopButton).toBeInTheDocument();
    expect(signal.aborted).toBe(false);

    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await act(async () => {
      await user.click(stopButton);
    });

    // abort() was called on the controller captured at send time
    expect(signal.aborted).toBe(true);

    // Streaming cleared — UI back to idle (no stop button, input enabled)
    await waitFor(() => {
      expect(screen.queryByTitle("停止生成")).not.toBeInTheDocument();
    });
    const textarea = screen.getByPlaceholderText(/输入消息/);
    expect(textarea).not.toBeDisabled();
  });

  // ===========================================================================
  // Path 2: entering edit mode → editMode useEffect
  // ===========================================================================

  it("Path 2 (editMode): aborts the in-flight controller and clears streaming", async () => {
    // Start streaming in session-a
    localStorage.setItem("study_ai_last_session_localhost", "session-a");
    const { rerender } = renderChatPanel();
    await waitForLoad();
    await sendMessage("hello");
    await waitFor(() => {
      expect(capturedCallbacks).not.toBeNull();
      expect(capturedSignal).not.toBeNull();
    });
    const signal = getSignal();

    // Streaming active
    expect(signal.aborted).toBe(false);
    expect(screen.getByTitle("停止生成")).toBeInTheDocument();

    // Rerender with editMode=true → triggers the editMode useEffect which
    // aborts the controller and nulls abortRef.
    await act(async () => {
      rerender(
        React.createElement(
          DeviceContext.Provider,
          { value: "desktop" as DeviceType },
          React.createElement(ChatPanel, { editMode: true }),
        ),
      );
    });

    // The useEffect aborted the controller captured at send time
    await waitFor(() => {
      expect(signal.aborted).toBe(true);
    });

    // Streaming cleared (completeCurrentMessage("stop") was called)
    await waitFor(() => {
      expect(screen.queryByTitle("停止生成")).not.toBeInTheDocument();
    });
    const textarea = screen.getByPlaceholderText(/输入消息|AI正在回复/);
    expect(textarea).toBeInTheDocument();
  });

  // ===========================================================================
  // Both paths: no crash — component still responds after cancel
  // ===========================================================================

  it("both paths: component does not throw and input remains usable after each cancel", async () => {
    // --- Path 1: stop button ---
    localStorage.setItem("study_ai_last_session_localhost", "session-a");
    const { rerender } = renderChatPanel();
    await waitForLoad();

    await sendMessage("msg-1");
    await waitFor(() => expect(capturedSignal).not.toBeNull());

    const stopButton = screen.getByTitle("停止生成");
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    // Must not throw
    await act(async () => {
      await user.click(stopButton);
    });
    await waitFor(() => {
      expect(screen.queryByTitle("停止生成")).not.toBeInTheDocument();
    });
    const ta1 = screen.getByPlaceholderText(/输入消息/);
    expect(ta1).not.toBeDisabled();

    // --- Path 2: editMode ---
    // Restart streaming for the edit-mode path
    await sendMessage("msg-2");
    await waitFor(() => expect(capturedSignal).not.toBeNull());
    expect(screen.getByTitle("停止生成")).toBeInTheDocument();

    // Rerender into edit mode — must not throw
    await act(async () => {
      rerender(
        React.createElement(
          DeviceContext.Provider,
          { value: "desktop" as DeviceType },
          React.createElement(ChatPanel, { editMode: true }),
        ),
      );
    });
    await waitFor(() => {
      expect(screen.queryByTitle("停止生成")).not.toBeInTheDocument();
    });
    const ta2 = screen.getByPlaceholderText(/输入消息|AI正在回复/);
    expect(ta2).toBeInTheDocument();
  });

  // ===========================================================================
  // No leak: after a cancel, a new message uses a fresh, non-aborted controller
  // ===========================================================================

  it("no leak: new message after stop uses a fresh non-aborted controller", async () => {
    const { signal: firstSignal } = await startStreaming();
    expect(firstSignal.aborted).toBe(false);

    // Cancel via stop button
    const stopButton = screen.getByTitle("停止生成");
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await act(async () => {
      await user.click(stopButton);
    });
    expect(firstSignal.aborted).toBe(true);
    await waitFor(() => {
      expect(screen.queryByTitle("停止生成")).not.toBeInTheDocument();
    });

    // Reset captured signal so the next send is unambiguous
    capturedSignal = null;
    capturedCallbacks = null;

    // Send a new message — should create a brand-new AbortController
    await sendMessage("after-stop");
    await waitFor(() => {
      expect(capturedSignal).not.toBeNull();
    });

    const secondSignal = getSignal();
    // New controller is NOT the old one and is NOT aborted
    expect(secondSignal).not.toBe(firstSignal);
    expect(secondSignal.aborted).toBe(false);
    // Old controller stays aborted (no resurrection / leaked reference)
    expect(firstSignal.aborted).toBe(true);
    // Streaming indicator is back (new in-flight request active)
    expect(screen.getByTitle("停止生成")).toBeInTheDocument();
  });

  it("no leak: new message after editMode cancel uses a fresh non-aborted controller", async () => {
    // Start streaming
    localStorage.setItem("study_ai_last_session_localhost", "session-a");
    const { rerender } = renderChatPanel();
    await waitForLoad();
    await sendMessage("msg-edit");
    await waitFor(() => expect(capturedSignal).not.toBeNull());
    const firstSignal = getSignal();
    expect(firstSignal.aborted).toBe(false);

    // Cancel via edit mode
    await act(async () => {
      rerender(
        React.createElement(
          DeviceContext.Provider,
          { value: "desktop" as DeviceType },
          React.createElement(ChatPanel, { editMode: true }),
        ),
      );
    });
    await waitFor(() => expect(firstSignal.aborted).toBe(true));
    await waitFor(() => {
      expect(screen.queryByTitle("停止生成")).not.toBeInTheDocument();
    });

    // Exit edit mode so we can send again
    await act(async () => {
      rerender(
        React.createElement(
          DeviceContext.Provider,
          { value: "desktop" as DeviceType },
          React.createElement(ChatPanel, { editMode: false }),
        ),
      );
    });
    await waitFor(() => {
      expect(screen.queryByTitle("停止生成")).not.toBeInTheDocument();
    });

    capturedSignal = null;
    capturedCallbacks = null;

    await sendMessage("after-edit-cancel");
    await waitFor(() => {
      expect(capturedSignal).not.toBeNull();
    });

    const secondSignal = getSignal();
    expect(secondSignal).not.toBe(firstSignal);
    expect(secondSignal.aborted).toBe(false);
    expect(firstSignal.aborted).toBe(true);
    expect(screen.getByTitle("停止生成")).toBeInTheDocument();
  });

  // ===========================================================================
  // Bug repro guard: handleStop must not trigger a new send (no double-fire)
  // ===========================================================================

  it("BUG-repro guard: handleStop does not trigger an additional apiSendMessage", async () => {
    const { apiSendMessage } = await import("../../services/api/index.js");
    await startStreaming();
    const callsBefore = vi.mocked(apiSendMessage).mock.calls.length;

    const stopButton = screen.getByTitle("停止生成");
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await act(async () => {
      await user.click(stopButton);
    });

    // Clicking stop must abort the in-flight request, NOT start a new one.
    // (A past regression risk: stop handler re-entering handleSend.)
    const callsAfter = vi.mocked(apiSendMessage).mock.calls.length;
    expect(callsAfter).toBe(callsBefore);
  });
});
