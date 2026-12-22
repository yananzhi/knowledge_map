/**
 * Layout.edit-mode-streaming.test.tsx — 回归：进入地图编辑模式不得中断正在运行的 LLM turn。
 *
 * 并发改造后，手动地图写与 Agent 写通过域锁串行，进入编辑模式只是切换本地 UI 状态，
 * 不应该再向 /abort 发请求或清空流状态。本用例走真实 Layout 状态 + 真实 ChatPanel：
 * 发送消息进入流式 → 点编辑模式 → 流仍在、signal 未 abort、未调用 apiAbortChat。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, waitFor, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";
import React, { useState } from "react";
import { DeviceContext, type DeviceType } from "../../contexts/DeviceContext.js";
import { DeploymentModeContext } from "../../contexts/DeploymentModeContext.js";
import type { StreamCallbacks } from "../../services/transport.js";

const mockProps: Record<string, Record<string, unknown>> = {};
let capturedCallbacks: StreamCallbacks | null = null;
let capturedSignal: AbortSignal | null = null;

function createStub(name: string) {
  const Stub = React.forwardRef<unknown, Record<string, unknown>>(function Stub(props, _ref) {
    mockProps[name] = props;
    return React.createElement("div", { "data-testid": name });
  });
  Stub.displayName = name;
  return Stub;
}

vi.mock("../KnowledgeMap/KnowledgeMap.js", () => ({
  KnowledgeMap: React.forwardRef(function KnowledgeMapStub(props: Record<string, unknown>, ref: React.Ref<unknown>) {
    mockProps["KnowledgeMap"] = props;
    React.useImperativeHandle(ref, () => ({
      zoomToNode: vi.fn(),
      getNodesForSearch: () => ({}),
      getLocalGuidance: () => null,
      updateNodeGuidance: vi.fn(),
    }));
    return React.createElement("div", { "data-testid": "KnowledgeMap" });
  }),
}));

vi.mock("../LeftSidebar/LeftSidebar.js", () => ({
  LeftSidebar: (props: Record<string, unknown>) => {
    mockProps["LeftSidebar"] = props;
    return React.createElement(
      "button",
      {
        "data-testid": "edit-mode-toggle",
        onClick: () => (props.onEditModeToggle as (() => void) | undefined)?.(),
      },
      "编辑模式",
    );
  },
}));

vi.mock("../SettingsPanel/SettingsPanel.js", () => ({ SettingsPanel: createStub("SettingsPanel") }));
vi.mock("../ProfilePanel/ProfilePanel.js", () => ({ ProfilePanel: createStub("ProfilePanel") }));
vi.mock("../HistoryPanel/HistoryPanel.js", () => ({ HistoryPanel: createStub("HistoryPanel") }));
vi.mock("../SkillsPanel/SkillsPanel.js", () => ({ SkillsPanel: createStub("SkillsPanel") }));
vi.mock("../ImportModal/ImportModal.js", () => ({ ImportModal: createStub("ImportModal") }));
vi.mock("../TabBar/TabBar.js", () => ({ TabBar: createStub("TabBar") }));
vi.mock("../PageViewer/PageViewer.js", () => ({ PageViewer: createStub("PageViewer") }));
vi.mock("../MobileBottomNav/MobileBottomNav.js", () => ({
  MobileBottomNav: createStub("MobileBottomNav"),
  MoreActionSheet: createStub("MoreActionSheet"),
  MobileView: {},
}));
vi.mock("../MobileHeader/MobileHeader.js", () => ({ MobileHeader: createStub("MobileHeader") }));

vi.mock("../../services/api/index.js", () => ({
  apiAbortChat: vi.fn(() => Promise.resolve({ aborted: true })),
  apiGetSessionCacheStats: vi.fn(() => Promise.resolve(null)),
  apiSendMessage: vi.fn((...args: unknown[]) => {
    capturedCallbacks = args[2] as StreamCallbacks;
    capturedSignal = [...args].reverse().find((arg) => arg instanceof AbortSignal) as AbortSignal | undefined ?? null;
    return new Promise<void>(() => {});
  }),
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
  apiGetViewState: vi.fn().mockResolvedValue({
    viewState: { version: 1, collapsedNodeIds: [], globalUpdatedAt: null, bySession: {} },
  }),
  apiPutViewState: vi.fn().mockResolvedValue({ viewState: {} }),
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
  apiGetTurnStatus: vi.fn(() => Promise.resolve({ status: "idle" })),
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

vi.mock("../../hooks/usePersistedState.js", () => ({
  usePersistedState: function (_key: string, defaultValue: unknown) {
    return useState(defaultValue);
  },
}));

vi.mock("../../services/config.js", () => ({ getUserId: () => "test-user" }));

function TestWrapper({ device, children }: { device: DeviceType; children?: React.ReactNode }) {
  return React.createElement(
    DeploymentModeContext.Provider,
    { value: "server" },
    React.createElement(DeviceContext.Provider, { value: device }, children),
  );
}

import { Layout } from "./Layout.js";
import { _clearRemountCache } from "../ChatPanel/ChatPanel.js";

async function waitForChatReady() {
  await waitFor(() => {
    expect(screen.queryByText(/你好/)).toBeTruthy();
  });
}

describe("Layout：进入编辑模式不中断正在运行的 LLM turn", () => {
  beforeEach(() => {
    for (const key of Object.keys(mockProps)) delete mockProps[key];
    localStorage.clear();
    localStorage.setItem("study_ai_last_session_localhost", "session-a");
    capturedCallbacks = null;
    capturedSignal = null;
    _clearRemountCache();
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    capturedCallbacks = null;
    capturedSignal = null;
    _clearRemountCache();
  });

  it("流式进行中点编辑模式：不 abort、不调用 /abort、流状态保留", async () => {
    const { apiAbortChat } = await import("../../services/api/index.js");
    const abortMock = vi.mocked(apiAbortChat);

    render(
      React.createElement(TestWrapper, { device: "desktop" },
        React.createElement(Layout, { onLogout: vi.fn() }),
      ),
    );
    await waitForChatReady();

    const textarea = await screen.findByPlaceholderText(/输入消息|请输入|message/i);
    await act(async () => {
      fireEvent.change(textarea, { target: { value: "hello" } });
    });
    const sendButton = await screen.findByLabelText("发送消息");
    await act(async () => {
      fireEvent.click(sendButton);
    });

    await waitFor(() => {
      expect(capturedCallbacks).not.toBeNull();
      expect(capturedSignal).not.toBeNull();
    });
    expect(capturedSignal!.aborted).toBe(false);
    expect(screen.getByTitle("停止生成")).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByTestId("edit-mode-toggle"));
    });

    await waitFor(() => {
      expect((mockProps["KnowledgeMap"] ?? {}).editMode).toBe(true);
    });
    expect(capturedSignal!.aborted).toBe(false);
    expect(abortMock).not.toHaveBeenCalled();
    expect(screen.getByTitle("停止生成")).toBeInTheDocument();
  });
});
