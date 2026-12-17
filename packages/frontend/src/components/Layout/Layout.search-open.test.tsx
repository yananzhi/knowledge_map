/**
 * Layout.search-open.test.tsx — 内容搜索"点击正文命中 → 打开**命中所在的文件**"的布局级集成用例。
 *
 * 为什么必须有这一层：`search-open-target.test.ts` 锁的是判定逻辑、`NodeSearch.test.tsx` 锁的是
 * "htmlFile 有没有传上来"，但**真正把点击落到 tab/PageViewer 上**的是 `useLayoutState`
 * 的 `handleSearchContentSelect`。少了这一层，"搜到 A 页、打开 B 页"仍可能悄悄复发。
 *
 * 见 plan/tmp/2026-09-19-content-search-open-file-design.md §6.2 的 F-17 / F-20 / F-22。
 *
 * 脚手架要点（照抄 Layout.mobile.test.tsx，但有两处**必须**不同，否则用例会假绿）：
 *  1. api mock 必须补 `apiSearchContent` / `apiGetPageVersions`；
 *  2. KnowledgeMap 的 stub 必须用 `useImperativeHandle` 暴露 `getNodesForSearch()`
 *     （现有 createStub 丢掉 ref ⇒ `knowledgeMapRef.current` 为 null ⇒ 判定永远走 no-page）。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, act, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React, { useState } from "react";
import { DeviceContext, type DeviceType } from "../../contexts/DeviceContext.js";
import { DeploymentModeContext } from "../../contexts/DeploymentModeContext.js";

const mockProps: Record<string, Record<string, unknown>> = {};

/** 多页节点：显示页 multi.html，另有 zz-extra.html（内容搜索命中它） */
const FAKE_NODES: Record<string, Record<string, unknown>> = {
  multi: {
    id: "multi",
    label: "多页节点",
    parent: "root",
    status: "unvisited",
    node_type: "knowledge",
    children: [],
    relations: [],
    level: "general",
    tags: [],
    has_html: true,
    html_files: ["multi.html", "zz-extra.html"],
    html_file: "multi.html",
  },
  root: {
    id: "root", label: "知识地图", parent: undefined, status: "unvisited", node_type: "knowledge",
    children: ["multi"], relations: [], level: "general", tags: [], has_html: false,
  },
};

const HIT = {
  nodeId: "multi",
  htmlFile: "zz-extra.html",
  title: "扩展页",
  breadcrumb: "知识地图 > 多页节点",
  snippet: "这里讲{{hit}}扩展{{/hit}}内容",
  score: 2,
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

vi.mock("../ChatPanel/ChatPanel.js", () => {
  const Stub = React.forwardRef<unknown, Record<string, unknown>>(function ChatPanelStub(props, ref) {
    mockProps["ChatPanel"] = props;
    React.useImperativeHandle(ref, () => ({
      sendMessage: vi.fn(), prefillInput: vi.fn(), refreshConfig: vi.fn(),
    }));
    return React.createElement("div", { "data-testid": "ChatPanel" });
  });
  Stub.displayName = "ChatPanel";
  return { ChatPanel: Stub };
});

vi.mock("../LeftSidebar/LeftSidebar.js", () => ({ LeftSidebar: createStub("LeftSidebar") }));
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

const apiSearchContent = vi.fn();
const apiGetPageVersions = vi.fn();

vi.mock("../../services/api/index.js", () => ({
  apiBatchDeleteNodes: vi.fn().mockResolvedValue(undefined),
  apiExportSubtree: vi.fn().mockResolvedValue({}),
  apiExportFullMap: vi.fn().mockResolvedValue({}),
  apiRevertToCommit: vi.fn().mockResolvedValue({ success: true, warnings: [] }),
  apiCheckGitStatus: vi.fn().mockResolvedValue({ gitAvailable: true }),
  buildHistoryFileUrl: vi.fn().mockReturnValue("/api/history/fake"),
  apiGetMapRevision: vi.fn().mockResolvedValue(0),
  apiGetNodeGuidance: vi.fn().mockResolvedValue({ words: [], is_fallback: true, node_label: "x", generated_at: "", generated_for: {} }),
  apiSearchContent: (...args: unknown[]) => apiSearchContent(...args),
  apiGetPageVersions: (...args: unknown[]) => apiGetPageVersions(...args),
  apiGetViewState: vi.fn().mockResolvedValue({ viewState: {} }),
  apiPutViewState: vi.fn().mockImplementation(async () => ({ viewState: {} })),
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

async function openSearchAndClickHit(placeholder: RegExp) {
  act(() => {
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  });
  const input = await screen.findByPlaceholderText(placeholder);
  fireEvent.change(input, { target: { value: "扩展" } });
  await waitFor(() => {
    expect(screen.getByText(/正文命中/)).toBeInTheDocument();
  }, { timeout: 2000 });
  const section = screen.getByText(/正文命中/).parentElement as HTMLElement;
  const row = section.querySelector("strong");
  expect(row).toBeTruthy();
  fireEvent.click(row as HTMLElement);
}

describe("Layout：内容搜索点击 → 打开命中文件", () => {
  beforeEach(() => {
    for (const key of Object.keys(mockProps)) delete mockProps[key];
    apiSearchContent.mockReset().mockResolvedValue([HIT]);
    apiGetPageVersions.mockReset().mockResolvedValue({ "multi/zz-extra.html": "1-2" });
  });

  it("F-17 桌面端：打开的是命中文件 zz-extra.html，而不是显示页 multi.html", async () => {
    render(
      React.createElement(TestWrapper, { device: "desktop" },
        React.createElement(Layout, { onLogout: vi.fn() }),
      ),
    );

    await openSearchAndClickHit(/Ctrl\+K/);

    await waitFor(() => {
      expect((mockProps["PageViewer"] ?? {}).url).toBe("/api/pages/test-user/multi/zz-extra.html");
    });
    // 关键反例：绝不能打开显示页
    expect((mockProps["PageViewer"] ?? {}).url).not.toContain("/multi.html");
    // tab 列表里也应带上该命中页
    const tabs = (mockProps["TabBar"] ?? {}).tabs as Array<{ url?: string }> | undefined;
    expect(tabs?.some((t) => t.url === "/api/pages/test-user/multi/zz-extra.html")).toBe(true);
    // 命中文件可用 ⇒ 不应出现降级提示
    expect(screen.queryByTestId("search-notice")).toBeNull();
  });

  it("F-22 重复点击同一条命中 → 复用既有 tab（不新增）", async () => {
    render(
      React.createElement(TestWrapper, { device: "desktop" },
        React.createElement(Layout, { onLogout: vi.fn() }),
      ),
    );

    await openSearchAndClickHit(/Ctrl\+K/);
    await waitFor(() => {
      expect((mockProps["PageViewer"] ?? {}).url).toBe("/api/pages/test-user/multi/zz-extra.html");
    });
    const tabsAfterFirst = ((mockProps["TabBar"] ?? {}).tabs as Array<unknown> | undefined)?.length ?? 0;

    // 再点一次（重新打开搜索面板 → 重新搜索 → 点同一条）
    await openSearchAndClickHit(/Ctrl\+K/);
    await waitFor(() => {
      expect((mockProps["PageViewer"] ?? {}).url).toBe("/api/pages/test-user/multi/zz-extra.html");
    });
    const tabsAfterSecond = ((mockProps["TabBar"] ?? {}).tabs as Array<unknown> | undefined)?.length ?? 0;
    expect(tabsAfterSecond).toBe(tabsAfterFirst);
  });

  it("F-20 命中文件不可用（快照无 + 版本为 null）→ 退到显示页并给出提示", async () => {
    apiGetPageVersions.mockReset().mockResolvedValue({ "multi/zz-extra.html": null });
    render(
      React.createElement(TestWrapper, { device: "desktop" },
        React.createElement(Layout, { onLogout: vi.fn() }),
      ),
    );

    // 让快照里"看起来"没有该文件：命中一个不在 html_files 里的名字
    apiSearchContent.mockReset().mockResolvedValue([{ ...HIT, htmlFile: "gone.html" }]);
    await openSearchAndClickHit(/Ctrl\+K/);

    await waitFor(() => {
      expect((mockProps["PageViewer"] ?? {}).url).toBe("/api/pages/test-user/multi/multi.html");
    });
    await waitFor(() => {
      expect(screen.getByTestId("search-notice")).toBeInTheDocument();
    });
  });
});
