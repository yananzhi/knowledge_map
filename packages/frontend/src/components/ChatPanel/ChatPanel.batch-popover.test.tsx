/**
 * ChatPanel.batch-popover.test.tsx — Phase5：标题 ▾ 下拉 popover（TDD）。
 *
 * 行为（定稿）：SessionList 标题行 ▾ 按钮（running 数 badge，无任务置灰）→
 * 点击 toggle popover（复用完整 BatchProgressPanel 任务树）→ 点外部/ESC 关闭。
 * 桌面 + 移动双端（ChatPanel 是共用组件）。
 *
 * SessionList 用可透传 mock（把 batch props 渲染成真实按钮），验证 ChatPanel 层逻辑；
 * SessionList 自身的按钮渲染由其真实组件保证（另有 SessionList 用例）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";
import userEvent from "@testing-library/user-event";
import React from "react";
import { DeviceContext, type DeviceType } from "../../contexts/DeviceContext.js";
import { ChatPanel, _clearRemountCache } from "./ChatPanel.js";
import type { StreamCallbacks } from "../../services/transport.js";
import type { ToolResultItem } from "../../services/api/index.js";

let capturedCallbacks: StreamCallbacks | null = null;

vi.mock("../../services/api/index.js", () => ({
  apiAbortChat: vi.fn(() => Promise.resolve({ aborted: true })),
  apiGetSessionCacheStats: vi.fn(() => Promise.resolve(null)),
  apiSendMessage: vi.fn((_u: string, _m: string, cb: StreamCallbacks) => {
    capturedCallbacks = cb;
    return new Promise<void>(() => {});
  }),
  apiListSessions: vi.fn(() => Promise.resolve({ sessions: [] })),
  apiGetSession: vi.fn(() => Promise.resolve({ session: { id: "s1", title: "S1", created_at: "2026-01-01T00:00:00Z", messages: [] } })),
  apiCreateSession: vi.fn(() => Promise.resolve({ session: { id: "s-new", messages: [], created_at: "2026-01-01T00:00:00Z" } })),
  apiActivateSession: vi.fn(() => Promise.resolve({ success: true })),
  apiDeleteSession: vi.fn(() => Promise.resolve({ success: true })),
  apiUpdateSessionTitle: vi.fn(() => Promise.resolve({ success: true })),
  apiGetChatRevision: vi.fn(() => Promise.resolve(0)),
  apiGetTurnStatus: vi.fn(() => Promise.resolve({ status: "running" })),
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

// 可透传 mock：把 batch props 渲染成真实按钮（验证 ChatPanel 层 toggle/badge 逻辑）。
vi.mock("../SessionList/SessionList.js", () => ({
  SessionList: (props: Record<string, unknown>) =>
    React.createElement(
      "div",
      { "data-testid": "session-list" },
      (props.onToggleBatchPanel
        ? React.createElement(
          "button",
          {
            "data-testid": "batch-panel-toggle",
            disabled: (props.batchRunningCount as number ?? 0) === 0,
            onClick: props.onToggleBatchPanel as () => void,
          },
          `toggle:${props.batchRunningCount as number ?? 0}:${props.batchPanelOpen === true ? "open" : "closed"}`,
          (props.batchRunningCount as number ?? 0) > 0
            ? React.createElement("span", { "data-testid": "batch-panel-badge" }, String(props.batchRunningCount))
            : null,
        )
        : null),
    ),
}));

vi.mock("../ToolResultCard/ToolResultCard.js", () => ({
  ToolResultCard: (props: ToolResultItem) =>
    React.createElement("div", { "data-testid": "tool-result-card" }, props.display),
}));

function renderChatPanel(device: DeviceType = "desktop") {
  return render(
    React.createElement(
      DeviceContext.Provider,
      { value: device },
      React.createElement(ChatPanel, {}),
    ),
  );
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

function startBatch(rootRequest = "规划 10 个页面") {
  act(() => {
    getCallbacks().onBatchProgress!({
      type: "batch_start", batchId: "b1", rootRequest,
      taskCount: 3, concurrency: 2,
    });
  });
}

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

describe("Phase5 标题 ▾ 下拉 popover", () => {
  it("无任务时 toggle 置灰（disabled），popover 不出现", () => {
    renderChatPanel();
    const toggle = screen.getByTestId("batch-panel-toggle");
    expect((toggle as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByTestId("batch-panel-popover")).not.toBeInTheDocument();
  });

  it("batch_start 后 toggle 显示 running 数 badge；点击打开 popover 显示完整任务树", async () => {
    renderChatPanel();
    await sendMessage("规划 10 个页面");
    startBatch();
    const toggle = screen.getByTestId("batch-panel-toggle");
    expect((toggle as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByTestId("batch-panel-badge")).toBeInTheDocument();
    // popover 默认关闭
    expect(screen.queryByTestId("batch-panel-popover")).not.toBeInTheDocument();
    fireEvent.click(toggle);
    const popover = screen.getByTestId("batch-panel-popover");
    expect(popover).toBeInTheDocument();
    // 复用完整任务树
    expect(popover.querySelector('[data-testid="batch-progress-panel"]')).not.toBeNull();
  });

  it("再点 toggle 关闭 popover", async () => {
    renderChatPanel();
    await sendMessage("规划 10 个页面");
    startBatch();
    const toggle = screen.getByTestId("batch-panel-toggle");
    fireEvent.click(toggle);
    expect(screen.getByTestId("batch-panel-popover")).toBeInTheDocument();
    fireEvent.click(toggle);
    expect(screen.queryByTestId("batch-panel-popover")).not.toBeInTheDocument();
  });

  it("点外部 overlay 关闭 popover", async () => {
    renderChatPanel();
    await sendMessage("规划 10 个页面");
    startBatch();
    fireEvent.click(screen.getByTestId("batch-panel-toggle"));
    expect(screen.getByTestId("batch-panel-popover")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("batch-panel-overlay"));
    expect(screen.queryByTestId("batch-panel-popover")).not.toBeInTheDocument();
  });

  it("ESC 关闭 popover", async () => {
    renderChatPanel();
    await sendMessage("规划 10 个页面");
    startBatch();
    fireEvent.click(screen.getByTestId("batch-panel-toggle"));
    expect(screen.getByTestId("batch-panel-popover")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("batch-panel-popover")).not.toBeInTheDocument();
  });

  it("移动端同样可用（toggle + popover）", async () => {
    renderChatPanel("mobile");
    await sendMessage("规划 10 个页面");
    startBatch();
    fireEvent.click(screen.getByTestId("batch-panel-toggle"));
    expect(screen.getByTestId("batch-panel-popover")).toBeInTheDocument();
  });
});
