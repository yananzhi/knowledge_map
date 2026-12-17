/**
 * Bug1 TDD: Session 提示词错位 — 先禁用 Session 提示词。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, waitFor, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";
import userEvent from "@testing-library/user-event";
import React from "react";
import { DeviceContext } from "../../contexts/DeviceContext.js";
import { ChatPanel, _clearRemountCache } from "./ChatPanel.js";
import type { StreamCallbacks } from "../../services/transport.js";
import type { ToolResultItem } from "../../services/api/index.js";

let capturedCallbacks: StreamCallbacks | null = null;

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
        { id: "session-b", title: "Session B", created_at: "2026-01-02T00:00:00Z", updated_at: "2026-01-02T00:00:00Z", message_count: 1, archived: false },
      ],
    }),
  ),
  apiGetSession: vi.fn((_userId: string, sessionId: string) => {
    const sessions: Record<string, { id: string; title: string; created_at: string; messages: { role: "user" | "assistant"; content: string; ts: string }[] }> = {
      "session-a": { id: "session-a", title: "Session A", created_at: "2026-01-01T00:00:00Z", messages: [{ role: "user" as const, content: "hello A", ts: "2026-01-01T00:00:00Z" }, { role: "assistant" as const, content: "hi A", ts: "2026-01-01T00:00:01Z" }] },
      "session-b": { id: "session-b", title: "Session B", created_at: "2026-01-02T00:00:00Z", messages: [{ role: "user" as const, content: "hello B", ts: "2026-01-02T00:00:00Z" }, { role: "assistant" as const, content: "hi B", ts: "2026-01-02T00:00:01Z" }] },
      "session-blank": { id: "session-blank", title: "Blank", created_at: "2026-01-04T00:00:00Z", messages: [] },
    };
    return Promise.resolve({ session: sessions[sessionId] ?? null });
  }),
  apiCreateSession: vi.fn(() =>
    Promise.resolve({ session: { id: "session-new", messages: [], created_at: "2026-01-03T00:00:00Z" } }),
  ),
  apiActivateSession: vi.fn(() => Promise.resolve({ success: true })),
  apiDeleteSession: vi.fn(() => Promise.resolve({ success: true })),
  apiUpdateSessionTitle: vi.fn(() => Promise.resolve({ success: true })),
  apiGetChatRevision: vi.fn(() => Promise.resolve(0)),
  apiGetTurnStatus: vi.fn(() => Promise.resolve({ status: "idle" })),
  apiGetGuidance: vi.fn(() =>
    Promise.resolve({
      words: [{ text: "禁用前会出现的提示词", message: "不该出现的消息" }],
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

vi.mock("../SessionList/SessionList.js", () => ({
  SessionList: () => React.createElement("div", { "data-testid": "session-list" }, "SessionList"),
}));

vi.mock("../ToolResultCard/ToolResultCard.js", () => ({
  ToolResultCard: (props: ToolResultItem) =>
    React.createElement("div", { "data-testid": "tool-result-card", "data-call-id": props.call_id }, props.display),
}));

function renderChatPanel() {
  return render(
    <DeviceContext.Provider value={{ deviceType: "desktop" as const, setDeviceType: () => {} }}>
      <ChatPanel />
    </DeviceContext.Provider>,
  );
}

async function waitForLoad() {
  await waitFor(() => {
    const sessionList = screen.queryByTestId("session-list");
    expect(sessionList).toBeTruthy();
  }, { timeout: 3000 });
}

async function sendMessage(text: string) {
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  const textarea = screen.getByPlaceholderText(/输入消息/);
  await user.type(textarea, text);
  fireEvent.change(textarea, { target: { value: text } });
  await user.keyboard("{Enter}");
}

describe("Bug1: Session 提示词已禁用", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    localStorage.clear();
    capturedCallbacks = null;
    _clearRemountCache();
    vi.clearAllMocks();
    Element.prototype.scrollIntoView = vi.fn() as unknown as typeof Element.prototype.scrollIntoView;
  });

  afterEach(() => {
    vi.useRealTimers();
    capturedCallbacks = null;
    _clearRemountCache();
  });

  it("SSE onChatGuidance 到达也不渲染 chips（禁用）", async () => {
    localStorage.setItem("study_ai_last_session_localhost", "session-a");
    renderChatPanel();
    await waitForLoad();
    await sendMessage("hello");

    await waitFor(() => {
      expect(capturedCallbacks).not.toBeNull();
    });
    const callbacks = capturedCallbacks as unknown as StreamCallbacks;

    await act(async () => {
      callbacks.onChatGuidance?.([{ text: "禁用前会出现的提示词", message: "不该出现的消息" }]);
    });
    await act(async () => {
      callbacks.onDone?.({});
    });

    await act(async () => {
      vi.advanceTimersByTime(100);
    });
    // 禁用后：chips 永不出现 —— 当前代码仍会渲染，此断言先失败
    expect(screen.queryByText("禁用前会出现的提示词")).not.toBeInTheDocument();
  });

  it("空白 Session 不请求 guidance（禁用）", async () => {
    const { apiGetGuidance } = await import("../../services/api/index.js");
    localStorage.setItem("study_ai_last_session_localhost", "session-blank");
    renderChatPanel();
    await waitForLoad();
    vi.mocked(apiGetGuidance).mockClear();

    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(apiGetGuidance).not.toHaveBeenCalled();
  });
});
