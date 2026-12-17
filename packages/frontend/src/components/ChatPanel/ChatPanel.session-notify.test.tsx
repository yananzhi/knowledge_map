/**
 * ChatPanel.session-notify.test.tsx — onActiveSessionChange 的 baseline/手势二分。
 *
 * 跨端同步要求：非手势恢复（挂载 LS/缓存恢复、远端应用）只镜像不推送，
 * 手势切换（点选/新建/删除）才落盘。否则闲置浏览器会把陈旧 LS 状态推上去
 * 覆盖前台（已踩坑：三浏览器互相覆盖）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { DeviceContext, type DeviceType } from "../../contexts/DeviceContext.js";
import { ChatPanel, type ChatPanelHandle, _clearRemountCache } from "./ChatPanel.js";

let capturedSessionListProps: {
  onSessionSelect?: (id: string) => void;
  onNewSession?: () => void;
  [key: string]: unknown;
} | null = null;

vi.mock("../../services/api/index.js", () => ({
  apiAbortChat: vi.fn(() => Promise.resolve({ aborted: true })),
  apiGetSessionCacheStats: vi.fn(() => Promise.resolve(null)),
  apiSendMessage: vi.fn(() => new Promise<void>(() => {})),
  apiListSessions: vi.fn(() => Promise.resolve({ sessions: [] })),
  apiGetSession: vi.fn((_userId: string, sessionId: string) => {
    if (sessionId === "session-a" || sessionId === "session-b") {
      return Promise.resolve({
        session: {
          id: sessionId, title: sessionId, created_at: "2026-01-01T00:00:00Z", messages: [],
        },
      });
    }
    return Promise.resolve({ session: null });
  }),
  apiCreateSession: vi.fn(() => Promise.resolve({
    session: { id: "session-new", messages: [], created_at: "2026-01-03T00:00:00Z" },
  })),
  apiActivateSession: vi.fn(() => Promise.resolve({ success: true })),
  apiDeleteSession: vi.fn(() => Promise.resolve({ success: true })),
  apiUpdateSessionTitle: vi.fn(() => Promise.resolve({ success: true })),
  apiGetChatRevision: vi.fn(() => Promise.resolve(0)),
  apiGetTurnStatus: vi.fn(() => Promise.resolve({ status: "idle" })),
  apiGetGuidance: vi.fn(() => Promise.resolve({ words: [], is_fallback: true })),
  apiGetPendingAsk: vi.fn(() => Promise.resolve({ ask: null })),
  apiGetConfig: vi.fn(() => Promise.resolve({
    _version: 4,
    privacyPolicyAccepted: false,
    active_llm: "test-llm",
    llms: { "test-llm": { protocol: "openai", provider: "test", model: "test-model", base_url: "http://test" } },
  })),
}));

vi.mock("../../services/config.js", () => ({
  getUserId: () => "test-user",
  isDesktopMode: () => false,
}));

vi.mock("../SessionList/SessionList.js", () => ({
  SessionList: (props: Record<string, unknown>) => {
    capturedSessionListProps = props as typeof capturedSessionListProps;
    return React.createElement("div", { "data-testid": "session-list" }, "SessionList");
  },
}));

vi.mock("../ToolResultCard/ToolResultCard.js", () => ({
  ToolResultCard: () => React.createElement("div", { "data-testid": "tool-result-card" }),
}));

function renderPanel(ref?: React.Ref<ChatPanelHandle>, extraProps: Record<string, unknown> = {}) {
  return render(
    React.createElement(
      DeviceContext.Provider,
      { value: "desktop" as DeviceType },
      React.createElement(ChatPanel, { ref, ...extraProps }),
    ),
  );
}

describe("ChatPanel onActiveSessionChange baseline/手势二分", () => {
  beforeEach(() => {
    localStorage.clear();
    capturedSessionListProps = null;
    _clearRemountCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("挂载 LS 恢复 → baseline=true（只镜像）", async () => {
    localStorage.setItem("study_ai_last_session_localhost", "session-b");
    const onActiveSessionChange = vi.fn();
    renderPanel(undefined, { onActiveSessionChange });
    await waitFor(() => {
      expect(onActiveSessionChange).toHaveBeenCalledWith("session-b", true);
    }, { timeout: 3000 });
    expect(screen.getByTestId("session-list")).toBeInTheDocument();
  });

  it("ref.loadSessionById（远端应用）→ baseline=true", async () => {
    const onActiveSessionChange = vi.fn();
    const ref = React.createRef<ChatPanelHandle>();
    renderPanel(ref, { onActiveSessionChange });
    await waitFor(() => {
      expect(screen.getByTestId("session-list")).toBeInTheDocument();
    }, { timeout: 3000 });
    await act(async () => {
      await ref.current?.loadSessionById("session-a");
    });
    expect(onActiveSessionChange).toHaveBeenCalledWith("session-a", true);
  });

  it("点选切换会话（手势）→ baseline=false", async () => {
    const onActiveSessionChange = vi.fn();
    renderPanel(undefined, { onActiveSessionChange });
    await waitFor(() => {
      expect(screen.getByTestId("session-list")).toBeInTheDocument();
    }, { timeout: 3000 });
    onActiveSessionChange.mockClear();
    await act(async () => {
      capturedSessionListProps?.onSessionSelect?.("session-b");
    });
    await waitFor(() => {
      expect(onActiveSessionChange).toHaveBeenCalledWith("session-b", false);
    }, { timeout: 3000 });
  });
});
