/**
 * ChatPanel.validation-warning.test.tsx — `html_validation_warning` 事件渲染。
 *
 * 真机事故：视觉审核 degraded/skipped 时后端确实 yield 了事件
 * （agent-flow S4.1 块），但前端 transport 根本没分发、ChatPanel 也没渲染 ⇒
 * 用户在 UI 上完全看不到审核结论，只能"感觉好像没有验证"。
 * 本文件锁住"事件 → 横幅 → 关闭"整条可见链路。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, fireEvent, within } from "@testing-library/react";
import "@testing-library/jest-dom";
import userEvent from "@testing-library/user-event";
import React from "react";
import { DeviceContext, type DeviceType } from "../../contexts/DeviceContext.js";
import { ChatPanel, _clearRemountCache } from "./ChatPanel.js";
import type { StreamCallbacks } from "../../services/transport.js";

let capturedCallbacks: StreamCallbacks | null = null;

vi.mock("../../services/api/index.js", () => ({
  apiAbortChat: vi.fn(() => Promise.resolve({ aborted: true })),
  apiGetSessionCacheStats: vi.fn(() => Promise.resolve(null)),
  apiSendMessage: vi.fn((_userId: string, _message: string, callbacks: StreamCallbacks) => {
    capturedCallbacks = callbacks;
    return new Promise<void>(() => {});
  }),
  apiListSessions: vi.fn(() => Promise.resolve({ sessions: [] })),
  apiGetSession: vi.fn(() => Promise.resolve({ session: null })),
  apiCreateSession: vi.fn(() =>
    Promise.resolve({ session: { id: "session-new", messages: [], created_at: "2026-01-03T00:00:00Z" } }),
  ),
  apiActivateSession: vi.fn(() => Promise.resolve({ success: true })),
  apiDeleteSession: vi.fn(() => Promise.resolve({ success: true })),
  apiUpdateSessionTitle: vi.fn(() => Promise.resolve({ success: true })),
  apiGetChatRevision: vi.fn(() => Promise.resolve(0)),
  apiGetTurnStatus: vi.fn(() => Promise.resolve({ status: "idle" })),
  apiGetGuidance: vi.fn(() => Promise.resolve({ words: [], is_fallback: true })),
  apiGetPendingAsk: vi.fn(() => Promise.resolve({ ask: null })),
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

function renderChatPanel(device: DeviceType = "desktop") {
  return render(
    React.createElement(
      DeviceContext.Provider,
      { value: device },
      React.createElement(ChatPanel, {}),
    ),
  );
}

async function waitForLoad() {
  await waitFor(() => {
    expect(screen.queryByTestId("session-list")).toBeTruthy();
  }, { timeout: 3000 });
}

async function sendMessage(text: string) {
  const user = userEvent.setup();
  const textarea = screen.getByPlaceholderText(/输入消息/);
  fireEvent.change(textarea, { target: { value: text } });
  await user.click(screen.getByRole("button", { name: "发送消息" }));
  await waitFor(() => {
    expect(capturedCallbacks).not.toBeNull();
  });
}

describe("ChatPanel validation warning banner", () => {
  beforeEach(() => {
    _clearRemountCache();
    capturedCallbacks = null;
    localStorage.clear();
    vi.clearAllMocks();
  });

  it("同节点重复报告替换，HTML 成功清除旧错误", async () => {
    renderChatPanel();
    await waitForLoad();
    await sendMessage("修改页面");
    capturedCallbacks!.onValidationWarning!({ node_id: "n1", errors: ["旧错误"] });
    capturedCallbacks!.onValidationWarning!({ node_id: "n1", errors: ["新错误"] });
    await waitFor(() => expect(screen.queryByText(/旧错误/)).toBeNull());
    expect(screen.getByText(/新错误/)).toBeInTheDocument();
    capturedCallbacks!.onValidationWarning!({ node_id: "n1", errors: [] });
    await waitFor(() => expect(screen.queryByTestId("validation-warning-banner")).toBeNull());
  });

  it.each(["desktop", "mobile"] as const)("%s：HTML 通过不清除其他来源/文件的问题", async device => {
    renderChatPanel(device);
    await waitForLoad();
    await sendMessage("修改页面");
    const emit = capturedCallbacks!.onValidationWarning!;
    emit({ node_id: "n1", filename: "a.html", source: "html", errors: ["HTML旧错误"] });
    emit({ node_id: "n1", filename: "a.html", source: "visual", errors: ["视觉仍有问题"] });
    emit({ node_id: "n1", filename: "b.html", source: "html", errors: ["另一文件仍有问题"] });
    emit({ node_id: "n1", filename: "a.html", source: "html", status: "fixed", errors: [] });
    await waitFor(() => expect(screen.queryByText(/HTML旧错误/)).toBeNull());
    expect(screen.getByText(/视觉仍有问题/)).toBeInTheDocument();
    expect(screen.getByText(/另一文件仍有问题/)).toBeInTheDocument();
  });

  it("V1: 无事件 ⇒ 横幅不出现（不打扰正常对话）", async () => {
    renderChatPanel();
    await waitForLoad();
    expect(screen.queryByTestId("validation-warning-banner")).toBeNull();
  });

  it("V2: 收到 html_validation_warning ⇒ 横幅出现并展示错误文本", async () => {
    renderChatPanel();
    await waitForLoad();
    await sendMessage("生成页面");
    await waitFor(() => {
      expect(capturedCallbacks?.onValidationWarning).toBeDefined();
    });
    capturedCallbacks!.onValidationWarning!({
      node_id: "n1",
      errors: ["视觉审核未能完成：模型输出无法解析"],
    });
    await waitFor(() => {
      expect(screen.getByTestId("validation-warning-banner")).toBeInTheDocument();
    });
    expect(screen.getByText(/模型输出无法解析/)).toBeInTheDocument();
  });

  it("V3: 多个节点各报一次 ⇒ 累积展示（不互相覆盖）", async () => {
    renderChatPanel();
    await waitForLoad();
    await sendMessage("生成页面");
    await waitFor(() => {
      expect(capturedCallbacks?.onValidationWarning).toBeDefined();
    });
    capturedCallbacks!.onValidationWarning!({ node_id: "n1", errors: ["第一条问题"] });
    capturedCallbacks!.onValidationWarning!({ node_id: "n2", errors: ["第二条问题"] });
    await waitFor(() => {
      expect(screen.getByText(/第二条问题/)).toBeInTheDocument();
    });
    // 第一条仍在：累积而非覆盖
    expect(screen.getByText(/第一条问题/)).toBeInTheDocument();
  });

  it("V4: 点 ✕ ⇒ 横幅整体关闭", async () => {
    const user = userEvent.setup();
    renderChatPanel();
    await waitForLoad();
    await sendMessage("生成页面");
    await waitFor(() => {
      expect(capturedCallbacks?.onValidationWarning).toBeDefined();
    });
    capturedCallbacks!.onValidationWarning!({ node_id: "n1", errors: ["某条问题"] });
    await waitFor(() => {
      expect(screen.getByTestId("validation-warning-banner")).toBeInTheDocument();
    });
    const banner = screen.getByTestId("validation-warning-banner");
    await user.click(within(banner).getByRole("button"));
    await waitFor(() => {
      expect(screen.queryByTestId("validation-warning-banner")).toBeNull();
    });
  });
});
