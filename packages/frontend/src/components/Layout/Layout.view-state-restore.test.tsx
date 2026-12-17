/**
 * Layout.view-state-restore.test.tsx — 双浏览器场景的布局级集成复现用例。
 *
 * 用户报障：浏览器 1 选会话 A → 浏览器 2 全新打开 → 仍然是新会话，没有恢复。
 * 本文件用"新浏览器首次打开"的视角复现：localStorage 为空（无 LS_KEY），
 * 后端 view-state 里有会话 A 的快照（选点 + 最后一页），断言 Layout 挂载后：
 *   1. 调过 GET view-state（挂载拉取真实发生）；
 *   2. ChatPanel 经 loadSessionById 切到会话 A（调 apiGetSession("session-a") 并渲染其消息）；
 *   3. KnowledgeMap 收到 selectedNodeId（选点恢复）；
 *   4. TabBar/PageViewer 出现 lastPage（最后一页恢复）。
 * 外加回访浏览器用例：本机 LS_KEY 存在时也跟随远端最新（用户决策 2026-09-23：
 * “打开就以最新为准”，Chrome 带自己历史 LS 时同样收敛到后端状态）。
 *
 * 脚手架照抄 Layout.search-open.test.tsx，唯两处不同：
 *   1. ChatPanel 用真实组件（要测的就是 Layout→ChatPanel 的 loadSessionById 接线）；
 *   2. api barrel 补齐 ChatPanel 挂载所需的会话/配置 mock（照抄 ChatPanel.test.tsx）。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React, { useState } from "react";
import { DeviceContext, type DeviceType } from "../../contexts/DeviceContext.js";
import { DeploymentModeContext } from "../../contexts/DeploymentModeContext.js";

const mockProps: Record<string, Record<string, unknown>> = {};

const FAKE_NODES: Record<string, Record<string, unknown>> = {
  math: {
    id: "math", label: "数学", parent: "root", status: "unvisited", node_type: "knowledge",
    children: [], relations: [], level: "general", tags: [],
    has_html: true, html_files: ["intro.html"], html_file: "intro.html",
  },
  root: {
    id: "root", label: "知识地图", parent: undefined, status: "unvisited", node_type: "knowledge",
    children: ["math"], relations: [], level: "general", tags: [], has_html: false,
  },
};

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
      getNodesForSearch: () => FAKE_NODES,
      getLocalGuidance: () => null,
      updateNodeGuidance: vi.fn(),
    }));
    return React.createElement("div", { "data-testid": "KnowledgeMap" });
  }),
}));

// ChatPanel 故意用真实组件——要测的就是 Layout→ChatPanel 的 loadSessionById 接线。
vi.mock("../LeftSidebar/LeftSidebar.js", () => ({ LeftSidebar: createStub("LeftSidebar") }));
vi.mock("../SettingsPanel/SettingsPanel.js", () => ({ SettingsPanel: createStub("SettingsPanel") }));
vi.mock("../ProfilePanel/ProfilePanel.js", () => ({ ProfilePanel: createStub("ProfilePanel") }));
vi.mock("../HistoryPanel/HistoryPanel.js", () => ({ HistoryPanel: createStub("HistoryPanel") }));
vi.mock("../SkillsPanel/SkillsPanel.js", () => ({ SkillsPanel: createStub("SkillsPanel") }));
vi.mock("../ImportModal/ImportModal.js", () => ({ ImportModal: createStub("ImportModal") }));
vi.mock("../TabBar/TabBar.js", () => ({ TabBar: createStub("TabBar") }));
vi.mock("../PageViewer/PageViewer.js", () => ({ PageViewer: createStub("PageViewer") }));
vi.mock("../SessionList/SessionList.js", () => ({ SessionList: createStub("SessionList") }));
vi.mock("../ToolResultCard/ToolResultCard.js", () => ({ ToolResultCard: createStub("ToolResultCard") }));
vi.mock("../NoteViewer/NoteViewer.js", () => ({ NoteViewer: createStub("NoteViewer") }));
vi.mock("../MobileBottomNav/MobileBottomNav.js", () => ({
  MobileBottomNav: createStub("MobileBottomNav"),
  MoreActionSheet: createStub("MoreActionSheet"),
  MobileView: {},
}));
vi.mock("../MobileHeader/MobileHeader.js", () => ({ MobileHeader: createStub("MobileHeader") }));

/** 浏览器 1 留下的后端快照：会话 A + 选点 math + 最后看的 intro 页 */
const SERVER_SNAPSHOT = {
  viewState: {
    version: 1,
    collapsedNodeIds: ["root"],
    activeSessionId: "session-a",
    globalUpdatedAt: "2026-09-23T10:00:00.000Z",
    bySession: {
      "session-a": {
        selectedNodeId: "math",
        lastPage: {
          tabId: "page-1",
          title: "分数",
          url: "/api/pages/test-user/math/intro.html",
          type: "page",
          nodeId: "math",
          htmlFile: "intro.html",
        },
        activeTabId: "page-1",
        updatedAt: "2026-09-23T10:00:00.000Z",
      },
    },
  },
};

const apiGetViewState = vi.fn();
const apiPutViewState = vi.fn();
const apiGetSession = vi.fn();
const apiActivateSession = vi.fn();
const apiReadNote = vi.fn();

vi.mock("../../services/api/index.js", () => ({
  apiBatchDeleteNodes: vi.fn().mockResolvedValue(undefined),
  apiExportSubtree: vi.fn().mockResolvedValue({}),
  apiExportFullMap: vi.fn().mockResolvedValue({}),
  apiRevertToCommit: vi.fn().mockResolvedValue({ success: true, warnings: [] }),
  apiCheckGitStatus: vi.fn().mockResolvedValue({ gitAvailable: true }),
  buildHistoryFileUrl: vi.fn().mockReturnValue("/api/history/fake"),
  apiGetMapRevision: vi.fn().mockResolvedValue(0),
  apiGetNodeGuidance: vi.fn().mockResolvedValue({ words: [], is_fallback: true, node_label: "x", generated_at: "", generated_for: {} }),
  apiSearchContent: vi.fn().mockResolvedValue([]),
  apiGetPageVersions: vi.fn().mockResolvedValue({ "math/intro.html": "1-2" }),
  apiGetViewState: (...args: unknown[]) => apiGetViewState(...args),
  apiPutViewState: (...args: unknown[]) => apiPutViewState(...args),
  apiReadNote: (...args: unknown[]) => apiReadNote(...args),
  apiListSessions: vi.fn(() => Promise.resolve({
    sessions: [
      { id: "session-a", title: "Session A", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", message_count: 2, archived: false },
      { id: "session-b", title: "Session B", created_at: "2026-01-02T00:00:00Z", updated_at: "2026-01-02T00:00:00Z", message_count: 0, archived: false },
    ],
  })),
  apiGetSession: (...args: unknown[]) => apiGetSession(...args),
  apiCreateSession: vi.fn(() => Promise.resolve({ session: { id: "session-new", messages: [], created_at: "2026-01-03T00:00:00Z" } })),
  apiActivateSession: (...args: unknown[]) => apiActivateSession(...args),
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
  apiSendMessage: vi.fn(() => new Promise<void>(() => {})),
  apiGetSessionCacheStats: vi.fn(() => Promise.resolve(null)),
}));

vi.mock("../../services/config.js", () => ({ getUserId: () => "test-user" }));

vi.mock("../../hooks/usePersistedState.js", () => ({
  usePersistedState: function (_key: string, defaultValue: unknown) {
    return useState(defaultValue);
  },
}));

function TestWrapper({ device, children }: { device: DeviceType; children?: React.ReactNode }) {
  return React.createElement(
    DeploymentModeContext.Provider,
    { value: "server" },
    React.createElement(DeviceContext.Provider, { value: device }, children),
  );
}

import { Layout } from "../Layout/Layout.js";
import { _clearRemountCache } from "../ChatPanel/ChatPanel.js";

function renderFreshBrowser() {
  render(
    React.createElement(TestWrapper, { device: "desktop" },
      React.createElement(Layout, { onLogout: vi.fn() }),
    ),
  );
}

describe("Layout：新浏览器首次打开 → 恢复远端视图（双浏览器复现）", () => {
  beforeEach(() => {
    for (const key of Object.keys(mockProps)) delete mockProps[key];
    localStorage.clear();
    // ChatPanel 的模块级 remount 缓存只在同页 desktop/mobile 切换时有效，
    // 跨用例必须清，否则上一个用例的会话会“泄漏”到下一个（模拟跨浏览器必须隔离）。
    _clearRemountCache();
    apiGetViewState.mockReset().mockResolvedValue(SERVER_SNAPSHOT);
    apiReadNote.mockReset();
    apiPutViewState.mockReset().mockImplementation(async () => SERVER_SNAPSHOT);
    apiActivateSession.mockReset().mockResolvedValue({ success: true });
    apiGetSession.mockReset().mockImplementation(async (_userId: string, sessionId: string) => {
      if (sessionId === "session-a") {
        return {
          session: {
            id: "session-a", title: "Session A", created_at: "2026-01-01T00:00:00Z",
            messages: [
              { role: "user", content: "hello A", ts: "2026-01-01T00:00:00Z" },
              { role: "assistant", content: "hi from AI", ts: "2026-01-01T00:00:01Z" },
            ],
          },
        };
      }
      if (sessionId === "session-b") {
        return { session: { id: "session-b", title: "Session B", created_at: "2026-01-02T00:00:00Z", messages: [] } };
      }
      return { session: null };
    });
  });

  it("新浏览器：拉取远端快照 → 切到会话A → 恢复选点math → 打开最后一页", async () => {
    renderFreshBrowser();

    // 1. 挂载拉取真实发生
    await waitFor(() => {
      expect(apiGetViewState).toHaveBeenCalled();
    }, { timeout: 3000 });

    // 2. 经 loadSessionById 切到会话 A（不是新建会话）
    await waitFor(() => {
      expect(apiGetSession).toHaveBeenCalledWith("test-user", "session-a");
    }, { timeout: 3000 });
    // 会话 A 的消息渲染出来
    await waitFor(() => {
      expect(screen.getByText("hi from AI")).toBeInTheDocument();
    }, { timeout: 3000 });

    // 3. 选点恢复到 math
    await waitFor(() => {
      expect((mockProps["KnowledgeMap"] ?? {}).selectedNodeId).toBe("math");
    }, { timeout: 3000 });

    // 4. 最后一页恢复：TabBar 里有该页，PageViewer 打开它
    await waitFor(() => {
      const tabs = (mockProps["TabBar"] ?? {}).tabs as Array<{ url?: string }> | undefined;
      expect(tabs?.some((t) => t.url === "/api/pages/test-user/math/intro.html")).toBe(true);
    }, { timeout: 3000 });
    await waitFor(() => {
      expect((mockProps["PageViewer"] ?? {}).url).toBe("/api/pages/test-user/math/intro.html");
    }, { timeout: 3000 });
  });

  it("模具浏览器：lastPage 为 note 时先按 UID 验证，再恢复笔记标签", async () => {
    const noteUid = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";
    const noteTabId = `note:test-user:map-1:area-notes:${noteUid}`;
    apiGetViewState.mockResolvedValue({
      viewState: {
        ...SERVER_SNAPSHOT.viewState,
        bySession: {
          ...SERVER_SNAPSHOT.viewState.bySession,
          "session-a": {
            ...SERVER_SNAPSHOT.viewState.bySession["session-a"],
            // 远端 lastPage 只记录笔记身份，不记录本机只读选择。
            lastPage: {
              tabId: noteTabId,
              title: "面积课笔记",
              type: "note",
              noteScope: { userId: "test-user", mapId: "map-1" },
              noteNodeId: "area-notes",
              noteUid,
            },
            activeTabId: noteTabId,
          },
        },
      },
    });
    apiReadNote.mockResolvedValue({
      nodeId: "area-notes",
      noteUid,
      label: "面积课笔记",
      revision: "R1",
      markdown: "",
      assets: [],
      canWrite: true,
      linkSourceId: null,
      savedAt: null,
      history: { available: false, lastCommit: null, pending: false },
    });
    renderFreshBrowser();

    await waitFor(() => {
      expect(apiReadNote).toHaveBeenCalledWith(
        { userId: "test-user", mapId: "map-1" },
        "area-notes",
        noteUid,
      );
    }, { timeout: 3000 });
    await waitFor(() => {
      const tabs = (mockProps["TabBar"] ?? {}).tabs as Array<{
        type?: string;
        noteNodeId?: string;
        noteUid?: string;
        noteScope?: { userId: string; mapId: string | null };
      }> | undefined;
      expect(tabs?.some((tab) => (
        tab.type === "note"
        && tab.noteNodeId === "area-notes"
        && tab.noteUid === noteUid
        && tab.noteScope?.mapId === "map-1"
      ))).toBe(true);
    }, { timeout: 3000 });
    await waitFor(() => {
      expect((mockProps["NoteViewer"] ?? {}).nodeId).toBe("area-notes");
    }, { timeout: 3000 });
  });

  it("回访浏览器（本机有 LS 会话指针）：也跟随远端最新（Chrome 场景回归）", async () => {
    // 复现用户实测：Chrome 自带 LS=session-b（系统学习立体几何），
    // 远端最新是 session-a（尺规…）。用户决策“打开就以最新为准” ⇒ 必须切到 session-a。
    localStorage.setItem("study_ai_last_session_localhost", "session-b");
    renderFreshBrowser();

    await waitFor(() => {
      expect(apiGetSession).toHaveBeenCalledWith("test-user", "session-a");
    }, { timeout: 3000 });
    // 最终停留会话为远端最新（本机 LS 被远端覆盖）
    await waitFor(() => {
      expect(localStorage.getItem("study_ai_last_session_localhost")).toBe("session-a");
    }, { timeout: 3000 });
    // 选点也随远端视图恢复
    await waitFor(() => {
      expect((mockProps["KnowledgeMap"] ?? {}).selectedNodeId).toBe("math");
    }, { timeout: 3000 });
  });
});
