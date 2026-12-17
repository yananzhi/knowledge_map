/**
 * ChatPanel.tool-cards.test.tsx — 持久化工具卡片 + 显示开关。
 *
 * 后端把 tool_results 存进 session 后：切会话/重载/多页对齐拿到的快照自带卡片，
 * 默认渲染；`showToolCards` 开关（localStorage 持久化）关闭时不渲染。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";
import userEvent from "@testing-library/user-event";
import React from "react";
import { DeviceContext } from "../../contexts/DeviceContext.js";
import { ChatPanel, _clearRemountCache } from "./ChatPanel.js";
import type { ToolResultItem } from "../../services/api/index.js";

const CARD: ToolResultItem = {
  call_id: "c1",
  tool_name: "create_node",
  display: "已创建「分数」",
  link: "/api/pages/test-user/math-fraction/math-fraction.html",
  status: "success",
  duration_ms: 120,
};

function sessionWithCard() {
  return {
    id: "s-1",
    title: "s-1",
    created_at: "2026-01-01T00:00:00Z",
    messages: [
      { id: "m-u", role: "user", content: "创建分数页", ts: "2026-01-01T00:00:00.000Z", status: "complete" },
      {
        id: "m-a", role: "assistant", content: "页面已创建好",
        ts: "2026-01-01T00:00:01.000Z", status: "complete", tool_results: [CARD],
      },
    ],
  };
}

vi.mock("../../services/api/index.js", () => ({
  apiAbortChat: vi.fn(() => Promise.resolve({ aborted: true })),
  // M7-T15：会话缓存视图（默认无数据；需要数字的用例自行 mockResolvedValue）
  apiGetSessionCacheStats: vi.fn(() => Promise.resolve(null)),
  apiSendMessage: vi.fn(() => new Promise<void>(() => {})),
  apiListSessions: vi.fn(() => Promise.resolve({
    sessions: [{ id: "s-1", title: "s-1", created_at: "2026-01-01T00:00:00Z", archived: false }],
  })),
  apiGetSession: vi.fn(() => Promise.resolve({ session: sessionWithCard() })),
  apiCreateSession: vi.fn(() => Promise.resolve({ session: { id: "s-new", messages: [], created_at: "2026-01-01T00:00:00Z" } })),
  apiActivateSession: vi.fn(() => Promise.resolve({ success: true })),
  apiDeleteSession: vi.fn(() => Promise.resolve({ success: true })),
  apiUpdateSessionTitle: vi.fn(() => Promise.resolve({ success: true })),
  apiGetChatRevision: vi.fn(() => Promise.resolve(0)),
  apiGetTurnStatus: vi.fn(() => Promise.resolve({ status: "idle" })),
  apiGetGuidance: vi.fn(() => Promise.resolve({ words: [], is_fallback: false })),
  apiGetConfig: vi.fn(() => Promise.resolve({
    _version: 4, privacyPolicyAccepted: false, active_llm: "test-llm",
    llms: { "test-llm": { protocol: "openai", provider: "test", model: "m", base_url: "http://x" } },
  })),
}));

vi.mock("../../services/config.js", () => ({
  getUserId: () => "test-user",
  isDesktopMode: () => false,
}));

vi.mock("../ToolResultCard/ToolResultCard.js", () => ({
  ToolResultCard: (props: ToolResultItem) =>
    React.createElement("div", { "data-testid": "tool-result-card" }, props.display),
}));

function renderChatPanel() {
  return render(
    React.createElement(
      DeviceContext.Provider,
      { value: "desktop" },
      React.createElement(ChatPanel, {}),
    ),
  );
}

beforeEach(() => {
  localStorage.clear();
  _clearRemountCache();
  // ChatPanel mounts by loading the last session id from LS_KEY
  // (`study_ai_last_session_${hostname}`); point it at the mocked session.
  localStorage.setItem(`study_ai_last_session_${window.location.hostname}`, "s-1");
});

describe("ChatPanel persisted tool cards", () => {
  it("renders persisted cards from the server snapshot by default", async () => {
    renderChatPanel();
    expect(await screen.findByTestId("tool-result-card")).toBeInTheDocument();
    expect(screen.getByTestId("tool-result-card")).toHaveTextContent("已创建「分数」");
  });

  it("hides persisted cards when the toggle is switched off", async () => {
    const user = userEvent.setup();
    renderChatPanel();
    expect(await screen.findByTestId("tool-result-card")).toBeInTheDocument();

    const toggle = await screen.findByRole("checkbox", { name: /工具卡片|tool/i });
    await user.click(toggle);

    expect(screen.queryByTestId("tool-result-card")).not.toBeInTheDocument();
  });

  it("toggle state survives remount via localStorage", async () => {
    const user = userEvent.setup();
    const first = renderChatPanel();
    expect(await screen.findByTestId("tool-result-card")).toBeInTheDocument();
    await user.click(await screen.findByRole("checkbox", { name: /工具卡片|tool/i }));
    first.unmount();

    renderChatPanel();
    // Session reloads, but cards stay hidden per persisted toggle.
    await screen.findByText("页面已创建好");
    expect(screen.queryByTestId("tool-result-card")).not.toBeInTheDocument();
  });

  it("ask_user success card renders as answer trace (用户已回答留痕）", async () => {
    const { apiGetSession } = await import("../../services/api/index.js");
    vi.mocked(apiGetSession).mockResolvedValueOnce({
      session: {
        id: "s-1",
        title: "s-1",
        created_at: "2026-01-01T00:00:00Z",
        messages: [
          { id: "m-u", role: "user", content: "我想学概率", ts: "2026-01-01T00:00:00.000Z", status: "complete" },
          {
            id: "m-a", role: "assistant", content: "好，放在数学下",
            ts: "2026-01-01T00:00:01.000Z", status: "complete",
            tool_results: [{
              call_id: "c-ask",
              tool_name: "ask_user",
              display: "用户已回答；已选：数学",
              status: "success",
            }],
          },
        ],
      },
    } as never);
    localStorage.setItem(`study_ai_last_session_${window.location.hostname}`, "s-1");
    renderChatPanel();
    expect(await screen.findByTestId("tool-result-card")).toBeInTheDocument();
    expect(screen.getByTestId("tool-result-card")).toHaveTextContent("用户已回答；已选：数学");
  });

  it("rejected cards stay hidden (persist layer keeps them, render filters — live parity)", async () => {
    const { apiGetSession } = await import("../../services/api/index.js");
    vi.mocked(apiGetSession).mockResolvedValueOnce({
      session: {
        id: "s-1",
        title: "s-1",
        created_at: "2026-01-01T00:00:00Z",
        messages: [
          { id: "m-u", role: "user", content: "改页面", ts: "2026-01-01T00:00:00.000Z", status: "complete" },
          {
            id: "m-a", role: "assistant", content: "被拒绝了",
            ts: "2026-01-01T00:00:01.000Z", status: "complete",
            tool_results: [{
              call_id: "c9",
              tool_name: "edit_html",
              display: "操作被拒绝",
              status: "rejected",
              rejection_reason: "needs_review",
            }],
          },
        ],
      },
    } as never);
    localStorage.setItem(`study_ai_last_session_${window.location.hostname}`, "s-1");
    renderChatPanel();
    await screen.findByText("被拒绝了");
    // Same filter as live streaming cards: rejected never renders.
    expect(screen.queryByTestId("tool-result-card")).not.toBeInTheDocument();
  });
});
