/**
 * ChatPanel unit tests — streaming session isolation guard + basic rendering.
 *
 * The session isolation guard prevents streaming callbacks (onChunk, onToolCallStart,
 * onToolCallEnd) from updating the UI when the user switches to a different session
 * mid-stream. State cleanup (setStreaming, setStatus) always runs even after a switch
 * so the UI returns to idle regardless.
 *
 * Mocking strategy:
 *   - apiSendMessage is mocked to capture the streaming callbacks without calling
 *     the real transport, then we invoke them manually to simulate the backend.
 *   - Other API functions (apiListSessions, apiGetSession, apiCreateSession,
 *     apiActivateSession) are mocked to return minimal valid data.
 *   - DeviceContext is provided as "desktop" so useIsMobile() returns false.
 *   - SessionList is mock-props-captured so we can trigger session switches.
 *   - ToolResultCard is stubbed to avoid rendering its internals.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, waitFor, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";
import userEvent from "@testing-library/user-event";
import React from "react";
import { DeviceContext, type DeviceType } from "../../contexts/DeviceContext.js";
import { _resetSessionHandoff } from "../../services/session-hint.js";
import { ChatPanel, type ChatPanelHandle, _clearRemountCache } from "./ChatPanel.js";
import { AppDialogHost } from "../AppDialog/index.js";
import type { StreamCallbacks } from "../../services/transport.js";
import type { ToolResultItem } from "../../services/api/index.js";

// ---------------------------------------------------------------------------
// Captured callbacks — set by the mock apiSendMessage
// ---------------------------------------------------------------------------

let capturedCallbacks: StreamCallbacks | null = null;

// ---------------------------------------------------------------------------
// Captured SessionList props — for simulating session switches
// ---------------------------------------------------------------------------

let capturedSessionListProps: {
  onSessionSelect?: (id: string) => void;
  onNewSession?: () => void;
  [key: string]: unknown;
} | null = null;

// ---------------------------------------------------------------------------
// Mock api module — capture streaming callbacks, stub other functions
// ---------------------------------------------------------------------------

vi.mock("../../services/api/index.js", () => ({
  apiCompactSession: vi.fn(() => Promise.resolve({ success: true, covered_through_message_id: "message-1" })),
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
        { id: "session-a", title: "Session A", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", message_count: 2, archived: false },
        { id: "session-b", title: "Session B", created_at: "2026-01-02T00:00:00Z", updated_at: "2026-01-02T00:00:00Z", message_count: 0, archived: false },
      ],
    }),
  ),
  apiGetSession: vi.fn((_userId: string, sessionId: string) => {
    const sessions: Record<string, { id: string; title: string; created_at: string; messages: { role: "user" | "assistant"; content: string; ts: string }[] }> = {
      "session-a": { id: "session-a", title: "Session A", created_at: "2026-01-01T00:00:00Z", messages: [{ role: "user" as const, content: "hello A", ts: "2026-01-01T00:00:00Z" }, { role: "assistant" as const, content: "hi from AI", ts: "2026-01-01T00:00:01Z" }] },
      "session-b": { id: "session-b", title: "Session B", created_at: "2026-01-02T00:00:00Z", messages: [] },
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
// Helper: render ChatPanel with DeviceContext
// ---------------------------------------------------------------------------

function renderChatPanel(ref?: React.Ref<ChatPanelHandle>, extraProps: Record<string, unknown> = {}) {
  return render(
    React.createElement(
      DeviceContext.Provider,
      { value: "desktop" as DeviceType },
      React.createElement(ChatPanel, { ref, ...extraProps }),
    ),
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Wait for the initial session list and, by default, the active session content.
 * Pass `waitForSession: false` only when the test deliberately keeps session restore
 * gated and needs the list to become usable before the session request resolves.
 */
async function waitForLoad({ waitForSession = true }: { waitForSession?: boolean } = {}) {
  await waitFor(() => {
    const welcome = screen.queryByText(/你好/);
    const sessionList = screen.queryByTestId("session-list");
    expect(welcome || sessionList).toBeTruthy();
    if (waitForSession) {
      expect(screen.queryByText(/加载会话中/)).not.toBeInTheDocument();
    }
  }, { timeout: 3000 });
}

/** 挂起下一次会话恢复，调用返回的函数放行。 */
async function pauseSessionRestore() {
  const { apiGetSession } = await import("../../services/api/index.js");
  let releaseSession!: () => void;
  const sessionGate = new Promise<void>((resolve) => { releaseSession = resolve; });
  vi.mocked(apiGetSession).mockImplementationOnce(async (_userId, sessionId) => {
    await sessionGate;
    return { session: { id: sessionId, created_at: "2026-01-02T00:00:00Z", messages: [] } };
  });
  return releaseSession;
}

/** Type text into the chat input and press Enter to send.
 *
 * Why fireEvent.change after userEvent.type: under
 * vi.useFakeTimers({ shouldAdvanceTime: true }), userEvent.type() drops its
 * FIRST character — the very first input event is swallowed by user-event's
 * internal focus/pointerdown sequence under the fake clock (e.g. "streaming
 * test" lands in React state as "treaming test"). This made the
 * "preserves streaming state when ChatPanel remounts during streaming" test
 * flake. fireEvent.change re-sets the full value in one synchronous event so
 * the real onChange→setInput handler commits the complete text before Enter. */
async function sendMessage(text: string) {
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  const textarea = screen.getByPlaceholderText(/输入消息/);
  await user.type(textarea, text);
  fireEvent.change(textarea, { target: { value: text } });
  await user.keyboard("{Enter}");
}

/** Get the captured streaming callbacks (onChunk, onDone, etc.) */
function getCallbacks(): StreamCallbacks {
  if (!capturedCallbacks) throw new Error("apiSendMessage was not called yet");
  return capturedCallbacks;
}

/** Simulate a session switch via the SessionList's onSessionSelect callback. */
async function switchToSessionB() {
  if (!capturedSessionListProps?.onSessionSelect) {
    throw new Error("onSessionSelect not captured from SessionList");
  }
  await act(async () => {
    capturedSessionListProps!.onSessionSelect!("session-b");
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
  vi.clearAllMocks();
  localStorage.clear();
  capturedCallbacks = null;
  capturedSessionListProps = null;
  _clearRemountCache();

  // jsdom doesn't implement scrollIntoView
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  vi.useRealTimers();
  capturedCallbacks = null;
  capturedSessionListProps = null;
  _clearRemountCache();
});

// =============================================================================
// Tests
// =============================================================================

describe("ChatPanel", () => {
  it("handles the exact /compact command without sending a chat message", async () => {
    const { apiCompactSession, apiSendMessage } = await import("../../services/api/index.js");
    const ref = React.createRef<ChatPanelHandle>();
    localStorage.setItem("study_ai_last_session_localhost", "session-a");
    renderChatPanel(ref);
    await waitForLoad();
    await act(async () => { ref.current?.sendMessage("/compact"); });
    await waitFor(() => expect(apiCompactSession).toHaveBeenCalledWith("test-user", "session-a", expect.any(AbortSignal)));
    expect(apiSendMessage).not.toHaveBeenCalled();
    expect(screen.queryByText("/compact")).not.toBeInTheDocument();
    expect(screen.getByText("会话压缩完成")).toBeInTheDocument();
  });

  it("does not intercept /compact as part of ordinary text", async () => {
    const { apiCompactSession, apiSendMessage } = await import("../../services/api/index.js");
    const ref = React.createRef<ChatPanelHandle>();
    renderChatPanel(ref);
    await waitForLoad();
    await act(async () => { ref.current?.sendMessage("please /compact this later"); });
    expect(apiCompactSession).not.toHaveBeenCalled();
    expect(apiSendMessage).toHaveBeenCalled();
  });

  // ===========================================================================
  // 7. Basic: renders chat messages
  // ===========================================================================

  it("renders chat messages from loaded session", async () => {
    localStorage.setItem("study_ai_last_session_localhost", "session-a");
    renderChatPanel();
    await waitForLoad();

    // The mock session-a has a message "hello A"
    await waitFor(() => {
      expect(screen.getByText("hello A")).toBeInTheDocument();
    });
  });

  // ===========================================================================
  // 8. Basic: send button calls apiSendMessage
  // ===========================================================================

  it("calls apiSendMessage when user sends a message", async () => {
    const { apiSendMessage } = await import("../../services/api/index.js");

    localStorage.setItem("study_ai_last_session_localhost", "session-a");
    renderChatPanel();
    await waitForLoad();

    // userEvent.type under vi.useFakeTimers({ shouldAdvanceTime: true })
    // flakily drops the first character, and this test asserts the exact
    // message content. This test does not exercise streaming or any
    // timer-dependent behavior, so switch to real timers just for the input.
    // afterEach() restores real timers regardless.
    vi.useRealTimers();
    const user = userEvent.setup();
    const textarea = screen.getByPlaceholderText(/输入消息/);
    await user.type(textarea, "test message");
    await user.keyboard("{Enter}");

    await waitFor(() => {
      expect(apiSendMessage).toHaveBeenCalled();
    });

    const callArgs = vi.mocked(apiSendMessage).mock.calls[0];
    expect(callArgs[1]).toBe("test message");
  });

  // ===========================================================================
  // Session isolation guard tests (core)
  // ===========================================================================

  describe("streaming session isolation guard", () => {
    async function setupStreamingInSessionA() {
      localStorage.setItem("study_ai_last_session_localhost", "session-a");
      renderChatPanel();
      await waitForLoad();

      // Send a message to start streaming
      await sendMessage("hello");

      await waitFor(() => {
        expect(capturedCallbacks).not.toBeNull();
      });

      return getCallbacks();
    }

    // -----------------------------------------------------------------------
    // 1. onChunk discarded when session switches mid-stream
    // -----------------------------------------------------------------------

    it("discards onChunk when session switches mid-stream", async () => {
      const callbacks = await setupStreamingInSessionA();

      // Chunk before switch — updates messages normally
      act(() => { callbacks.onChunk("chunk-1"); });

      // Switch to session-b
      await switchToSessionB();

      // Chunk after switch — should be discarded
      act(() => { callbacks.onChunk("chunk-from-A"); });

      // session-b's message list should NOT contain content from session A's stream
      expect(screen.queryByText(/chunk-from-A/)).not.toBeInTheDocument();
    });

    // -----------------------------------------------------------------------
    // 2. onToolCallStart discarded when session switches
    // -----------------------------------------------------------------------

    it("discards onToolCallStart when session switches mid-stream", async () => {
      const callbacks = await setupStreamingInSessionA();

      // Switch session before tool call starts
      await switchToSessionB();

      act(() => {
        callbacks.onToolCallStart?.({
          tool_name: "edit_node",
          args: {},
          call_id: "tool-1",
        });
      });

      // The tool call indicator should NOT appear in session B
      expect(screen.queryByTestId("tool-result-card")).not.toBeInTheDocument();
    });

    // -----------------------------------------------------------------------
    // 3. onToolCallEnd discarded when session switches
    // -----------------------------------------------------------------------

    it("discards onToolCallEnd when session switches mid-stream", async () => {
      const callbacks = await setupStreamingInSessionA();

      // Start a tool call while still in session A (so it gets added)
      act(() => {
        callbacks.onToolCallStart?.({
          tool_name: "edit_node",
          args: {},
          call_id: "tool-1",
        });
      });

      // Switch to session B
      await switchToSessionB();

      // End the tool call — should be discarded since we're now in session B
      act(() => {
        callbacks.onToolCallEnd?.({
          call_id: "tool-1",
          result: {
            tool_name: "edit_node",
            args: {},
            result: "success",
            display: "Node updated",
          },
        });
      });

      // The updated tool result display should NOT appear in session B
      expect(screen.queryByText("Node updated")).not.toBeInTheDocument();
    });

    // -----------------------------------------------------------------------
    // 4. onDone clears streaming state even when session switched
    // -----------------------------------------------------------------------

    it("clears streaming state on onDone even when session switched", async () => {
      const callbacks = await setupStreamingInSessionA();

      // Switch to session B
      await switchToSessionB();

      // Fire onDone — wrapped in act since it triggers setStreaming, setStatus, etc.
      await act(async () => {
        callbacks.onDone({});
      });

      // Streaming state should be cleared: textarea no longer disabled
      const textarea = screen.getByPlaceholderText(/输入消息/);
      expect(textarea).not.toBeDisabled();

      // The status bar should be empty (no "AI正在回复...")
      expect(screen.queryByText("AI正在回复...")).not.toBeInTheDocument();
    });

    // -----------------------------------------------------------------------
    // 5. onError clears streaming state even when session switched
    // -----------------------------------------------------------------------

    it("clears streaming state on onError even when session switched", async () => {
      const callbacks = await setupStreamingInSessionA();

      // Switch to session B
      await switchToSessionB();

      // Fire onError
      act(() => {
        callbacks.onError("API error", "rate_limit");
      });

      // Streaming state should be cleared
      const textarea = screen.getByPlaceholderText(/输入消息/);
      expect(textarea).not.toBeDisabled();

      expect(screen.queryByText("AI正在回复...")).not.toBeInTheDocument();
    });

    // -----------------------------------------------------------------------
    // 6. Normal flow: all callbacks update messages when session NOT switched
    // -----------------------------------------------------------------------

    it("updates messages on all callbacks when session stays the same", async () => {
      const callbacks = await setupStreamingInSessionA();

      // Fire onChunk — should update the last assistant message
      await act(async () => { callbacks.onChunk("Hello from AI"); });

      // Fire onToolCallStart — should add tool indicator
      await act(async () => {
        callbacks.onToolCallStart?.({
          tool_name: "read_node",
          args: { node_id: "math" },
          call_id: "tool-normal",
        });
      });

      // Fire onToolCallEnd — should update tool result
      await act(async () => {
        callbacks.onToolCallEnd?.({
          call_id: "tool-normal",
          result: {
            tool_name: "read_node",
            args: { node_id: "math" },
            result: "success",
            display: "Read math node",
            detail: "Details here",
          },
        });
      });

      // Fire onDone
      await act(async () => {
        callbacks.onDone({ updated_nodes: ["math"] });
      });

      // Verify the chunk content appears in the UI
      expect(screen.getByText(/Hello from AI/)).toBeInTheDocument();

      // Verify tool call card appears
      expect(screen.getByTestId("tool-result-card")).toBeInTheDocument();

      // Verify streaming is cleared
      const textarea = screen.getByPlaceholderText(/输入消息/);
      expect(textarea).not.toBeDisabled();
    });

    // -----------------------------------------------------------------------
    // 7. onDone with no updated_nodes but map-modifying tool → fallback refresh
    // -----------------------------------------------------------------------

    it("calls onMapUpdate() when onDone has no updated_nodes but tool modified map", async () => {
      const onMapUpdate = vi.fn();
      localStorage.setItem("study_ai_last_session_localhost", "session-a");
      render(
        React.createElement(
          DeviceContext.Provider,
          { value: "desktop" as DeviceType },
          React.createElement(ChatPanel, { onMapUpdate }),
        ),
      );
      await waitForLoad();

      // Send a message to start streaming
      await sendMessage("create a node");

      await waitFor(() => {
        expect(capturedCallbacks).not.toBeNull();
      });

      const callbacks = getCallbacks();

      // Simulate a create_node tool call (map-modifying, non-silent)
      await act(async () => {
        callbacks.onToolCallStart?.({
          tool_name: "create_node",
          args: { node_id: "math-fraction", parent_id: "math" },
          call_id: "tool-create",
        });
      });

      await act(async () => {
        callbacks.onToolCallEnd?.({
          call_id: "tool-create",
          result: {
            tool_name: "create_node",
            args: { node_id: "math-fraction", parent_id: "math" },
            result: "success",
            display: "Created fraction node",
          },
        });
      });

      // Fire onDone with NO updated_nodes (simulating stream fallback / retry path loss)
      await act(async () => {
        callbacks.onDone({}); // no updated_nodes
      });

      // Fallback: onMapUpdate should still be called (without node IDs)
      // The fallback uses setTimeout(..., 0) so advance timers
      await act(async () => {
        vi.advanceTimersByTime(10);
      });
      expect(onMapUpdate).toHaveBeenCalled();
    });

    it("does NOT call onMapUpdate fallback for silent-only tools", async () => {
      const onMapUpdate = vi.fn();
      localStorage.setItem("study_ai_last_session_localhost", "session-a");
      render(
        React.createElement(
          DeviceContext.Provider,
          { value: "desktop" as DeviceType },
          React.createElement(ChatPanel, { onMapUpdate }),
        ),
      );
      await waitForLoad();

      await sendMessage("how am I doing");
      await waitFor(() => {
        expect(capturedCallbacks).not.toBeNull();
      });

      const callbacks = getCallbacks();

      // Simulate a record_progress tool call (silent / non-map-modifying)
      // Note: record_progress doesn't appear in tool_results UI either,
      // but we add it to test the filter logic
      await act(async () => {
        callbacks.onToolCallStart?.({
          tool_name: "record_progress",
          args: { action: "start_learn", node_id: "math" },
          call_id: "tool-progress",
        });
      });

      await act(async () => {
        callbacks.onToolCallEnd?.({
          call_id: "tool-progress",
          result: {
            tool_name: "record_progress",
            args: { action: "start_learn", node_id: "math" },
            result: "success",
            display: "Recorded progress",
          },
        });
      });

      // Fire onDone with no updated_nodes
      await act(async () => {
        callbacks.onDone({});
      });

      // onMapUpdate should NOT be called for silent tools
      expect(onMapUpdate).not.toHaveBeenCalled();
    });
  });

  // ===========================================================================
  // LLM config banner & input state tests
  // ===========================================================================

  describe("LLM config banner & input state", () => {
    // -----------------------------------------------------------------------
    // refreshConfig: when LLM is configured after mount, banner should disappear
    // -----------------------------------------------------------------------

    it("refreshConfig hides banner after LLM is configured", async () => {
      const { apiGetConfig } = await import("../../services/api/index.js");

      // First call: no LLM configured
      vi.mocked(apiGetConfig).mockResolvedValueOnce({
        _version: 4,
        privacyPolicyAccepted: false,
        active_llm: "",
        llms: {},
      });

      localStorage.setItem("study_ai_last_session_localhost", "session-b");
      const chatPanelRef = React.createRef<ChatPanelHandle>();
      render(
        React.createElement(
          DeviceContext.Provider,
          { value: "desktop" as DeviceType },
          React.createElement(ChatPanel, { ref: chatPanelRef }),
        ),
      );
      await waitForLoad();

      // Banner should be visible
      await waitFor(() => {
        expect(screen.getByText(/AI 模型未配置/)).toBeInTheDocument();
      });

      // Second call: LLM is now configured
      vi.mocked(apiGetConfig).mockResolvedValueOnce({
        _version: 4,
        privacyPolicyAccepted: false,
        active_llm: "new-llm",
        llms: { "new-llm": { protocol: "openai" as const, provider: "test", model: "test-model", base_url: "http://test" } },
      });

      // Call refreshConfig to re-fetch config
      await act(async () => {
        chatPanelRef.current?.refreshConfig?.();
      });

      // Banner should be gone
      await waitFor(() => {
        expect(screen.queryByText(/AI 模型未配置/)).not.toBeInTheDocument();
      });
    });

    // -----------------------------------------------------------------------
    // refreshConfig: when all LLMs are deleted after mount, banner should appear
    // -----------------------------------------------------------------------

    // -----------------------------------------------------------------------
    // prefillInput: 外部预填输入框（Skill 管理「用对话创建」入口）—— 只填不发
    // -----------------------------------------------------------------------

    it("prefillInput 预填输入框且不发送消息", async () => {
      const { apiSendMessage } = await import("../../services/api/index.js");
      localStorage.setItem("study_ai_last_session_localhost", "session-b");
      const chatPanelRef = React.createRef<ChatPanelHandle>();
      renderChatPanel(chatPanelRef);
      await waitForLoad();

      const before = vi.mocked(apiSendMessage).mock.calls.length;
      const textarea = screen.getByPlaceholderText(/输入消息/) as HTMLTextAreaElement;
      expect(textarea.value).toBe("");

      const PROMPT = "帮我创建一个 Skill：以后我……的时候，你就……";
      await act(async () => {
        chatPanelRef.current?.prefillInput(PROMPT);
      });

      await waitFor(() => {
        expect((screen.getByPlaceholderText(/输入消息/) as HTMLTextAreaElement).value).toBe(PROMPT);
      });
      expect(textarea).toHaveFocus();
      expect(
        vi.mocked(apiSendMessage).mock.calls.length,
        "预填不等于发送：不得产生任何 sendMessage 请求",
      ).toBe(before);
    });

    it("Skill 用对话创建不能覆盖当前输入和已持久化的草稿", async () => {
      const { apiSendMessage } = await import("../../services/api/index.js");
      localStorage.setItem("study_ai_last_session_localhost", "session-b");
      const ref = React.createRef<ChatPanelHandle>();
      render(<AppDialogHost />);
      renderChatPanel(ref);
      await waitForLoad();

      const draft = "还没写完的问题\n第二行";
      const textarea = screen.getByPlaceholderText(/输入消息/);
      fireEvent.change(textarea, { target: { value: draft } });
      await act(async () => { vi.advanceTimersByTime(350); });
      const draftKey = "knowledge-world:chat:test-user:_:draft:session-b";
      expect(localStorage.getItem(draftKey)).toBe(draft);

      await act(async () => { ref.current?.prefillInput("帮我创建一个 Skill"); });
      await act(async () => { vi.advanceTimersByTime(350); });
      expect(textarea).toHaveValue(draft);
      expect(localStorage.getItem(draftKey)).toBe(draft);
      fireEvent.click(screen.getByTestId("app-dialog-cancel"));
      await act(async () => { vi.advanceTimersByTime(350); });
      expect(textarea).toHaveValue(draft);
      expect(localStorage.getItem(draftKey)).toBe(draft);
      expect(apiSendMessage).not.toHaveBeenCalled();
    });

    it("草稿尚未落盘时，明确插入才把 Skill 模板追加到原文后", async () => {
      const { apiSendMessage } = await import("../../services/api/index.js");
      localStorage.setItem("study_ai_last_session_localhost", "session-b");
      const ref = React.createRef<ChatPanelHandle>();
      render(<AppDialogHost />);
      renderChatPanel(ref);
      await waitForLoad();

      const textarea = screen.getByPlaceholderText(/输入消息/);
      fireEvent.change(textarea, { target: { value: "原文  " } });
      await act(async () => { ref.current?.prefillInput("创建 Skill"); });
      expect(textarea).toHaveValue("原文  ");
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "插入模板" })); });
      expect(textarea).toHaveValue("原文  \n\n创建 Skill");
      expect(textarea).toHaveFocus();
      expect(apiSendMessage).not.toHaveBeenCalled();
    });

    it("确认插入 Skill 模板前切换会话，不改动任一会话的草稿", async () => {
      localStorage.setItem("study_ai_last_session_localhost", "session-a");
      localStorage.setItem("knowledge-world:chat:test-user:_:draft:session-b", "草稿 B");
      const ref = React.createRef<ChatPanelHandle>();
      render(<AppDialogHost />);
      renderChatPanel(ref);
      await waitForLoad();

      const textarea = screen.getByPlaceholderText(/输入消息/);
      fireEvent.change(textarea, { target: { value: "草稿 A" } });
      await act(async () => { ref.current?.prefillInput("创建 Skill"); });
      await switchToSessionB();
      await act(async () => { fireEvent.click(screen.getByTestId("app-dialog-confirm")); });
      await act(async () => { vi.advanceTimersByTime(350); });
      expect(textarea).toHaveValue("草稿 B");
      expect(localStorage.getItem("knowledge-world:chat:test-user:_:draft:session-a")).toBe("草稿 A");
      expect(localStorage.getItem("knowledge-world:chat:test-user:_:draft:session-b")).toBe("草稿 B");
    });

    it("首次恢复未完成时确认 Skill 插入，远端切换后两份草稿仍各自保留", async () => {
      const releaseSession = await pauseSessionRestore();
      const key = "knowledge-world:chat:test-user:_:draft:";
      localStorage.setItem("study_ai_last_session_localhost", "session-a");
      localStorage.setItem(key + "session-a", "草稿 A");
      localStorage.setItem(key + "session-b", "草稿 B");
      localStorage.setItem(key + "_new_", "新会话草稿");
      const ref = React.createRef<ChatPanelHandle>();
      render(<AppDialogHost />);
      renderChatPanel(ref);
      await waitForLoad({ waitForSession: false });
      const input = screen.getByPlaceholderText(/输入消息/);
      expect(input).toHaveValue("草稿 A");
      fireEvent.change(input, { target: { value: "草稿 A 续写" } });
      await act(async () => { ref.current?.prefillInput("创建 Skill"); });
      await act(async () => { await ref.current?.loadSessionById("session-b"); });
      await act(async () => { releaseSession(); });
      await act(async () => { fireEvent.click(screen.getByTestId("app-dialog-confirm")); });
      await act(async () => { vi.advanceTimersByTime(350); });
      expect(input).toHaveValue("草稿 B");
      expect(localStorage.getItem(key + "session-a")).toBe("草稿 A 续写");
      expect(localStorage.getItem(key + "session-b")).toBe("草稿 B");
      expect(localStorage.getItem(key + "_new_")).toBe("新会话草稿");
    });

    it("确认插入期间完成同一会话的恢复，仍应追加 Skill 模板并保留原草稿", async () => {
      const { apiSendMessage } = await import("../../services/api/index.js");
      const releaseSession = await pauseSessionRestore();
      localStorage.setItem("study_ai_last_session_localhost", "session-b");
      const draftKey = "knowledge-world:chat:test-user:_:draft:session-b";
      localStorage.setItem(draftKey, "原有草稿");
      const ref = React.createRef<ChatPanelHandle>();
      render(<AppDialogHost />);
      renderChatPanel(ref);
      await waitForLoad({ waitForSession: false });
      await act(async () => { ref.current?.prefillInput("创建 Skill"); });
      await act(async () => { releaseSession(); });
      await waitForLoad();
      await act(async () => { fireEvent.click(screen.getByTestId("app-dialog-confirm")); });
      await act(async () => { vi.advanceTimersByTime(350); });
      expect(screen.getByPlaceholderText(/输入消息/)).toHaveValue("原有草稿\n\n创建 Skill");
      expect(localStorage.getItem(draftKey)).toBe("原有草稿\n\n创建 Skill");
      expect(apiSendMessage).not.toHaveBeenCalled();
    });

    it("URL 指定会话恢复期间，Skill 预填应保护目标草稿，确认后才追加", async () => {
      const { apiSendMessage } = await import("../../services/api/index.js");
      const originalUrl = window.location.href;
      const releaseSession = await pauseSessionRestore();
      try {
        window.history.replaceState(null, "", "?session=session-b");
        _resetSessionHandoff();
        localStorage.setItem("study_ai_last_session_localhost", "session-a");
        const draftKey = "knowledge-world:chat:test-user:_:draft:session-b";
        localStorage.setItem(draftKey, "草稿 B");
        const ref = React.createRef<ChatPanelHandle>();
        render(<AppDialogHost />);
        renderChatPanel(ref);
        await waitForLoad({ waitForSession: false });
        await act(async () => { ref.current?.prefillInput("创建 Skill"); });
        await act(async () => { releaseSession(); });
        await waitForLoad();
        await act(async () => { vi.advanceTimersByTime(350); });
        expect(localStorage.getItem(draftKey)).toBe("草稿 B");
        expect(screen.getByPlaceholderText(/输入消息/)).toHaveValue("草稿 B");

        await act(async () => { fireEvent.click(screen.getByTestId("app-dialog-confirm")); });
        await act(async () => { vi.advanceTimersByTime(350); });
        expect(localStorage.getItem(draftKey)).toBe("草稿 B\n\n创建 Skill");
        expect(localStorage.getItem("knowledge-world:chat:test-user:_:draft:session-a")).toBeNull();
        expect(apiSendMessage).not.toHaveBeenCalled();
      } finally {
        window.history.replaceState(null, "", originalUrl);
        _resetSessionHandoff();
      }
    });

    it("当前上下文是独立卡片，位于输入消息框上方（不与输入框同框）", async () => {
      localStorage.setItem("study_ai_last_session_localhost", "session-b");
      renderChatPanel();
      await waitForLoad();

      const card = screen.getByTestId("current-context-card");
      const composer = card.parentElement?.querySelector(".kw-composer");
      expect(card.parentElement).toHaveClass("kw-chat-input-area");
      expect(composer).not.toBeNull();
      expect(composer?.contains(card)).toBe(false);
      expect(card.nextElementSibling).toBe(composer);
    });

    it("shows the actual map selection and sends the same node ID even when it is also the current page", async () => {
      const { apiSendMessage } = await import("../../services/api/index.js");
      localStorage.setItem("study_ai_last_session_localhost", "session-b");
      renderChatPanel(undefined, {
        selectedNodeId: "relativity",
        selectedNodeLabel: "时间膨胀",
        activeTab: { id: "time-page", title: "时间膨胀", type: "page", nodeType: "page:intro", url: "/api/pages/test-user/relativity/time.html" },
      });
      await waitForLoad();
      expect(screen.getByTestId("current-context-row-node")).toHaveTextContent("时间膨胀");
      expect(screen.getByTestId("current-context-row-page")).toHaveTextContent("时间膨胀");

      await sendMessage("在当前选中节点下面建一个子节点");
      await waitFor(() => expect(apiSendMessage).toHaveBeenCalled());
      const args = vi.mocked(apiSendMessage).mock.calls.at(-1);
      expect(args?.[3]).toBe("relativity");
      expect(args?.[12]?.page?.nodeId).toBe("relativity");
    });

    it("输入框自动增高不再写死 150px 上限（高度上限交给 CSS 的 3/5 输入区规则）", async () => {
      localStorage.setItem("study_ai_last_session_localhost", "session-b");
      renderChatPanel();
      await waitForLoad();

      const textarea = screen.getByPlaceholderText(/输入消息/) as HTMLTextAreaElement;
      Object.defineProperty(textarea, "scrollHeight", { configurable: true, value: 420 });
      fireEvent.change(textarea, { target: { value: "很长很长的消息" } });
      await waitFor(() => {
        expect(textarea.style.height).toBe("420px");
      });
    });

    // -----------------------------------------------------------------------
    // 草稿覆盖竞态：挂载时 activeSessionId 为 null，恢复会话是异步的；
    // 恢复落地时不得吞掉用户已经输入的文字（用户可能在等待恢复期间就打了字）。
    // 用可控 gate 卡住「迟到的」会话恢复，使本用例确定性地复现该时序（不靠运气）。
    // -----------------------------------------------------------------------

    it("会话恢复迟到时，不得吞掉用户已输入的文字", async () => {
      const releaseSession = await pauseSessionRestore();

      localStorage.setItem("study_ai_last_session_localhost", "session-b");
      renderChatPanel();
      await waitForLoad({ waitForSession: false }); // 会话列表已就绪，而会话恢复仍被 gate 卡在途中

      const typed = "等待会话恢复期间打的字";
      const textarea = screen.getByPlaceholderText(/输入消息/) as HTMLTextAreaElement;
      fireEvent.change(textarea, { target: { value: typed } });
      expect(textarea.value).toBe(typed);

      // 放行迟到的会话恢复：草稿加载不得覆盖用户已输入的内容
      await act(async () => { releaseSession(); });
      await waitFor(() => {
        expect(
          (screen.getByPlaceholderText(/输入消息/) as HTMLTextAreaElement).value,
          "会话恢复落地时的草稿加载不得覆盖用户已输入的文字",
        ).toBe(typed);
      });
    });

    it("refreshConfig shows banner after all LLMs are deleted", async () => {
      const { apiGetConfig } = await import("../../services/api/index.js");

      // First call: LLM configured
      vi.mocked(apiGetConfig).mockResolvedValueOnce({
        _version: 4,
        privacyPolicyAccepted: false,
        active_llm: "test-llm",
        llms: { "test-llm": { protocol: "openai" as const, provider: "test", model: "test-model", base_url: "http://test" } },
      });

      localStorage.setItem("study_ai_last_session_localhost", "session-b");
      const chatPanelRef = React.createRef<ChatPanelHandle>();
      render(
        React.createElement(
          DeviceContext.Provider,
          { value: "desktop" as DeviceType },
          React.createElement(ChatPanel, { ref: chatPanelRef }),
        ),
      );
      await waitForLoad();

      // Banner should NOT be visible initially
      expect(screen.queryByText(/AI 模型未配置/)).not.toBeInTheDocument();

      // Second call: all LLMs deleted
      vi.mocked(apiGetConfig).mockResolvedValueOnce({
        _version: 4,
        privacyPolicyAccepted: false,
        active_llm: "",
        llms: {},
      });

      await act(async () => {
        chatPanelRef.current?.refreshConfig?.();
      });

      // Banner should now be visible
      await waitFor(() => {
        expect(screen.getByText(/AI 模型未配置/)).toBeInTheDocument();
      });
    });

    // -----------------------------------------------------------------------
    // B: textarea should NOT be disabled when LLM is not configured
    // The banner is shown as a warning, but the user can still type.
    // -----------------------------------------------------------------------

    it("textarea is NOT disabled when LLM is not configured", async () => {
      const { apiGetConfig } = await import("../../services/api/index.js");

      vi.mocked(apiGetConfig).mockResolvedValueOnce({
        _version: 4,
        privacyPolicyAccepted: false,
        active_llm: "",
        llms: {},
      });

      localStorage.setItem("study_ai_last_session_localhost", "session-b");
      renderChatPanel();
      await waitForLoad();

      // Banner should be visible
      await waitFor(() => {
        expect(screen.getByText(/AI 模型未配置/)).toBeInTheDocument();
      });

      // Textarea should NOT be disabled — user can still type
      const textarea = screen.getByPlaceholderText("请先配置 LLM...");
      expect(textarea).not.toBeDisabled();
    });

    // -----------------------------------------------------------------------
    // B: send button is NOT disabled by llmConfigured alone
    // When llmConfigured is false but input has text, the send button
    // should only be disabled because of empty input, not because of LLM state.
    // After fix, llmConfigured no longer factors into button disabled state.
    // -----------------------------------------------------------------------

    it("send button is NOT disabled by llmConfigured when input has text", async () => {
      const { apiGetConfig } = await import("../../services/api/index.js");

      vi.mocked(apiGetConfig).mockResolvedValueOnce({
        _version: 4,
        privacyPolicyAccepted: false,
        active_llm: "",
        llms: {},
      });

      localStorage.setItem("study_ai_last_session_localhost", "session-b");
      renderChatPanel();
      await waitForLoad();

      // Banner should be visible
      await waitFor(() => {
        expect(screen.getByText(/AI 模型未配置/)).toBeInTheDocument();
      });

      // Type some text into the textarea
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      const textarea = screen.getByPlaceholderText("请先配置 LLM...");
      await user.type(textarea, "hello");

      // Find the send button (arrow icon button, not the stop button)
      const sendButton = screen.getByTestId("chat-send-btn");
      expect(sendButton).toBeTruthy();
      expect(sendButton).not.toBeDisabled();
    });
  });

  // ===========================================================================
  // setAllMessages callbacks handle empty message array safely
  //
  // When the user switches to a different session while streaming, allMessages
  // can become []. If a callback then runs setAllMessages(prev => ...) and
  // accesses prev[prev.length - 1].role without a guard, it would crash with
  // "Cannot read properties of undefined (reading 'role')".
  //
  // All setAllMessages callbacks now use optional chaining (last?.role) to
  // safely handle empty arrays.
  // ===========================================================================

  describe("setAllMessages callbacks handle empty message array safely", () => {
    // -----------------------------------------------------------------------
    // 1. handleStop on empty allMessages does not crash
    //
    // If the user clicks "stop" while in an empty session but abortRef
    // is still set from a previous stream, handleStop would also crash.
    // -----------------------------------------------------------------------

    it("handleStop does not crash when allMessages is empty after session switch", async () => {
      localStorage.setItem("study_ai_last_session_localhost", "session-a");
      renderChatPanel();
      await waitForLoad();

      // Start streaming
      await sendMessage("hello");
      await waitFor(() => {
        expect(capturedCallbacks).not.toBeNull();
      });

      // Switch to session-b (empty messages)
      await switchToSessionB();

      // Click the stop button — handleStop runs setAllMessages on []
      const stopButton = screen.queryByTitle("停止生成");
      if (stopButton) {
        const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
        await act(async () => {
          await user.click(stopButton);
        });
      }

      // Component should survive without TypeError
      const textarea = screen.getByPlaceholderText(/输入消息|AI正在回复/);
      expect(textarea).toBeInTheDocument();
    });

    // -----------------------------------------------------------------------
    // 2. onChunk on empty allMessages (defense-in-depth)
    //
    // The isStillStreamingSession guard should discard this, but if the
    // guard were absent or the ref update were delayed, the callback
    // would crash on []. This test verifies defense-in-depth.
    // -----------------------------------------------------------------------

    it("onChunk does not crash when allMessages becomes empty mid-stream", async () => {
      localStorage.setItem("study_ai_last_session_localhost", "session-a");
      renderChatPanel();
      await waitForLoad();

      await sendMessage("hello");
      await waitFor(() => {
        expect(capturedCallbacks).not.toBeNull();
      });
      const callbacks = getCallbacks();

      // Switch to session-b (empty messages)
      await switchToSessionB();

      // Fire onChunk — guard should discard it, but defense-in-depth
      act(() => { callbacks.onChunk("should-not-crash"); });

      const textarea = screen.getByPlaceholderText(/输入消息|AI正在回复/);
      expect(textarea).toBeInTheDocument();
    });

    // -----------------------------------------------------------------------
    // 3. onToolCallStart on empty allMessages (defense-in-depth)
    // -----------------------------------------------------------------------

    it("onToolCallStart does not crash when allMessages is empty", async () => {
      localStorage.setItem("study_ai_last_session_localhost", "session-a");
      renderChatPanel();
      await waitForLoad();

      await sendMessage("hello");
      await waitFor(() => {
        expect(capturedCallbacks).not.toBeNull();
      });
      const callbacks = getCallbacks();

      await switchToSessionB();

      act(() => {
        callbacks.onToolCallStart?.({
          tool_name: "edit_node",
          args: {},
          call_id: "tool-1",
        });
      });

      const textarea = screen.getByPlaceholderText(/输入消息|AI正在回复/);
      expect(textarea).toBeInTheDocument();
    });

    // -----------------------------------------------------------------------
    // 5. onToolCallEnd on empty allMessages (defense-in-depth)
    // -----------------------------------------------------------------------

    it("onToolCallEnd does not crash when allMessages is empty", async () => {
      localStorage.setItem("study_ai_last_session_localhost", "session-a");
      renderChatPanel();
      await waitForLoad();

      await sendMessage("hello");
      await waitFor(() => {
        expect(capturedCallbacks).not.toBeNull();
      });
      const callbacks = getCallbacks();

      await switchToSessionB();

      act(() => {
        callbacks.onToolCallEnd?.({
          call_id: "tool-1",
          result: {
            tool_name: "edit_node",
            args: {},
            result: "success",
            display: "Node updated",
          },
        });
      });

      const textarea = screen.getByPlaceholderText(/输入消息|AI正在回复/);
      expect(textarea).toBeInTheDocument();
    });

    // -----------------------------------------------------------------------
    // 6. onDone with error on empty allMessages (defense-in-depth)
    // -----------------------------------------------------------------------

    it("onDone with error does not crash when allMessages is empty", async () => {
      localStorage.setItem("study_ai_last_session_localhost", "session-a");
      renderChatPanel();
      await waitForLoad();

      await sendMessage("hello");
      await waitFor(() => {
        expect(capturedCallbacks).not.toBeNull();
      });
      const callbacks = getCallbacks();

      await switchToSessionB();

      await act(async () => {
        callbacks.onDone({ error: true });
      });

      const textarea = screen.getByPlaceholderText(/输入消息|AI正在回复/);
      expect(textarea).toBeInTheDocument();
    });

    // -----------------------------------------------------------------------
    // 7. onError on empty allMessages (defense-in-depth)
    // -----------------------------------------------------------------------

    it("onError does not crash when allMessages is empty after session switch", async () => {
      localStorage.setItem("study_ai_last_session_localhost", "session-a");
      renderChatPanel();
      await waitForLoad();

      await sendMessage("hello");
      await waitFor(() => {
        expect(capturedCallbacks).not.toBeNull();
      });
      const callbacks = getCallbacks();

      await switchToSessionB();

      act(() => { callbacks.onError("test error", "unknown"); });

      const textarea = screen.getByPlaceholderText(/输入消息|AI正在回复/);
      expect(textarea).toBeInTheDocument();
    });
  });

  // ===========================================================================
  // Chat guidance word tests
  // ===========================================================================

  describe("chat guidance words", () => {
    // Helper: render a blank session (session-b has no messages)
    async function renderBlankSession() {
      localStorage.setItem("study_ai_last_session_localhost", "session-b");
      renderChatPanel();
      await waitForLoad();
    }

    // -----------------------------------------------------------------------
    // 1. Blank session: 2-second timer then request guidance
    // -----------------------------------------------------------------------

    // Bug1: SESSION_GUIDANCE_ENABLED=false — 空白 Session 不再请求 guidance
    // 恢复 true 时此用例需改回"2s 后请求"的原期望（见 plan/tmp 恢复跟踪）。
    it("does not request guidance in blank session while disabled", async () => {
      const { apiGetGuidance } = await import("../../services/api/index.js");
      await renderBlankSession();

      // Before 2s: should not have called apiGetGuidance
      expect(apiGetGuidance).not.toHaveBeenCalled();

      // Advance time by 2s — 禁用后仍不应请求
      await act(async () => {
        vi.advanceTimersByTime(2000);
      });

      await act(async () => {
        vi.advanceTimersByTime(3000);
      });
      expect(apiGetGuidance).not.toHaveBeenCalled();
    });

    // -----------------------------------------------------------------------
    // 2. Blank session: typing within 2s cancels timer
    // -----------------------------------------------------------------------

    it("does not request guidance when user starts typing within 2s", async () => {
      const { apiGetGuidance } = await import("../../services/api/index.js");
      await renderBlankSession();

      // The blank session useEffect fires a 2s timer immediately.
      // We need to type BEFORE the 2s timer fires.
      // Advance just a tiny bit to let React settle
      await act(async () => {
        vi.advanceTimersByTime(100);
      });

      // Clear any call that might have already happened
      vi.mocked(apiGetGuidance).mockClear();

      // Type something — the input change should cancel the pending timer
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      const textarea = screen.getByPlaceholderText(/输入消息/);
      await user.type(textarea, "h");

      // Advance past 2s
      await act(async () => {
        vi.advanceTimersByTime(3000);
      });

      // After typing, the timer should have been cancelled — no NEW calls
      expect(apiGetGuidance).not.toHaveBeenCalled();
    });

    // -----------------------------------------------------------------------
    // 3. onChatGuidance callback sets guidance words
    // -----------------------------------------------------------------------

    it("receives guidance words via onChatGuidance callback", async () => {
      await renderBlankSession();

      // Send a message to start streaming
      await sendMessage("hello");

      await waitFor(() => {
        expect(capturedCallbacks).not.toBeNull();
      });

      const callbacks = getCallbacks();

      // Simulate receiving guidance words
      await act(async () => {
        callbacks.onChatGuidance?.([
          { text: "有啥用？", message: "这个知识有什么用？" },
          { text: "出个题", message: "给我出一道题" },
        ]);
      });

      // Bug1: 已禁用 — chips 永不出现
      await act(async () => {
        callbacks.onDone({});
      });

      expect(screen.queryByText("有啥用？")).not.toBeInTheDocument();
      expect(screen.queryByText("出个题")).not.toBeInTheDocument();
    });

    // -----------------------------------------------------------------------
    // 4. Sending a message clears guidance words
    // -----------------------------------------------------------------------

    it("clears guidance words when user sends a message", async () => {
      await renderBlankSession();

      // Send a message to start streaming
      await sendMessage("hello");

      await waitFor(() => {
        expect(capturedCallbacks).not.toBeNull();
      });

      const callbacks = getCallbacks();

      // Receive guidance words
      await act(async () => {
        callbacks.onChatGuidance?.([
          { text: "试试看", message: "试试看怎么做" },
        ]);
      });

      // End streaming
      await act(async () => {
        callbacks.onDone({});
      });

      // Bug1: 已禁用 — chip 永不出现
      expect(screen.queryByText("试试看")).not.toBeInTheDocument();

      // Now send another message — chips 依然不应出现
      // Note: apiSendMessage mock creates a new capturedCallbacks
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      const textarea = screen.getByPlaceholderText(/输入消息/);
      await user.type(textarea, "new message");
      await user.keyboard("{Enter}");

      // Chips should be cleared
      await waitFor(() => {
        expect(screen.queryByText("试试看")).not.toBeInTheDocument();
      });
    });

    // -----------------------------------------------------------------------
    // 5. Chip click sends the message
    // -----------------------------------------------------------------------

    it("sends message when guidance chip is clicked", async () => {
      const { apiSendMessage } = await import("../../services/api/index.js");
      await renderBlankSession();

      // Start streaming to get callbacks
      await sendMessage("hello");

      await waitFor(() => {
        expect(capturedCallbacks).not.toBeNull();
      });

      const callbacks = getCallbacks();

      // Receive and display guidance
      await act(async () => {
        callbacks.onChatGuidance?.([
          { text: "有啥用？", message: "这个知识有什么用？" },
        ]);
      });
      await act(async () => {
        callbacks.onDone({});
      });

      // Bug1: 已禁用 — chip 永不出现，点击路径不可达
      expect(screen.queryByText("有啥用？")).not.toBeInTheDocument();

      // apiSendMessage 不应因 chips 被调用（只有用户手动发送的那一次）
      const chipCalls = vi.mocked(apiSendMessage).mock.calls.filter((c) => c[1] === "这个知识有什么用？");
      expect(chipCalls.length).toBe(0);
    });

    // -----------------------------------------------------------------------
    // 6. Switching sessions clears guidance words
    // -----------------------------------------------------------------------

    it("clears guidance words when switching sessions", async () => {
      // Start in session-a (has messages)
      localStorage.setItem("study_ai_last_session_localhost", "session-a");
      renderChatPanel();
      await waitForLoad();

      // Send a message to get callbacks
      await sendMessage("hello");

      await waitFor(() => {
        expect(capturedCallbacks).not.toBeNull();
      });

      const callbacks = getCallbacks();

      // Receive guidance
      await act(async () => {
        callbacks.onChatGuidance?.([
          { text: "试试", message: "试试看" },
        ]);
      });
      await act(async () => {
        callbacks.onDone({});
      });

      // Bug1: 已禁用 — chips 永不出现
      await act(async () => {
        vi.advanceTimersByTime(100);
      });
      expect(screen.queryByText("试试")).not.toBeInTheDocument();

      // Clear the mock so we can check for new calls
      vi.mocked(await import("../../services/api/index.js")).apiGetGuidance?.mockClear?.();

      // Switch to session-b (which has NO messages — blank session)
      // This will change allMessages to empty, which triggers the guidance useEffect
      // The previous guidanceWords should be cleared (blank session takes over)
      capturedSessionListProps!.onSessionSelect!("session-b");

      await act(async () => {
        vi.advanceTimersByTime(100);
      });

      // The "试试" chip from session-a should be gone
      // because switching sessions resets guidance state
      // (session-b is blank, so a new timer starts, but the old chips are cleared)
      await waitFor(() => {
        expect(screen.queryByText("试试")).not.toBeInTheDocument();
      }, { timeout: 5000 });
    });

    // -----------------------------------------------------------------------
    // 7. Streaming state prevents guidance timer
    // -----------------------------------------------------------------------

    it("does not trigger blank session guidance while streaming", async () => {
      const { apiGetGuidance } = await import("../../services/api/index.js");
      await renderBlankSession();

      // Clear any initial calls from the blank session timer
      vi.mocked(apiGetGuidance).mockClear();

      // Start a message (which triggers streaming)
      await sendMessage("hello");

      await waitFor(() => {
        expect(capturedCallbacks).not.toBeNull();
      });

      // Advance past 2s while streaming
      await act(async () => {
        vi.advanceTimersByTime(5000);
      });

      // apiGetGuidance should NOT have been called during streaming
      expect(apiGetGuidance).not.toHaveBeenCalled();
    });
  });

  // ===========================================================================
  // Draft and in-flight messages preserved across component remount
  // ===========================================================================

  describe("draft and in-flight messages preserved across remount", () => {
    // -----------------------------------------------------------------------
    // 1. Draft message preserved when ChatPanel remounts
    // -----------------------------------------------------------------------

    it("preserves draft message when ChatPanel unmounts and remounts", async () => {
      localStorage.setItem("study_ai_last_session_localhost", "session-a");
      const { unmount } = renderChatPanel();
      await waitForLoad();

      // Type a draft message
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      const textarea = screen.getByPlaceholderText(/输入消息/);

      // Ensure textarea is focused before typing to avoid losing the first character
      // to React re-render during async config/guidance loading.
      await user.click(textarea);
      await act(async () => { vi.advanceTimersByTime(0); });

      await user.type(textarea, "未发送的草稿");

      // Verify the draft is in the textarea
      expect(textarea).toHaveValue("未发送的草稿");

      // Unmount the ChatPanel (simulating what happens when the desktop
      // panel is collapsed or when the device switches from desktop to mobile)
      unmount();

      // Remount a new ChatPanel instance (simulating panel re-expand or device switch)
      renderChatPanel();

      // The draft should be restored from remount cache or localStorage
      await waitForLoad();

      const newTextarea = screen.getByPlaceholderText(/输入消息/) as HTMLTextAreaElement;
      expect(newTextarea).toHaveValue("未发送的草稿");
    });

    // -----------------------------------------------------------------------
    // 2. In-flight user message preserved when ChatPanel remounts
    // -----------------------------------------------------------------------

    it("preserves in-flight user message when ChatPanel remounts during streaming", async () => {
      localStorage.setItem("study_ai_last_session_localhost", "session-a");
      const { unmount } = renderChatPanel();
      await waitForLoad();

      // Send a message
      await sendMessage("hello world");

      await waitFor(() => {
        expect(capturedCallbacks).not.toBeNull();
      });

      // The user message should be visible
      expect(screen.getByText("hello world")).toBeInTheDocument();

      // The streaming indicator should be present (assistant message in progress)
      expect(screen.getByText(/AI正在回复/)).toBeInTheDocument();

      // Unmount while streaming
      unmount();

      // Remount
      renderChatPanel();
      await waitForLoad();

      // The user message should be restored from remount cache
      expect(screen.getByText("hello world")).toBeInTheDocument();
    });

    // -----------------------------------------------------------------------
    // 3. Streaming state preserved when ChatPanel remounts
    // -----------------------------------------------------------------------

    it("preserves streaming state when ChatPanel remounts during streaming", async () => {
      localStorage.setItem("study_ai_last_session_localhost", "session-a");
      const { unmount } = renderChatPanel();
      await waitForLoad();

      // Send a message to start streaming
      await sendMessage("streaming test");

      await waitFor(() => {
        expect(capturedCallbacks).not.toBeNull();
      });

      // Verify streaming indicator is showing
      expect(screen.getByText(/AI正在回复/)).toBeInTheDocument();

      // Unmount while streaming
      unmount();

      // Remount
      renderChatPanel();
      await waitForLoad();

      // The user message should be restored from remount cache
      expect(screen.getByText("streaming test")).toBeInTheDocument();

      // Streaming state should be restored (showing "重新连接中..." since SSE was lost)
      expect(screen.getByText(/重新连接中|AI正在回复/)).toBeInTheDocument();
    });

    // -----------------------------------------------------------------------
    // 4. After page refresh during streaming, user message is visible and
    //    frontend polls for the assistant response
    //    (simulates: browser tab dragged to new window → full page reload)
    // -----------------------------------------------------------------------

    it("shows user message and polls for response after page refresh during streaming", async () => {
      // Simulate: user sent a message, backend saved it but hasn't finished
      // processing the assistant reply yet. The frontend page refreshes
      // (e.g., browser tab dragged to new window), losing all in-memory state.
      // On reload, apiGetSession returns the session with the user message
      // but no assistant reply yet.

      const { apiGetSession } = await import("../../services/api/index.js");

      // Set up: session-a has the user message saved (backend already persisted it)
      // but no assistant reply yet (streaming still in progress on backend)
      vi.mocked(apiGetSession).mockImplementation((_userId, sessionId) => {
        if (sessionId === "session-a") {
          return Promise.resolve({
            session: {
              id: "session-a",
              title: "Session A",
              created_at: "2026-01-01T00:00:00Z",
              messages: [
                { role: "user" as const, content: "hello A", ts: "2026-01-01T00:00:00Z" },
                { role: "user" as const, content: "pending reply", ts: "2026-01-01T00:01:00Z" },
              ],
            },
          });
        }
        return Promise.resolve({ session: null });
      });

      localStorage.setItem("study_ai_last_session_localhost", "session-a");
      renderChatPanel();
      await waitForLoad();

      // The user message should be visible (loaded from backend)
      expect(screen.getByText("pending reply")).toBeInTheDocument();

      // The frontend should detect that the last message is from the user
      // (no assistant reply) and show a waiting/polling indicator
      expect(screen.getByText(/等待AI回复|重新连接中/)).toBeInTheDocument();
    });

    // -----------------------------------------------------------------------
    // 5. Polling stops when assistant reply has content (not empty)
    //    Potential issue: startPollingForAssistantReply checks
    //    `lastMsg.content` — if assistant reply has empty content
    //    (e.g., only tool_results, no text), polling would never stop.
    //    Verify: polling correctly detects an assistant message with
    //    non-empty content and stops.
    // -----------------------------------------------------------------------

    it("polling stops when assistant reply has non-empty content", async () => {
      const { apiGetSession } = await import("../../services/api/index.js");

      // First call: last message is user → triggers polling
      let callCount = 0;
      vi.mocked(apiGetSession).mockImplementation((_userId, sessionId) => {
        callCount++;
        if (sessionId === "session-a") {
          if (callCount === 1) {
            // Initial load: only user message
            return Promise.resolve({
              session: {
                id: "session-a",
                title: "Session A",
                created_at: "2026-01-01T00:00:00Z",
                messages: [
                  { role: "user" as const, content: "hello", ts: "2026-01-01T00:00:00Z" },
                  { role: "user" as const, content: "streaming msg", ts: "2026-01-01T00:01:00Z" },
                ],
              },
            });
          }
          // Subsequent poll calls: assistant reply now present
          return Promise.resolve({
            session: {
              id: "session-a",
              title: "Session A",
              created_at: "2026-01-01T00:00:00Z",
              messages: [
                { role: "user" as const, content: "hello", ts: "2026-01-01T00:00:00Z" },
                { role: "user" as const, content: "streaming msg", ts: "2026-01-01T00:01:00Z" },
                { role: "assistant" as const, content: "AI reply here", ts: "2026-01-01T00:02:00Z" },
              ],
            },
          });
        }
        return Promise.resolve({ session: null });
      });

      localStorage.setItem("study_ai_last_session_localhost", "session-a");
      renderChatPanel();
      await waitForLoad();

      // Should show polling indicator
      expect(screen.getByText(/等待AI回复/)).toBeInTheDocument();

      // Advance time past the poll delay (1500ms + network)
      await act(async () => {
        vi.advanceTimersByTime(2000);
      });

      // After polling finds assistant reply, streaming should be cleared
      await waitFor(() => {
        expect(screen.queryByText(/等待AI回复|重新连接中|AI正在回复/)).not.toBeInTheDocument();
      });

      // Verify polling stopped — no more calls after the successful one
      // The initial loadSession call (call 1) + the first poll call (call 2)
      // should be the only calls; no further polling
      const finalCallCount = callCount;
      await act(async () => {
        vi.advanceTimersByTime(5000);
      });
      // Call count should not have increased after the poll found the reply
      expect(callCount).toBe(finalCallCount);
    });

    // -----------------------------------------------------------------------
    // 6. Polling stops when assistant reply has empty content
    //    Edge case: assistant message with content="" (e.g., only tool_results).
    //    Previously, `lastMsg.content` was falsy for empty string, so
    //    polling would never stop. Fixed: check `lastMsg.role === "assistant"`
    //    regardless of content — presence of assistant message means backend
    //    has finished processing.
    // -----------------------------------------------------------------------

    it("polling stops when assistant reply has empty content string", async () => {
      const { apiGetSession } = await import("../../services/api/index.js");

      let callCount = 0;
      vi.mocked(apiGetSession).mockImplementation((_userId, sessionId) => {
        callCount++;
        if (sessionId === "session-a") {
          if (callCount === 1) {
            return Promise.resolve({
              session: {
                id: "session-a",
                title: "Session A",
                created_at: "2026-01-01T00:00:00Z",
                messages: [
                  { role: "user" as const, content: "hello", ts: "2026-01-01T00:00:00Z" },
                  { role: "user" as const, content: "streaming msg", ts: "2026-01-01T00:01:00Z" },
                ],
              },
            });
          }
          // Backend now has assistant message with EMPTY content
          // (e.g., tool-only response where text content is "")
          return Promise.resolve({
            session: {
              id: "session-a",
              title: "Session A",
              created_at: "2026-01-01T00:00:00Z",
              messages: [
                { role: "user" as const, content: "hello", ts: "2026-01-01T00:00:00Z" },
                { role: "user" as const, content: "streaming msg", ts: "2026-01-01T00:01:00Z" },
                { role: "assistant" as const, content: "", ts: "2026-01-01T00:02:00Z" },
              ],
            },
          });
        }
        return Promise.resolve({ session: null });
      });

      localStorage.setItem("study_ai_last_session_localhost", "session-a");
      renderChatPanel();
      await waitForLoad();

      expect(screen.getByText(/等待AI回复/)).toBeInTheDocument();

      // Advance time for poll to run
      await act(async () => {
        vi.advanceTimersByTime(2000);
      });

      // After polling finds assistant reply (even with empty content),
      // streaming should be cleared and polling should stop
      await waitFor(() => {
        expect(screen.queryByText(/等待AI回复|重新连接中|AI正在回复/)).not.toBeInTheDocument();
      });

      // Verify polling stopped — no more calls after the successful one
      const finalCallCount = callCount;
      await act(async () => {
        vi.advanceTimersByTime(5000);
      });
      // Call count should not have increased after the poll found the reply
      expect(callCount).toBe(finalCallCount);
    });

    // -----------------------------------------------------------------------
    // 7. Normal session with last user message does NOT trigger polling
    //    Potential issue: loadSession triggers polling whenever
    //    `lastMsg?.role === "user"`, but a user might have just sent a
    //    message that the backend hasn't processed yet NOT because of
    //    streaming interruption, but because the backend crashed.
    //    Or more commonly: a session that naturally ends with a user
    //    message (e.g., assistant had an error and only the user message
    //    was saved). Polling would run forever in that case.
    //    Verify: a session with a trailing user message triggers polling.
    //    This is actually expected behavior (the polling will eventually
    //    give up if the backend truly never responds), but we should
    //    confirm it starts correctly.
    // -----------------------------------------------------------------------

    it("session ending with user message triggers polling (expected behavior)", async () => {
      const { apiGetSession } = await import("../../services/api/index.js");

      // Session where backend only saved user message (agent-flow early save)
      vi.mocked(apiGetSession).mockImplementation((_userId, sessionId) => {
        if (sessionId === "session-a") {
          return Promise.resolve({
            session: {
              id: "session-a",
              title: "Session A",
              created_at: "2026-01-01T00:00:00Z",
              messages: [
                { role: "user" as const, content: "hello A", ts: "2026-01-01T00:00:00Z" },
                { role: "assistant" as const, content: "hi from AI", ts: "2026-01-01T00:00:01Z" },
                { role: "user" as const, content: "second question", ts: "2026-01-01T00:01:00Z" },
              ],
            },
          });
        }
        return Promise.resolve({ session: null });
      });

      localStorage.setItem("study_ai_last_session_localhost", "session-a");
      renderChatPanel();
      await waitForLoad();

      // The session ends with a user message, so polling should start
      expect(screen.getByText(/等待AI回复/)).toBeInTheDocument();
    });

    // -----------------------------------------------------------------------
    // 8. Polling is cancelled when streaming is stopped
    //    When polling is active (streaming=true), sendMessage is blocked
    //    by the `if (!text || streaming) return;` guard. The user must
    //    first stop streaming, which cancels polling. Then they can send.
    //    Verify: stopping streaming cancels the polling.
    // -----------------------------------------------------------------------

    it("polling is cancelled when streaming is stopped", async () => {
      const { apiGetSession } = await import("../../services/api/index.js");

      let getSessionCallCount = 0;
      vi.mocked(apiGetSession).mockImplementation((_userId, sessionId) => {
        getSessionCallCount++;
        if (sessionId === "session-a") {
          return Promise.resolve({
            session: {
              id: "session-a",
              title: "Session A",
              created_at: "2026-01-01T00:00:00Z",
              messages: [
                { role: "user" as const, content: "hello A", ts: "2026-01-01T00:00:00Z" },
                { role: "user" as const, content: "pending", ts: "2026-01-01T00:01:00Z" },
              ],
            },
          });
        }
        return Promise.resolve({ session: null });
      });

      localStorage.setItem("study_ai_last_session_localhost", "session-a");
      renderChatPanel();
      await waitForLoad();

      // Polling should have started
      expect(screen.getByText(/等待AI回复/)).toBeInTheDocument();

      // Click the stop button to stop streaming
      const stopButton = screen.getByTitle("停止生成");
      await act(async () => {
        stopButton.click();
      });

      // Streaming should be cleared
      await waitFor(() => {
        expect(screen.queryByText(/等待AI回复|AI正在回复/)).not.toBeInTheDocument();
      });

      // Advance past the polling delay — no more getSession calls
      // because polling was cancelled when streaming was stopped
      const callCountAfterStop = getSessionCallCount;
      await act(async () => {
        vi.advanceTimersByTime(5000);
      });
      // Call count should not have increased further (polling was cancelled)
      expect(getSessionCallCount).toBe(callCountAfterStop);
    });

    // -----------------------------------------------------------------------
    // 9. Polling is cancelled when user switches to a different session
    // -----------------------------------------------------------------------

    it("polling is cancelled when user switches to a different session", async () => {
      const { apiGetSession } = await import("../../services/api/index.js");

      let getSessionCallCount = 0;
      vi.mocked(apiGetSession).mockImplementation((_userId, sessionId) => {
        getSessionCallCount++;
        if (sessionId === "session-a") {
          return Promise.resolve({
            session: {
              id: "session-a",
              title: "Session A",
              created_at: "2026-01-01T00:00:00Z",
              messages: [
                { role: "user" as const, content: "hello A", ts: "2026-01-01T00:00:00Z" },
                { role: "user" as const, content: "pending", ts: "2026-01-01T00:01:00Z" },
              ],
            },
          });
        }
        if (sessionId === "session-b") {
          return Promise.resolve({
            session: {
              id: "session-b",
              title: "Session B",
              created_at: "2026-01-02T00:00:00Z",
              messages: [],
            },
          });
        }
        return Promise.resolve({ session: null });
      });

      localStorage.setItem("study_ai_last_session_localhost", "session-a");
      renderChatPanel();
      await waitForLoad();

      // Polling should have started for session-a
      expect(screen.getByText(/等待AI回复/)).toBeInTheDocument();

      // Switch to session-b — this should cancel the polling for session-a
      await act(async () => {
        capturedSessionListProps!.onSessionSelect!("session-b");
      });
      await act(async () => {
        vi.advanceTimersByTime(100);
      });

      // Advance past the polling delay — no more getSession calls for session-a
      const callCountAfterSwitch = getSessionCallCount;
      await act(async () => {
        vi.advanceTimersByTime(5000);
      });
      expect(getSessionCallCount).toBe(callCountAfterSwitch);
    });

    // -----------------------------------------------------------------------
    // 10. Polling gives up after MAX_POLL_ATTEMPTS
    //     When backend saved user message but agent-flow exits early
    //     (e.g., LLM config parse failure, missing API key), no assistant
    //     reply will ever appear. Polling must eventually stop instead of
    //     spinning forever. No local timeout decoration is appended — the
    //     session file is the truth (multi-page consistency D7); the abort
    //     channel persists interrupted/error status server-side.
    // -----------------------------------------------------------------------

    it("polling gives up after max attempts and stops without a local timeout decoration", async () => {
      const { apiGetSession } = await import("../../services/api/index.js");

      // Backend always returns only user message — no assistant reply ever
      vi.mocked(apiGetSession).mockImplementation((_userId, sessionId) => {
        if (sessionId === "session-a") {
          return Promise.resolve({
            session: {
              id: "session-a",
              title: "Session A",
              created_at: "2026-01-01T00:00:00Z",
              messages: [
                { role: "user" as const, content: "hello A", ts: "2026-01-01T00:00:00Z" },
                { role: "user" as const, content: "pending", ts: "2026-01-01T00:01:00Z" },
              ],
            },
          });
        }
        return Promise.resolve({ session: null });
      });

      localStorage.setItem("study_ai_last_session_localhost", "session-a");
      renderChatPanel();
      await waitForLoad();

      // Polling should have started
      expect(screen.getByText(/等待AI回复/)).toBeInTheDocument();

      // Advance time in steps to let all 30 poll iterations complete.
      // Each iteration: 2s poll interval + async resolution.
      // We advance 3s per step to cover the 2s interval + async resolution.
      for (let i = 0; i < 35; i++) {
        await act(async () => {
          vi.advanceTimersByTime(3000);
        });
      }

      // Polling should have stopped — streaming indicator gone
      await waitFor(() => {
        expect(screen.queryByText(/等待AI回复\.\.\./)).not.toBeInTheDocument();
      }, { timeout: 3000 });

      // No local timeout decoration is appended (session file is the truth —
      // D7 removed the local *pollTimeout* text mutation).
      expect(screen.queryByText(/等待AI回复超时/)).not.toBeInTheDocument();
    });

    // -----------------------------------------------------------------------
    // 11. Polling recovery calls onMapUpdate after backend completes
    //     When SSE is interrupted (backend killed/restarted), the frontend
    //     falls back to polling. When polling detects the assistant reply,
    //     it must call onMapUpdate() so the knowledge map refreshes — the
    //     backend may have executed map-modifying tools (create_node, etc.)
    //     while the SSE was down.
    // -----------------------------------------------------------------------

    it("polling recovery calls onMapUpdate after backend completes", async () => {
      const { apiGetSession } = await import("../../services/api/index.js");
      const onMapUpdate = vi.fn();

      // Simulate: backend already finished, session has user + assistant messages
      let callCount = 0;
      vi.mocked(apiGetSession).mockImplementation((_userId, sessionId) => {
        callCount++;
        if (sessionId === "session-a") {
          // Initial load: only user message (SSE was interrupted before assistant arrived)
          if (callCount === 1) {
            return Promise.resolve({
              session: {
                id: "session-a",
                title: "Session A",
                created_at: "2026-01-01T00:00:00Z",
                messages: [
                  { role: "user" as const, content: "创建一个函数节点", ts: "2026-01-01T00:00:00Z" },
                  { role: "user" as const, content: "创建一个节点 函数", ts: "2026-01-01T00:01:00Z" },
                ],
              },
            });
          }
          // Poll finds assistant reply (backend completed while SSE was down)
          return Promise.resolve({
            session: {
              id: "session-a",
              title: "Session A",
              created_at: "2026-01-01T00:00:00Z",
              messages: [
                { role: "user" as const, content: "创建一个函数节点", ts: "2026-01-01T00:00:00Z" },
                { role: "assistant" as const, content: "已创建函数节点和介绍页面", ts: "2026-01-01T00:02:00Z" },
                { role: "user" as const, content: "创建一个节点 函数", ts: "2026-01-01T00:03:00Z" },
                { role: "assistant" as const, content: "好的！已创建函数节点和介绍页面🎉", ts: "2026-01-01T00:04:00Z" },
              ],
            },
          });
        }
        return Promise.resolve({ session: null });
      });

      localStorage.setItem("study_ai_last_session_localhost", "session-a");
      render(
        React.createElement(
          DeviceContext.Provider,
          { value: "desktop" as DeviceType },
          React.createElement(ChatPanel, { onMapUpdate }),
        ),
      );
      await waitForLoad();

      // Polling should have started (last message is user)
      expect(screen.getByText(/等待AI回复/)).toBeInTheDocument();

      // Advance time for the poll to run (1500ms initial delay + network)
      await act(async () => {
        vi.advanceTimersByTime(3000);
      });

      // After polling finds assistant reply, streaming should be cleared
      await waitFor(() => {
        expect(screen.queryByText(/等待AI回复|重新连接中|AI正在回复/)).not.toBeInTheDocument();
      });

      // After polling finds the assistant reply, onMapUpdate should be called
      // because the backend may have modified the map (e.g., create_node)
      // while the SSE connection was interrupted.
      expect(onMapUpdate).toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // Terminal state guarantee tests (BUG-1, BUG-2, BUG-3 fixes)
  // ---------------------------------------------------------------------------

  describe("terminal state guarantees (completeCurrentMessage)", () => {
    // BUG-1 fix: onError must refresh the map
    it("onError calls onMapUpdate — backend may have modified map before error", async () => {
      const onMapUpdate = vi.fn();
      localStorage.setItem("study_ai_last_session_localhost", "session-a");
      render(
        React.createElement(
          DeviceContext.Provider,
          { value: "desktop" as DeviceType },
          React.createElement(ChatPanel, { onMapUpdate }),
        ),
      );
      await waitForLoad();

      // Send a message to start streaming
      await sendMessage("create a node");

      await waitFor(() => {
        expect(capturedCallbacks).not.toBeNull();
      });

      const callbacks = getCallbacks();

      // Simulate a create_node tool call completing before the error
      await act(async () => {
        callbacks.onToolCallStart?.({
          tool_name: "create_node",
          args: { node_id: "test-node", parent_id: "root" },
          call_id: "tool-create",
        });
      });

      await act(async () => {
        callbacks.onToolCallEnd?.({
          call_id: "tool-create",
          result: {
            tool_name: "create_node",
            args: { node_id: "test-node", parent_id: "root" },
            result: "success",
            display: "Created test-node",
          },
        });
      });

      // Simulate an error — before the fix, onMapUpdate was NOT called
      await act(async () => {
        callbacks.onError("API key invalid", "auth_error");
      });

      // After fix: onMapUpdate MUST be called because the backend may have
      // already executed map-modifying tools before the error occurred.
      expect(onMapUpdate).toHaveBeenCalled();
    });

    // BUG-2 fix: handleStop must refresh the map
    it("handleStop calls onMapUpdate — backend may have modified map before stop", async () => {
      const onMapUpdate = vi.fn();
      localStorage.setItem("study_ai_last_session_localhost", "session-a");
      render(
        React.createElement(
          DeviceContext.Provider,
          { value: "desktop" as DeviceType },
          React.createElement(ChatPanel, { onMapUpdate }),
        ),
      );
      await waitForLoad();

      // Send a message to start streaming
      await sendMessage("create a node");

      await waitFor(() => {
        expect(capturedCallbacks).not.toBeNull();
      });

      const callbacks = getCallbacks();

      // Simulate a create_node tool call completing before the user stops
      await act(async () => {
        callbacks.onToolCallStart?.({
          tool_name: "create_node",
          args: { node_id: "test-node", parent_id: "root" },
          call_id: "tool-create",
        });
      });

      await act(async () => {
        callbacks.onToolCallEnd?.({
          call_id: "tool-create",
          result: {
            tool_name: "create_node",
            args: { node_id: "test-node", parent_id: "root" },
            result: "success",
            display: "Created test-node",
          },
        });
      });

      // User clicks stop — before the fix, onMapUpdate was NOT called
      const stopButton = screen.getByTitle("停止生成");
      await act(async () => {
        stopButton.click();
      });

      // After fix: onMapUpdate MUST be called because the backend may have
      // already executed map-modifying tools before the user clicked stop.
      expect(onMapUpdate).toHaveBeenCalled();
    });

    // BUG-3 fix: apiSendMessage fetch error must end streaming + refresh map
    it("fetch error ends streaming and refreshes map", async () => {
      const { apiSendMessage } = await import("../../services/api/index.js");
      const onMapUpdate = vi.fn();
      localStorage.setItem("study_ai_last_session_localhost", "session-a");

      // Make apiSendMessage throw (simulating network failure)
      vi.mocked(apiSendMessage).mockRejectedValueOnce(new TypeError("Failed to fetch"));

      render(
        React.createElement(
          DeviceContext.Provider,
          { value: "desktop" as DeviceType },
          React.createElement(ChatPanel, { onMapUpdate }),
        ),
      );
      await waitForLoad();

      // Send a message — it will fail at the fetch level
      await sendMessage("hello");

      // Streaming should eventually end (not stuck forever)
      await waitFor(() => {
        expect(screen.queryByText(/AI正在回复|等待AI回复|重新连接中/)).not.toBeInTheDocument();
      }, { timeout: 5000 });

      // After fix: onMapUpdate MUST be called because the fetch error means
      // we can't know whether the backend modified the map.
      expect(onMapUpdate).toHaveBeenCalled();
    });

    // -------------------------------------------------------------------
    // Race condition: onDone AND onError both fire
    // http-transport.ts sends fallback onDone() when stream ends without
    // a 'done' SSE event. If the backend also sent an error event before
    // disconnecting, both onError and onDone fire in sequence.
    // -------------------------------------------------------------------
    it("onDone after onError does not double-call onMapUpdate", async () => {
      const onMapUpdate = vi.fn();
      localStorage.setItem("study_ai_last_session_localhost", "session-a");
      render(
        React.createElement(
          DeviceContext.Provider,
          { value: "desktop" as DeviceType },
          React.createElement(ChatPanel, { onMapUpdate }),
        ),
      );
      await waitForLoad();
      await sendMessage("test");
      await waitFor(() => { expect(capturedCallbacks).not.toBeNull(); });
      const callbacks = getCallbacks();

      // onError fires first (SSE error event)
      await act(async () => { callbacks.onError("connection lost"); });
      const callsAfterError = onMapUpdate.mock.calls.length;

      // onDone fires second (http-transport fallback)
      await act(async () => { callbacks.onDone(); });

      // onMapUpdate should not be called again — streaming already ended
      expect(onMapUpdate.mock.calls.length).toBe(callsAfterError);
    });

    // -------------------------------------------------------------------
    // onError + immediate onDone(error:true) shows a single error block.
    // The backend now persists the specific wording and marks done as
    // failed, so both events fire for the same failure. onDone must not
    // append a second generic block on top of onError's specific one.
    // -------------------------------------------------------------------
    it("onError then immediate onDone(error:true) shows a single error block", async () => {
      const onMapUpdate = vi.fn();
      localStorage.setItem("study_ai_last_session_localhost", "session-a");
      render(
        React.createElement(
          DeviceContext.Provider,
          { value: "desktop" as DeviceType },
          React.createElement(ChatPanel, { onMapUpdate }),
        ),
      );
      await waitForLoad();
      await sendMessage("test");
      await waitFor(() => { expect(capturedCallbacks).not.toBeNull(); });
      const callbacks = getCallbacks();

      await act(async () => {
        callbacks.onChunk("部分进度");
      });

      await act(async () => {
        // Backend sends error + done back-to-back: onDone lands while
        // onError's pending-ask check is still in flight (same tick).
        callbacks.onError("quota hit", "rate_limit");
        callbacks.onDone({ error: true });
      });

      const bodyText = document.body.textContent ?? "";
      // Specific wording from onError must be visible (actionable).
      expect(bodyText).toContain("API配额已用完或请求过于频繁，请稍后再试");
      // Generic onDone wording must NOT duplicate it.
      expect(bodyText).not.toContain("请求失败，请检查LLM配置或稍后重试");
    });

    // -------------------------------------------------------------------
    // onDone with error=true AND updated_nodes: precise refresh still works
    // The backend can return done(error=true) with updated_nodes if it
    // partially completed before failing.
    // -------------------------------------------------------------------
    it("onDone with error=true and updated_nodes does precise refresh", async () => {
      const onMapUpdate = vi.fn();
      localStorage.setItem("study_ai_last_session_localhost", "session-a");
      render(
        React.createElement(
          DeviceContext.Provider,
          { value: "desktop" as DeviceType },
          React.createElement(ChatPanel, { onMapUpdate }),
        ),
      );
      await waitForLoad();
      await sendMessage("test");
      await waitFor(() => { expect(capturedCallbacks).not.toBeNull(); });
      const callbacks = getCallbacks();

      await act(async () => {
        callbacks.onDone({ updated_nodes: ["node-a", "node-b"], error: true, trace_id: "t1" });
      });

      // Precise refresh with the node IDs
      expect(onMapUpdate).toHaveBeenCalledWith(["node-a", "node-b"]);
    });

    // -------------------------------------------------------------------
    // handleStop then late onDone: no double-completion
    // User clicks stop → abort signal fires → late onDone is skipped
    // -------------------------------------------------------------------
    it("handleStop then late onDone does not double-refresh map", async () => {
      const onMapUpdate = vi.fn();
      localStorage.setItem("study_ai_last_session_localhost", "session-a");
      render(
        React.createElement(
          DeviceContext.Provider,
          { value: "desktop" as DeviceType },
          React.createElement(ChatPanel, { onMapUpdate }),
        ),
      );
      await waitForLoad();
      await sendMessage("test");
      await waitFor(() => { expect(capturedCallbacks).not.toBeNull(); });

      // User clicks stop
      const stopButton = screen.getByTitle("停止生成");
      await act(async () => { stopButton.click(); });
      const callsAfterStop = onMapUpdate.mock.calls.length;

      // Late onDone arrives (abort signal is already set)
      const callbacks = getCallbacks();
      await act(async () => {
        callbacks.onDone({ updated_nodes: ["node-x"], trace_id: "t1" });
      });

      // onMapUpdate should NOT be called again — onDone was skipped due to abort
      expect(onMapUpdate.mock.calls.length).toBe(callsAfterStop);
    });

    // -------------------------------------------------------------------
    // onDone with no arguments (http-transport fallback) doesn't crash
    // When SSE stream ends without a 'done' event, http-transport calls
    // callbacks.onDone() with no arguments.
    // -------------------------------------------------------------------
    it("onDone with no arguments does not crash", async () => {
      const onMapUpdate = vi.fn();
      localStorage.setItem("study_ai_last_session_localhost", "session-a");
      render(
        React.createElement(
          DeviceContext.Provider,
          { value: "desktop" as DeviceType },
          React.createElement(ChatPanel, { onMapUpdate }),
        ),
      );
      await waitForLoad();
      await sendMessage("test");
      await waitFor(() => { expect(capturedCallbacks).not.toBeNull(); });
      const callbacks = getCallbacks();

      // http-transport fallback: onDone() with no arguments
      await act(async () => { callbacks.onDone(); });

      // Should not crash. completeCurrentMessage("done", undefined) →
      // no updatedNodes, reason==="done", no forceMapRefresh → no onMapUpdate
      // This is correct: only the fallback tool_results check runs.
      expect(screen.queryByText(/AI正在回复|等待AI回复/)).not.toBeInTheDocument();
    });

    // -------------------------------------------------------------------
    // onIntent with non-chat type calls onMapUpdate during streaming
    // -------------------------------------------------------------------
    it("onIntent with non-chat type calls onMapUpdate during streaming", async () => {
      const onMapUpdate = vi.fn();
      localStorage.setItem("study_ai_last_session_localhost", "session-a");
      render(
        React.createElement(
          DeviceContext.Provider,
          { value: "desktop" as DeviceType },
          React.createElement(ChatPanel, { onMapUpdate }),
        ),
      );
      await waitForLoad();
      await sendMessage("create a node");
      await waitFor(() => { expect(capturedCallbacks).not.toBeNull(); });
      const callbacks = getCallbacks();

      // onIntent with update_map type
      await act(async () => {
        callbacks.onIntent?.({ type: "update_map", node_id: "math" });
      });

      expect(onMapUpdate).toHaveBeenCalled();
    });

    // -------------------------------------------------------------------
    // onIntent with chat type does NOT call onMapUpdate
    // -------------------------------------------------------------------
    it("onIntent with chat type does NOT call onMapUpdate", async () => {
      const onMapUpdate = vi.fn();
      localStorage.setItem("study_ai_last_session_localhost", "session-a");
      render(
        React.createElement(
          DeviceContext.Provider,
          { value: "desktop" as DeviceType },
          React.createElement(ChatPanel, { onMapUpdate }),
        ),
      );
      await waitForLoad();
      await sendMessage("just chatting");
      await waitFor(() => { expect(capturedCallbacks).not.toBeNull(); });
      const callbacks = getCallbacks();

      await act(async () => {
        callbacks.onIntent?.({ type: "chat" });
      });

      expect(onMapUpdate).not.toHaveBeenCalled();
    });
  });
});

describe("imperative sendMessage while busy（忙时排队补发）", () => {
  it("忙时程序化发送不丢失：排队，上一轮结束后自动补发", async () => {
    const { apiSendMessage } = await import("../../services/api/index.js");
    const sendMock = vi.mocked(apiSendMessage);
    const ref = React.createRef<ChatPanelHandle>();
    localStorage.setItem("study_ai_last_session_localhost", "session-a");
    renderChatPanel(ref);
    await waitForLoad();
    const base = sendMock.mock.calls.length;

    // 第一发开始流式（mock 永不 resolve，模拟忙）
    act(() => {
      void ref.current?.sendMessage("first");
    });
    await waitFor(() => expect(sendMock.mock.calls.length).toBe(base + 1));

    // 忙时第二发：不得丢失，也不得立即发出
    act(() => {
      void ref.current?.sendMessage("second");
    });
    expect(sendMock.mock.calls.length).toBe(base + 1);

    // 第一轮结束 → 自动补发第二发
    await act(async () => {
      getCallbacks().onDone({});
    });
    await waitFor(() => expect(sendMock.mock.calls.length).toBe(base + 2));
    expect(sendMock.mock.calls[base + 1][1]).toBe("second");
  });

  it("排队期间切换会话：排队消息丢弃，不串会话", async () => {
    const { apiSendMessage } = await import("../../services/api/index.js");
    const sendMock = vi.mocked(apiSendMessage);
    const ref = React.createRef<ChatPanelHandle>();
    localStorage.setItem("study_ai_last_session_localhost", "session-a");
    renderChatPanel(ref);
    await waitForLoad();
    const base = sendMock.mock.calls.length;

    act(() => {
      void ref.current?.sendMessage("first");
    });
    await waitFor(() => expect(sendMock.mock.calls.length).toBe(base + 1));

    act(() => {
      void ref.current?.sendMessage("second");
    });

    // 切到 B 会话后结束 A 的轮次：排队消息不得发到 B
    await switchToSessionB();
    await act(async () => {
      getCallbacks().onDone({});
    });
    await act(async () => {
      vi.advanceTimersByTime(0);
    });
    expect(sendMock.mock.calls.length).toBe(base + 1);
  });
});
