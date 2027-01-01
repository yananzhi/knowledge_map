/**
 * ChatPanel session-handoff tests (self-check report handoff).
 *
 * Bug repro: the Debug page pushes the self-check report into a brand-new
 * session and activates it on the backend, then links to the main UI. On mount
 * ChatPanel restored the browser's last session from localStorage and even
 * re-activated it, clobbering the backend pointer — so the report session was
 * never shown ("Session 里没有消息").
 *
 * Contract: an explicit `?session=<id>` handoff in the URL wins over the
 * localStorage memory, and is cleared from the URL once that session is loaded.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { DeviceContext, type DeviceType } from "../../contexts/DeviceContext.js";
import { ChatPanel, _clearRemountCache } from "./ChatPanel.js";
import { apiGetSession } from "../../services/api/index.js";
import { _resetSessionHandoff } from "../../services/session-hint.js";
import type { StreamCallbacks } from "../../services/transport.js";

let capturedCallbacks: StreamCallbacks | null = null;

function makeSession(id: string, content: string) {
  return {
    id,
    title: id,
    created_at: "2026-01-01T00:00:00Z",
    messages: [{ id: "m1", role: "assistant", content, ts: "2026-01-01T00:00:00Z", status: "complete" }],
  };
}

const STORE: Record<string, unknown> = {
  "session-a": makeSession("session-a", "old session memory"),
  "session-b": makeSession("session-b", "selfcheck report body"),
};

vi.mock("../../services/api/index.js", () => ({
  apiAbortChat: vi.fn(() => Promise.resolve({ aborted: true })),
  apiGetSessionCacheStats: vi.fn(() => Promise.resolve(null)),
  apiSendMessage: vi.fn((_userId: string, _message: string, callbacks: StreamCallbacks) => {
    capturedCallbacks = callbacks;
    return new Promise<void>(() => {});
  }),
  apiListSessions: vi.fn(() =>
    Promise.resolve({
      sessions: [
        { id: "session-b", title: "session-b", created_at: "2026-01-02T00:00:00Z", updated_at: "2026-01-02T00:00:00Z", message_count: 1, archived: false },
        { id: "session-a", title: "session-a", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", message_count: 1, archived: false },
      ],
    }),
  ),
  apiGetSession: vi.fn((_userId: string, sessionId: string) =>
    Promise.resolve({ session: STORE[sessionId] ?? null }),
  ),
  apiGetChatRevision: vi.fn(async (): Promise<number> => 0),
  apiGetTurnStatus: vi.fn(async () => ({ status: "idle" as const })),
  apiCreateSession: vi.fn(() => Promise.resolve({ session: { id: "session-new", messages: [], created_at: "2026-01-03T00:00:00Z" } })),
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
  MessageContent: (props: { content: string }) => React.createElement("div", { "data-testid": "msg" }, props.content),
}));

function renderChatPanel() {
  return render(
    React.createElement(
      DeviceContext.Provider,
      { value: "desktop" as DeviceType },
      React.createElement(ChatPanel),
    ),
  );
}

const LS_KEY = "study_ai_last_session_localhost";

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.clear();
  capturedCallbacks = null;
  _clearRemountCache();
  _resetSessionHandoff();
  vi.clearAllMocks();
  window.history.replaceState({}, "", "/");
});

afterEach(() => {
  vi.useRealTimers();
  capturedCallbacks = null;
  _clearRemountCache();
  _resetSessionHandoff();
  window.history.replaceState({}, "", "/");
});

describe("ChatPanel session handoff (?session=)", () => {
  it("URL 交接时从第一帧起只编辑目标会话的草稿", async () => {
    const key = "knowledge-world:chat:test-user:_:draft:";
    localStorage.setItem(LS_KEY, "session-a");
    localStorage.setItem(key + "session-a", "草稿 A");
    localStorage.setItem(key + "session-b", "草稿 B");
    window.history.replaceState({}, "", "/?session=session-b");
    renderChatPanel();
    const input = screen.getByPlaceholderText(/输入消息/);
    expect(input).toHaveValue("草稿 B");
    await screen.findByText("selfcheck report body");
    expect(input).toHaveValue("草稿 B");
    expect(localStorage.getItem(key + "session-a")).toBe("草稿 A");
  });

  it("opens the URL-hinted session instead of the localStorage memory", async () => {
    localStorage.setItem(LS_KEY, "session-a");
    window.history.replaceState({}, "", "/?session=session-b");

    renderChatPanel();

    await waitFor(() => {
      expect(screen.getByText("selfcheck report body")).toBeInTheDocument();
    });
    expect(apiGetSession).toHaveBeenCalledWith("test-user", "session-b");
    expect(screen.queryByText("old session memory")).not.toBeInTheDocument();
  });

  it("clears the handoff param once the hinted session is loaded", async () => {
    window.history.replaceState({}, "", "/?session=session-b&user=default");

    renderChatPanel();

    await waitFor(() => {
      expect(screen.getByText("selfcheck report body")).toBeInTheDocument();
    });
    expect(window.location.search).not.toContain("session=");
    // other params must survive the cleanup
    expect(window.location.search).toContain("user=default");
  });

  it("falls back to the localStorage memory when no handoff param is present", async () => {
    localStorage.setItem(LS_KEY, "session-a");

    renderChatPanel();

    await waitFor(() => {
      expect(screen.getByText("old session memory")).toBeInTheDocument();
    });
    expect(apiGetSession).toHaveBeenCalledWith("test-user", "session-a");
  });
});
