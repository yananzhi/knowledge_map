/**
 * Layout.quiz-eval-submit.test.tsx — 测验页评估消息事件层全链路用例。
 *
 * 覆盖链路（真实接线，不 mock 中间环节）：
 *   测验页 iframe 发 evaluate_answers postMessage
 *     → PageViewer.handleMessage → onSubmitAnswers（= useLayoutState.handleSubmitAnswers，真实 hook）
 *     → 组装评估消息文本 → chatPanelRef.sendMessage（= 真实 ChatPanel imperative handle）
 *     → 闲时直发 apiSendMessage / 忙时排队 → 上一轮 onDone 后自动补发 → apiSendMessage 收到
 *
 * 为什么必须有这一层：ChatPanel.test.tsx 的"忙时排队补发"用例只覆盖了
 * `ref.sendMessage` 之后（机制层），没有覆盖"评估消息从 postMessage 到
 * sendMessage"这一段事件层接线。§2 的事故恰恰丢在这一段（忙时静默丢弃），
 * 少了这一层，"点了评估、后端无请求"仍可能悄悄复发。
 *
 * 脚手架要点（照抄 Layout.search-open.test.tsx + ChatPanel.test.tsx）：
 *  - ChatPanel + PageViewer + TabBar 用真实组件（不 mock），要测的就是它仨
 *    之间的真实接线；其余重型子组件（KnowledgeMap 等）stub 掉。真实 PageViewer
 *    在 server 模式下渲染 iframe（url），postMessage 走 window 事件。
 *  - tabs/activeTabId 经 usePersistedState mock 工厂内建 quiz tab 种子
 *    （Layout 只在有 page tab 时才渲染 PageViewer；mock 回纯 useState 后
 *    localStorage 种子无效，必须在 mock 层给初始值）。
 *  - ChatPanel 依赖的会话/发送 API 照抄 ChatPanel.test.tsx 的 mock 套路，
 *    apiSendMessage mock 成"永不 resolve"来模拟忙。
 *
 * 见 plan/tmp/todo/2026-09-08-quiz-eval-message-drop-todo.md §4 第一项。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React, { useState } from "react";
import { DeviceContext, type DeviceType } from "../../contexts/DeviceContext.js";
import { DeploymentModeContext } from "../../contexts/DeploymentModeContext.js";
import type { StreamCallbacks } from "../../services/transport.js";

// ---------------------------------------------------------------------------
// Captured callbacks — set by the mock apiSendMessage（照抄 ChatPanel.test.tsx）
// ---------------------------------------------------------------------------

let capturedCallbacks: StreamCallbacks | null = null;

function getCallbacks(): StreamCallbacks {
  if (!capturedCallbacks) throw new Error("apiSendMessage was not called yet");
  return capturedCallbacks;
}

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

function createStub(name: string) {
  const Stub = React.forwardRef<unknown, Record<string, unknown>>(function Stub(props, _ref) {
    return React.createElement("div", { "data-testid": name });
  });
  Stub.displayName = name;
  return Stub;
}

vi.mock("../KnowledgeMap/KnowledgeMap.js", () => ({ KnowledgeMap: createStub("KnowledgeMap") }));
vi.mock("../LeftSidebar/LeftSidebar.js", () => ({ LeftSidebar: createStub("LeftSidebar") }));
vi.mock("../SettingsPanel/SettingsPanel.js", () => ({ SettingsPanel: createStub("SettingsPanel") }));
vi.mock("../ProfilePanel/ProfilePanel.js", () => ({ ProfilePanel: createStub("ProfilePanel") }));
vi.mock("../HistoryPanel/HistoryPanel.js", () => ({ HistoryPanel: createStub("HistoryPanel") }));
vi.mock("../SkillsPanel/SkillsPanel.js", () => ({ SkillsPanel: createStub("SkillsPanel") }));
vi.mock("../ImportModal/ImportModal.js", () => ({ ImportModal: createStub("ImportModal") }));
vi.mock("../MobileBottomNav/MobileBottomNav.js", () => {
  const Stub = createStub("MobileBottomNav");
  return { MobileBottomNav: Stub, MoreActionSheet: createStub("MoreActionSheet"), MobileView: {} };
});
vi.mock("../MobileHeader/MobileHeader.js", () => ({ MobileHeader: createStub("MobileHeader") }));
// NOTE: ChatPanel + PageViewer + TabBar 故意不 mock —— 要测的就是它仨之间的真实接线。

vi.mock("../../services/api/index.js", () => ({
  apiBatchDeleteNodes: vi.fn().mockResolvedValue(undefined),
  apiExportSubtree: vi.fn().mockResolvedValue({}),
  apiExportFullMap: vi.fn().mockResolvedValue({}),
  apiRevertToCommit: vi.fn().mockResolvedValue({ success: true, warnings: [] }),
  apiCheckGitStatus: vi.fn().mockResolvedValue({ gitAvailable: true }),
  apiListCommits: vi.fn().mockResolvedValue({ commits: [] }),
  buildHistoryFileUrl: vi.fn().mockReturnValue("/api/history/fake"),
  apiGetMapRevision: vi.fn().mockResolvedValue(0),
  apiGetPageVersions: vi.fn().mockResolvedValue({}),
  apiGetNodeGuidance: vi.fn().mockResolvedValue({ words: [], is_fallback: true, node_label: "x", generated_at: "", generated_for: {} }),
  apiSearchContent: vi.fn().mockResolvedValue([]),
  apiGetViewState: vi.fn().mockResolvedValue({ viewState: {} }),
  apiPutViewState: vi.fn().mockImplementation(async () => ({ viewState: {} })),
  // ChatPanel 真实组件依赖的会话/发送 API（照抄 ChatPanel.test.tsx 的 mock 套路）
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
  apiGetSession: vi.fn((_userId: string, sessionId: string) => Promise.resolve({
    session: sessionId === "session-a"
      ? { id: "session-a", title: "Session A", created_at: "2026-01-01T00:00:00Z", messages: [] }
      : null,
  })),
  apiCreateSession: vi.fn(() =>
    Promise.resolve({ session: { id: "session-a", messages: [], created_at: "2026-01-01T00:00:00Z" } }),
  ),
  apiActivateSession: vi.fn(() => Promise.resolve({ success: true })),
  apiDeleteSession: vi.fn(() => Promise.resolve({ success: true })),
  apiUpdateSessionTitle: vi.fn(() => Promise.resolve({ success: true })),
  apiGetChatRevision: vi.fn(() => Promise.resolve(0)),
  apiGetTurnStatus: vi.fn(() => Promise.resolve({ status: "running" })),
  apiGetPendingAsk: vi.fn(() => Promise.resolve({ ask: null })),
  apiGetBatchProgress: vi.fn(() => Promise.resolve({})),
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

vi.mock("../../hooks/usePageVersionPoller.js", () => ({
  usePageVersionPoller: vi.fn(),
}));

vi.mock("../../services/config.js", () => ({ getUserId: () => "test-user" }));

vi.mock("../../hooks/usePersistedState.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../hooks/usePersistedState.js")>();
  return {
    ...actual,
    usePersistedState: function (key: string, defaultValue: unknown) {
      // quiz tab 种子：Layout 的 tabs/activeTabId 走真实 usePersistedState，
      // 其余 key 保持 mock 行为（纯 useState，防 localStorage 交叉污染）。
      if (key === "knowledge-world:ui:test-user:tabs") {
        return actual.usePersistedState(key, [
          { id: "map", title: "知识地图" },
          { id: "quiz-tab", title: "摸底卷", url: "/api/pages/test-user/math-quiz/quiz.html" },
        ]);
      }
      if (key === "knowledge-world:ui:test-user:activeTabId") {
        return actual.usePersistedState(key, "quiz-tab");
      }
      return useState(defaultValue);
    },
  };
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function TestWrapper({ device, children }: { device: DeviceType; children?: React.ReactNode }) {
  return React.createElement(
    DeploymentModeContext.Provider,
    { value: "server" },
    React.createElement(DeviceContext.Provider, { value: device }, children),
  );
}

import { Layout } from "../Layout/Layout.js";
import { _clearRemountCache } from "../ChatPanel/ChatPanel.js";

/**
 * 等 Layout + 真实 ChatPanel 挂载完成。
 * ChatPanel.test.tsx 的 waitForLoad 照抄（greeting 即空会话已载入）；
 * 真实 SessionList 无 session-list testid，故只认 greeting。
 */
async function waitForChatReady() {
  await waitFor(() => {
    expect(screen.queryByText(/你好/)).toBeTruthy();
  });
}

/** 再等 activeSessionId 落定（loadSession 异步完成后才可直发，否则走建会话分支）。 */
async function waitForSessionActive() {
  const { apiGetSession } = await import("../../services/api/index.js");
  await waitFor(() => {
    expect(vi.mocked(apiGetSession)).toHaveBeenCalled();
  });
  await act(async () => {});
}

/**
 * quiz tab 已由 usePersistedState mock 工厂内建为 active（见上）。
 * 本用例不再需要"切 tab"：种子即 active，PageViewer 初始即挂载。
 */

/** 等待真实 PageViewer 挂载（iframe 出现），再发 postMessage。 */
async function waitForPageViewer() {
  await waitFor(() => {
    expect(document.querySelector("iframe")).toBeTruthy();
  });
}

/** 模拟测验页 iframe 发 evaluate_answers postMessage（真实 window 事件）。 */
function postEvaluateAnswers() {
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: {
          action: "evaluate_answers",
          payload: { answers: { Q1: "B" }, nodeId: "math-quiz", htmlFile: "quiz.html" },
        },
        origin: window.location.origin,
      }),
    );
  });
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("study_ai_last_session_localhost", "session-a");
  capturedCallbacks = null;
  _clearRemountCache();
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  capturedCallbacks = null;
  _clearRemountCache();
});

// =============================================================================
// Tests
// =============================================================================

describe("Layout：测验页评估消息事件层全链路", () => {
  it("闲时点评估：postMessage → 组装消息 → 直发后端（apiSendMessage 收到评估文本）", async () => {
    const { apiSendMessage } = await import("../../services/api/index.js");
    const sendMock = vi.mocked(apiSendMessage);

    render(
      React.createElement(TestWrapper, { device: "desktop" },
        React.createElement(Layout, { onLogout: vi.fn() }),
      ),
    );
    await waitForChatReady();
    await waitForSessionActive();
    await waitForPageViewer();
    const base = sendMock.mock.calls.length;

    postEvaluateAnswers();

    await waitFor(() => expect(sendMock.mock.calls.length).toBe(base + 1));
    const sentText = sendMock.mock.calls[base][1] as string;
    expect(sentText).toContain("math-quiz");
    expect(sentText).toContain("quiz.html");
    expect(sentText).toContain("Q1");
  });

  it("忙时点评估不丢失：排队，上一轮结束后自动补发，后端收到", async () => {
    const { apiSendMessage } = await import("../../services/api/index.js");
    const sendMock = vi.mocked(apiSendMessage);

    render(
      React.createElement(TestWrapper, { device: "desktop" },
        React.createElement(Layout, { onLogout: vi.fn() }),
      ),
    );
    await waitForChatReady();
    await waitForSessionActive();
    await waitForPageViewer();
    const base = sendMock.mock.calls.length;

    // 先让 ChatPanel 忙起来：闲时点一次评估（mock 永不 resolve，模拟上一轮未结束）
    postEvaluateAnswers();
    await waitFor(() => expect(sendMock.mock.calls.length).toBe(base + 1));

    // 忙时再点一次评估：不得丢失，也不得立即发出（排队）
    postEvaluateAnswers();
    // 给 React 一个 flush 机会：若实现退化为"忙时直发"，这里会多一次调用
    await act(async () => {});
    expect(sendMock.mock.calls.length).toBe(base + 1);

    // 上一轮结束 → 自动补发排队的评估消息 → 后端收到
    await act(async () => {
      getCallbacks().onDone({});
    });
    await waitFor(() => expect(sendMock.mock.calls.length).toBe(base + 2));
    const flushedText = sendMock.mock.calls[base + 1][1] as string;
    expect(flushedText).toContain("math-quiz");
    expect(flushedText).toContain("quiz.html");
  });
});
