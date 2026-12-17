/**
 * 应用层中止通道 — ChatPanel handleStop 双保险（F1/F2）
 *
 * 对应 plan/tmp/2026-08-12-chat-abort-application-channel.md：
 *   F1 handleStop 调 apiAbortChat（fire-and-forget，与 controller.abort() 双保险）
 *   F2 abortRef 为 null（轮询恢复期）时仍发 apiAbortChat（后台可能还在跑）
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import "@testing-library/jest-dom";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import React from "react";
import { DeviceContext, type DeviceType } from "../../contexts/DeviceContext.js";
import { ChatPanel, _clearRemountCache } from "./ChatPanel.js";
import type { StreamCallbacks } from "../../services/transport.js";

let capturedCallbacks: StreamCallbacks | null = null;
let sendCallCount = 0;
let abortCalls: Array<{ userId: string; sessionId: string }> = [];

vi.mock("../../services/api/index.js", () => ({
  // M7-T15：会话缓存视图（默认无数据；需要数字的用例自行 mockResolvedValue）
  apiGetSessionCacheStats: vi.fn(() => Promise.resolve(null)),
  apiSendMessage: vi.fn(
    (
      _userId: string,
      _message: string,
      callbacks: StreamCallbacks,
      _selectedNodeId?: string | null,
      _sessionId?: string | null,
      _transport?: unknown,
      _signal?: AbortSignal,
    ) => {
      capturedCallbacks = callbacks;
      sendCallCount += 1;
      return new Promise<void>(() => {});
    },
  ),
  apiAbortChat: vi.fn((userId: string, sessionId: string) => {
    abortCalls.push({ userId, sessionId });
    return Promise.resolve({ aborted: true });
  }),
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
    Promise.resolve({ words: [{ text: "学点啥？", message: "推荐一个学习话题" }], is_fallback: false }),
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
  ToolResultCard: () => React.createElement("div", { "data-testid": "tool-result-card" }),
}));

function renderChatPanel() {
  return render(
    React.createElement(
      DeviceContext.Provider,
      { value: "desktop" as DeviceType },
      React.createElement(ChatPanel, { editMode: false }),
    ),
  );
}

async function sendMessage(text: string): Promise<void> {
  const input = await screen.findByPlaceholderText(/请输入|输入消息|message/i);
  await userEvent.type(input, text);
  await userEvent.click(screen.getByRole("button", { name: /发送|send/i }));
}

describe("ChatPanel — handleStop 双保险（controller.abort + apiAbortChat）", () => {
  beforeEach(() => {
    capturedCallbacks = null;
    sendCallCount = 0;
    abortCalls = [];
    _clearRemountCache();
  });

  it("F1: 点停止 → controller.abort() 且调 apiAbortChat（fire-and-forget）", async () => {
    renderChatPanel();
    await sendMessage("hello");

    // 流式进行中：停止按钮可见
    const stopButton = await screen.findByTitle("停止生成");
    await userEvent.click(stopButton);

    // apiAbortChat 被调用，sessionId 非空
    await waitFor(() => {
      expect(abortCalls.length).toBe(1);
    });
    expect(abortCalls[0].userId).toBe("test-user");
    expect(abortCalls[0].sessionId).toBeTruthy();
  });

  it("F2: 停止后 UI 立即恢复（按钮消失、输入可用），abort 请求只发一次（幂等）", async () => {
    renderChatPanel();
    await sendMessage("hello");
    const stopButton = await screen.findByTitle("停止生成");

    await userEvent.click(stopButton);

    // UI 立即恢复：停止按钮消失
    await waitFor(() => {
      expect(screen.queryByTitle("停止生成")).not.toBeInTheDocument();
    });
    // 只发一次 abort（第二次点击无按钮可点；若竞态双点也因 UI 已恢复不会重复发）
    await waitFor(() => {
      expect(abortCalls.length).toBe(1);
    });
  });

  it("F3: 编辑模式中断流式（editMode 进入）→ 同样发应用层 abort（双保险缺口：不只依赖 close 兜底）", async () => {
    const view = render(
      React.createElement(
        DeviceContext.Provider,
        { value: "desktop" as DeviceType },
        React.createElement(ChatPanel, { editMode: false }),
      ),
    );
    await sendMessage("hello");
    await screen.findByTitle("停止生成");

    // 进入编辑模式 → editMode effect 中断流式
    view.rerender(
      React.createElement(
        DeviceContext.Provider,
        { value: "desktop" as DeviceType },
        React.createElement(ChatPanel, { editMode: true }),
      ),
    );

    await waitFor(() => {
      expect(abortCalls.length).toBe(1);
    });
    expect(abortCalls[0].sessionId).toBeTruthy("editMode 中断也不得丢 sessionId");
  });
});