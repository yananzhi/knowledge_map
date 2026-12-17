/**
 * ChatPanel.notify-sound.test.tsx — 轮次完成提示音接线测试。
 *
 * 断言提示音在三个语义点触发、stop 静默、开关可关：
 *   1. onDone（正常）→ playNotifySound("done")
 *   2. onDone({ error: true })（异常）→ playNotifySound("error")
 *   3. ask_user tool_call_start（新 call_id）→ playNotifySound("ask")，重复事件去重
 *   4. 用户 Stop（completeCurrentMessage("stop")）→ 静默
 *   5. 开关关闭 → onDone 也不响
 *   6. 发送消息时调 unlockNotifyAudio()（手势解锁 AudioContext）
 *
 * 真实发声逻辑（频率/去抖/容错）由 utils/notify-sound.test.ts 覆盖，
 * 此处 mock 该模块，只断言"接线"。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, waitFor, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";
import userEvent from "@testing-library/user-event";
import React from "react";
import { DeviceContext, type DeviceType } from "../../contexts/DeviceContext.js";
import { ChatPanel, _clearRemountCache } from "./ChatPanel.js";
import type { StreamCallbacks } from "../../services/transport.js";
import { playNotifySound, stopNotifySound, unlockNotifyAudio } from "../../utils/notify-sound.js";

vi.mock("../../utils/notify-sound.js", () => ({
  playNotifySound: vi.fn(),
  stopNotifySound: vi.fn(),
  unlockNotifyAudio: vi.fn(),
}));

let capturedCallbacks: StreamCallbacks | null = null;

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
        { id: "session-a", title: "Session A", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", message_count: 0, archived: false },
      ],
    }),
  ),
  apiGetSession: vi.fn(() => Promise.resolve({ session: null })),
  apiCreateSession: vi.fn(() =>
    Promise.resolve({ session: { id: "session-new", messages: [], created_at: "2026-01-03T00:00:00Z" } }),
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

function renderChatPanel() {
  return render(
    React.createElement(
      DeviceContext.Provider,
      { value: "desktop" as DeviceType },
      React.createElement(ChatPanel, {}),
    ),
  );
}

async function waitForLoad() {
  await waitFor(() => {
    expect(screen.getByPlaceholderText(/输入消息/)).toBeInTheDocument();
  }, { timeout: 3000 });
}

async function sendMessage(text: string) {
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  const textarea = screen.getByPlaceholderText(/输入消息/);
  await user.type(textarea, text);
  fireEvent.change(textarea, { target: { value: text } });
  await user.keyboard("{Enter}");
}

function getCallbacks(): StreamCallbacks {
  if (!capturedCallbacks) throw new Error("apiSendMessage was not called yet");
  return capturedCallbacks;
}

function askStart(callId: string) {
  return {
    call_id: callId,
    tool_name: "ask_user",
    args: {
      question: "想从哪个方向入手？",
      options: ["方向A", "方向B"],
      allow_free_text: true,
      option_mode: "single",
      required: true,
      timeout_mode: "short",
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.clear();
  capturedCallbacks = null;
  _clearRemountCache();
  Element.prototype.scrollIntoView = vi.fn();
  vi.mocked(playNotifySound).mockClear();
  vi.mocked(unlockNotifyAudio).mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  capturedCallbacks = null;
  _clearRemountCache();
});

describe("ChatPanel notify sound wiring", () => {
  it("发送消息时解锁 AudioContext（手势）", async () => {
    renderChatPanel();
    await waitForLoad();
    await sendMessage("hello");
    expect(unlockNotifyAudio).toHaveBeenCalled();
  });

  it("onDone（正常）→ done 提示音", async () => {
    renderChatPanel();
    await waitForLoad();
    await sendMessage("hello");
    await act(async () => {
      getCallbacks().onDone?.({ updated_nodes: [] });
    });
    expect(playNotifySound).toHaveBeenCalledWith("done");
  });

  it("onDone({ error: true })（异常）→ error 提示音", async () => {
    renderChatPanel();
    await waitForLoad();
    await sendMessage("hello");
    await act(async () => {
      getCallbacks().onDone?.({ error: true });
    });
    expect(playNotifySound).toHaveBeenCalledWith("error");
  });

  it("ask_user 新 tool_call_start → ask 提示音；重复事件不重复响", async () => {
    renderChatPanel();
    await waitForLoad();
    await sendMessage("hello");
    await act(async () => {
      getCallbacks().onToolCallStart?.(askStart("c-ask-1") as never);
    });
    expect(playNotifySound).toHaveBeenCalledWith("ask");
    expect(playNotifySound).toHaveBeenCalledTimes(1);
    // 同一 call_id 重复事件（如 StrictMode/重放）不重复响
    await act(async () => {
      getCallbacks().onToolCallStart?.(askStart("c-ask-1") as never);
    });
    expect(playNotifySound).toHaveBeenCalledTimes(1);
  });

  it("用户 Stop → 静默（不响完成音）", async () => {
    renderChatPanel();
    await waitForLoad();
    await sendMessage("hello");
    // streaming 中出现停止按钮，点击即 handleStop → completeCurrentMessage("stop")
    const stopBtn = screen.getByLabelText("停止生成");
    await act(async () => {
      fireEvent.click(stopBtn);
    });
    expect(playNotifySound).not.toHaveBeenCalled();
  });

  it("开关关闭 → onDone 也不响（默认开：先关闭再验证）", async () => {
    renderChatPanel();
    await waitForLoad();
    // 默认开：先关掉
    const toggle = screen.getByLabelText("提示音") as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(toggle.checked).toBe(false);
    await sendMessage("hello");
    await act(async () => {
      getCallbacks().onDone?.({ updated_nodes: [] });
    });
    expect(playNotifySound).not.toHaveBeenCalled();
  });
});
