/**
 * 并发互斥异常分析测试 — C3: 轮询遇 server 死时必须提示，而非无限静默重试
 *
 * 场景：server 在 turn 进行中崩溃 → SSE 断 → 前端 startPollingForAssistantReply
 * 轮询 apiGetSession。修复前，轮询的 catch 只 console.warn + 3s retry，没有
 * 连续失败计数、永不提示——用户盯着"等待回复"直到 30 次（~60s）pollTimeout。
 *
 * 缺陷：连续网络失败（server 真的死了）应提前（~15s）显示明确的"无法连接
 * 到服务器"提示并停止重试，而非静默死循环 60s。
 *
 * 本测试：loadSession 首次 apiGetSession 返回一个 trailing-user-message 的
 * session（触发轮询恢复），后续轮询的 apiGetSession 持续 reject（server 死了）。
 * 用 fake timer 推进，断言连续失败达阈值后显示 backendUnreachable 提示 +
 * completeCurrentMessage("error") 让输入框重新可用（停止静默重试）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, waitFor, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { DeviceContext, type DeviceType } from "../../contexts/DeviceContext.js";
import { ChatPanel, _clearRemountCache } from "./ChatPanel.js";
import type { StreamCallbacks } from "../../services/transport.js";

let capturedCallbacks: StreamCallbacks | null = null;

vi.mock("../../services/api/index.js", () => ({
  apiAbortChat: vi.fn(() => Promise.resolve({ aborted: true })),
  // M7-T15：会话缓存视图（默认无数据；需要数字的用例自行 mockResolvedValue）
  apiGetSessionCacheStats: vi.fn(() => Promise.resolve(null)),
  apiSendMessage: vi.fn((_userId: string, _message: string, callbacks: StreamCallbacks) => {
    capturedCallbacks = callbacks;
    return new Promise<void>(() => {});
  }),
  apiListSessions: vi.fn(() => Promise.resolve({ sessions: [] })),
  // First apiGetSession call (from loadSession) returns a session whose last
  // message is a user message with no assistant reply — this triggers polling
  // recovery. Subsequent calls (the polling loop) all reject, simulating a
  // backend that went down right after the page loaded.
  apiGetSession: vi.fn((() => {
    let firstCall = true;
    return () => {
      if (firstCall) {
        firstCall = false;
        return Promise.resolve({
          session: {
            id: "session-a",
            title: "Session A",
            created_at: "2026-01-01T00:00:00Z",
            messages: [
              { role: "user" as const, content: "hello backend are you there", ts: "2026-01-01T00:00:00Z" },
            ],
          },
        });
      }
      return Promise.reject(new Error("connect ECONNREFUSED"));
    };
  })()),
  apiCreateSession: vi.fn(() =>
    Promise.resolve({ session: { id: "session-a", messages: [], created_at: "2026-01-01T00:00:00Z" } }),
  ),
  apiActivateSession: vi.fn(() => Promise.resolve({ success: true })),
  apiDeleteSession: vi.fn(() => Promise.resolve({ success: true })),
  apiUpdateSessionTitle: vi.fn(() => Promise.resolve({ success: true })),
  apiGetChatRevision: vi.fn(() => Promise.resolve(0)),
  apiGetTurnStatus: vi.fn(() => Promise.resolve({ status: "running" })),
  apiGetGuidance: vi.fn(() => Promise.resolve({ words: [], is_fallback: true })),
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
  ToolResultCard: (props: { display?: string }) =>
    React.createElement("div", { "data-testid": "tool-result-card" }, props.display),
}));

async function waitForLoad() {
  await waitFor(() => {
    expect(screen.queryByTestId("session-list") || screen.queryByText(/你好|学点|hello/i)).toBeTruthy();
  }, { timeout: 3000 });
}

describe("C3: polling a dead backend surfaces an unreachable notice instead of retrying silently", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    localStorage.clear();
    capturedCallbacks = null;
    _clearRemountCache();
    Element.prototype.scrollIntoView = vi.fn();
  });
  afterEach(() => {
    vi.useRealTimers();
    capturedCallbacks = null;
    _clearRemountCache();
  });

  it("shows backendUnreachable notice after sustained poll failures and re-enables input", async () => {
    // Pre-load a session whose last message is a user message → loadSession
    // detects the trailing user message and starts polling recovery.
    localStorage.setItem("study_ai_last_session_localhost", "session-a");
    render(
      React.createElement(
        DeviceContext.Provider,
        { value: "desktop" as DeviceType },
        React.createElement(ChatPanel, { onMapUpdate: vi.fn() }),
      ),
    );
    await waitForLoad();

    // Polling fires after a 1500ms initial delay, then retries every 3s on
    // failure. 5 consecutive failures (MAX_CONSECUTIVE_NET_FAILURES) trigger
    // the unreachable notice + completeCurrentMessage("error"). The retry
    // chain is setTimeout(poll, 3000) scheduled on each failure, so we advance
    // in steps to let each poll's rejected Promise microtask settle before the
    // next timer fires.
    for (let i = 0; i < 8; i++) {
      await act(async () => {
        vi.advanceTimersByTime(3500);
      });
    }

    // The unreachable notice must appear in the DOM (zh-CN: "无法连接到服务器").
    await waitFor(() => {
      expect(screen.getByText(/无法连接到服务器/)).toBeInTheDocument();
    }, { timeout: 3000 });

    // completeCurrentMessage("error") must have run → streaming ended → input
    // is re-enabled (user can type / retry instead of staring at a spinner).
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(textarea.disabled).toBe(false);
  });
});
