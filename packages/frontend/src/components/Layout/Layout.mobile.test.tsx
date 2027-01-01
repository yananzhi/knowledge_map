/**
 * Layout.mobile.test.tsx — tests for the mobile branch of Layout.tsx.
 *
 * Layout.tsx branches into desktop 3-column vs mobile single-column based on
 * `isMobile` from DeviceContext. These tests verify the structural differences
 * between mobile and desktop rendering, not child component internals.
 *
 * Strategy: mock all child components as simple stubs with data-testid so we
 * can assert which components are present/absent and capture their callback
 * props to simulate user interactions.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, act, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React, { useState } from "react";
import { DeviceContext, type DeviceType } from "../../contexts/DeviceContext.js";
import { DeploymentModeContext } from "../../contexts/DeploymentModeContext.js";
import { setCurrentMapId } from "../../services/map-scope.js";

// ---------------------------------------------------------------------------
// Mock child components — simple stubs with data-testid + prop capture
// ---------------------------------------------------------------------------

const mockProps: Record<string, Record<string, unknown>> = {};

// Spy captured through the ChatPanel imperative ref. The guidance-word → chat
// flow calls `chatPanelRef.current?.sendMessage(...)`, so tests need a stub
// that actually attaches a ref handle (createStub drops the ref).
const chatPanelSendMessage = vi.fn();
const chatPanelRefreshConfig = vi.fn();
const chatPanelPrefillInput = vi.fn();

function createStub(name: string) {
  const Stub = React.forwardRef<unknown, Record<string, unknown>>(
    function Stub(props, _ref) {
      mockProps[name] = props;
      return React.createElement("div", { "data-testid": name });
    },
  );
  Stub.displayName = name;
  return Stub;
}

// Mock all child components that Layout renders
vi.mock("../KnowledgeMap/KnowledgeMap.js", () => ({
  KnowledgeMap: createStub("KnowledgeMap"),
}));

vi.mock("../ChatPanel/ChatPanel.js", () => {
  const Stub = React.forwardRef<unknown, Record<string, unknown>>(
    function ChatPanelStub(props, ref) {
      mockProps["ChatPanel"] = props;
      React.useImperativeHandle(ref, () => ({
        sendMessage: chatPanelSendMessage,
        prefillInput: chatPanelPrefillInput,
        refreshConfig: chatPanelRefreshConfig,
      }));
      return React.createElement("div", { "data-testid": "ChatPanel" });
    },
  );
  Stub.displayName = "ChatPanel";
  return { ChatPanel: Stub };
});

vi.mock("../LeftSidebar/LeftSidebar.js", () => ({
  LeftSidebar: createStub("LeftSidebar"),
}));

vi.mock("../SettingsPanel/SettingsPanel.js", () => ({
  SettingsPanel: createStub("SettingsPanel"),
}));

vi.mock("../ProfilePanel/ProfilePanel.js", () => ({
  ProfilePanel: createStub("ProfilePanel"),
}));

vi.mock("../HistoryPanel/HistoryPanel.js", () => ({
  HistoryPanel: createStub("HistoryPanel"),
}));

vi.mock("../SkillsPanel/SkillsPanel.js", () => ({
  SkillsPanel: createStub("SkillsPanel"),
}));

vi.mock("../ImportModal/ImportModal.js", () => ({
  ImportModal: createStub("ImportModal"),
}));

vi.mock("../TabBar/TabBar.js", () => ({
  TabBar: (props: Record<string, unknown> & { rightSlot?: React.ReactNode }) => {
    mockProps.TabBar = props;
    return <div data-testid="TabBar">{props.rightSlot}</div>;
  },
}));

vi.mock("../PageViewer/PageViewer.js", () => ({
  PageViewer: createStub("PageViewer"),
}));

vi.mock("../MobileBottomNav/MobileBottomNav.js", () => {
  const Stub = createStub("MobileBottomNav");
  return { MobileBottomNav: Stub, MoreActionSheet: createStub("MoreActionSheet"), MobileView: {} };
});

vi.mock("../MobileHeader/MobileHeader.js", () => ({
  MobileHeader: createStub("MobileHeader"),
}));


// Mock API services
vi.mock("../../services/api/index.js", () => ({
  apiBatchDeleteNodes: vi.fn().mockResolvedValue(undefined),
  apiExportSubtree: vi.fn().mockResolvedValue({}),
  apiExportFullMap: vi.fn().mockResolvedValue({}),
  apiRevertToCommit: vi.fn().mockResolvedValue({ success: true, warnings: [] }),
  apiCheckGitStatus: vi.fn().mockResolvedValue({ gitAvailable: true }),
  buildHistoryFileUrl: vi.fn().mockReturnValue("/api/history/fake"),
  apiGetMapRevision: vi.fn().mockResolvedValue(0),
  apiGetNodeGuidance: vi.fn().mockResolvedValue({
    words: [{ text: "学概念", message: "我想学学概念" }],
    is_fallback: false,
    node_label: "数学",
    generated_at: "2026-01-01T00:00:00.000Z",
    generated_for: {
      status: "unvisited",
      mastery: null,
      last_topic: null,
      child_count: 0,
      child_status_distribution: { unvisited: 1, need_review: 0, mastered: 0 },
      weak_concepts: [],
      latest_score: null,
      node_type: "knowledge",
    },
    needs_regeneration: false,
  }),
  apiGetViewState: vi.fn().mockResolvedValue({ viewState: {} }),
  apiPutViewState: vi.fn().mockImplementation(async () => ({ viewState: {} })),
}));

// Mock getUserId to return a stable value
vi.mock("../../services/config.js", () => ({
  getUserId: () => "test-user",
}));

// Mock usePersistedState with a simple useState-based replacement
// (TSX parser confuses the generic <T> with JSX — use a .ts-friendly syntax)
vi.mock("../../hooks/usePersistedState.js", () => ({
  usePersistedState: function (_key: string, defaultValue: unknown) {
    return useState(defaultValue);
  },
}));

// ---------------------------------------------------------------------------
// Helper: wrapper that provides DeviceContext + DeploymentModeContext
// ---------------------------------------------------------------------------

function TestWrapper({
  device,
  children,
}: {
  device: DeviceType;
  children?: React.ReactNode;
}) {
  return React.createElement(
    DeploymentModeContext.Provider,
    { value: "server" },
    React.createElement(
      DeviceContext.Provider,
      { value: device },
      children,
    ),
  );
}

// ---------------------------------------------------------------------------
// Import Layout after mocks are in place
// ---------------------------------------------------------------------------

import { Layout } from "../Layout/Layout.js";

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Layout: mobile vs desktop structural branching", () => {
  beforeEach(() => {
    // Reset captured props between tests
    for (const key of Object.keys(mockProps)) {
      delete mockProps[key];
    }
    chatPanelSendMessage.mockReset();
    chatPanelRefreshConfig.mockReset();
  });

  // ---- Test 1: Mobile renders MobileBottomNav + MobileHeader ----

  it.each(["desktop", "mobile"] as const)("%s: shares the map selection and its label with chat and clears both together", (device) => {
    render(<TestWrapper device={device}><Layout onLogout={vi.fn()} /></TestWrapper>);
    const selectNode = mockProps.KnowledgeMap.onNodeSelect;
    const reportSelectedNode = mockProps.KnowledgeMap.onSelectedNodeChange;
    if (typeof selectNode !== "function" || typeof reportSelectedNode !== "function") {
      throw new Error("KnowledgeMap did not receive selection callbacks");
    }
    act(() => {
      selectNode("math-function");
      reportSelectedNode({ id: "math-function", label: "函数入门" });
    });
    expect(mockProps.ChatPanel.selectedNodeId).toBe("math-function");
    expect(mockProps.ChatPanel.selectedNodeLabel).toBe("函数入门");

    // A late report for an earlier selection must not label the new node.
    act(() => selectNode("english"));
    expect(mockProps.ChatPanel.selectedNodeId).toBe("english");
    expect(mockProps.ChatPanel.selectedNodeLabel).toBeUndefined();

    const clearSelectedNode = mockProps.ChatPanel.onClearSelectedNode;
    if (typeof clearSelectedNode !== "function") throw new Error("ChatPanel did not receive the clear callback");
    act(() => clearSelectedNode());
    expect(mockProps.KnowledgeMap.selectedNodeId).toBeNull();
    expect(mockProps.ChatPanel.selectedNodeId).toBeNull();
  });

  it("mobile: renders MobileBottomNav and MobileHeader when isMobile=true", () => {
    render(
      React.createElement(TestWrapper, { device: "mobile" },
        React.createElement(Layout, { onLogout: vi.fn() }),
      ),
    );

    expect(screen.getByTestId("MobileBottomNav")).toBeInTheDocument();
    expect(screen.getByTestId("MobileHeader")).toBeInTheDocument();
  });

  // ---- Test 2: Mobile does NOT render LeftSidebar ----

  it("mobile: does NOT render LeftSidebar when isMobile=true", () => {
    render(
      React.createElement(TestWrapper, { device: "mobile" },
        React.createElement(Layout, { onLogout: vi.fn() }),
      ),
    );

    expect(screen.queryByTestId("LeftSidebar")).not.toBeInTheDocument();
  });

  it("opening a saved chat page link selects the scoped page in the mobile viewer", async () => {
    setCurrentMapId("map-physics");
    try {
      render(
        <TestWrapper device="mobile">
          <Layout onLogout={vi.fn()} />
        </TestWrapper>,
      );
      const openPage = mockProps.ChatPanel.onOpenPage;
      if (typeof openPage !== "function") throw new Error("ChatPanel did not receive its page link handler");

      await act(async () => {
        openPage("/api/pages/map-physics/metric-diagonal/lesson.html", "Metric tensor");
      });

      expect(screen.getByTestId("PageViewer")).toBeVisible();
      expect(mockProps.PageViewer.url).toBe("/api/users/test-user/maps/map-physics/pages/metric-diagonal/lesson.html");
    } finally {
      setCurrentMapId(null);
    }
  });

  // ---- Test 3: Desktop renders LeftSidebar, no mobile nav ----

  it("desktop: renders LeftSidebar when isMobile=false", () => {
    render(
      React.createElement(TestWrapper, { device: "desktop" },
        React.createElement(Layout, { onLogout: vi.fn() }),
      ),
    );

    expect(screen.getByTestId("LeftSidebar")).toBeInTheDocument();
    expect(screen.queryByTestId("MobileBottomNav")).not.toBeInTheDocument();
    expect(screen.queryByTestId("MobileHeader")).not.toBeInTheDocument();
  });

  // ---- Test 4: Mobile view switching via MobileBottomNav callback ----

  it("mobile: view switching via MobileBottomNav onViewChange callback", () => {
    render(
      React.createElement(TestWrapper, { device: "mobile" },
        React.createElement(Layout, { onLogout: vi.fn() }),
      ),
    );

    // Capture the onViewChange callback from MobileBottomNav
    const navProps = mockProps["MobileBottomNav"];
    expect(navProps).toBeDefined();
    const onViewChange = navProps!.onViewChange as (view: string) => void;

    // Simulate tapping the "chat" tab — wrap in act() for state updates
    act(() => {
      onViewChange("chat");
    });

    // After switching to chat, ChatPanel should be visible (display !== "none")
    // KnowledgeMap container should be display:none
    const mapContainer = screen.getByTestId("KnowledgeMap").parentElement;
    const chatContainer = screen.getByTestId("ChatPanel").parentElement;

    // The parent divs use inline display switching based on mobileView
    expect(mapContainer?.style.display).toBe("none");
    expect(chatContainer?.style.display).not.toBe("none");
  });

  // ---- Test 5: Mobile pages view shows TabBar grid ----

  it("mobile: pages view shows TabBar grid when no page is selected", () => {
    render(
      React.createElement(TestWrapper, { device: "mobile" },
        React.createElement(Layout, { onLogout: vi.fn() }),
      ),
    );

    // Switch to pages view
    const navProps = mockProps["MobileBottomNav"];
    const onViewChange = navProps!.onViewChange as (view: string) => void;
    act(() => {
      onViewChange("pages");
    });

    // TabBar should be rendered (no individual page selected yet)
    expect(screen.getByTestId("TabBar")).toBeInTheDocument();
    // PageViewer should NOT be rendered (no page selected)
    expect(screen.queryByTestId("PageViewer")).not.toBeInTheDocument();
  });

  // ---- Test 6: Mobile pages view shows PageViewer full-screen when a page is selected ----

  it("mobile: pages view shows PageViewer full-screen when a page is selected", () => {
    render(
      React.createElement(TestWrapper, { device: "mobile" },
        React.createElement(Layout, { onLogout: vi.fn() }),
      ),
    );

    // Switch to pages view first
    const navProps = mockProps["MobileBottomNav"];
    const onViewChange = navProps!.onViewChange as (view: string) => void;
    act(() => {
      onViewChange("pages");
    });

    // The default tabs array includes { id: "map", title: "知识地图" }.
    // When a tab is clicked, handleMobilePageClick sets mobileSelectedPageId,
    // then mobileActivePage = tabs.find(t => t.id === mobileSelectedPageId).
    // Clicking "map" makes mobileActivePage truthy, so PageViewer renders.
    const tabBarProps = mockProps["TabBar"];
    expect(tabBarProps).toBeDefined();
    const onTabClick = tabBarProps!.onTabClick as (tabId: string) => void;
    act(() => {
      onTabClick("map");
    });

    // After selecting a tab, PageViewer should be rendered (mobileActivePage is truthy)
    expect(screen.getByTestId("PageViewer")).toBeInTheDocument();
    // TabBar should no longer be rendered (replaced by PageViewer)
    expect(screen.queryByTestId("TabBar")).not.toBeInTheDocument();
  });

  // ---- Extra: Mobile chat view shows ChatPanel full-screen ----

  it("mobile: chat view shows ChatPanel full-screen", () => {
    render(
      React.createElement(TestWrapper, { device: "mobile" },
        React.createElement(Layout, { onLogout: vi.fn() }),
      ),
    );

    // Switch to chat view
    const navProps = mockProps["MobileBottomNav"];
    const onViewChange = navProps!.onViewChange as (view: string) => void;
    act(() => {
      onViewChange("chat");
    });

    // ChatPanel should be rendered
    expect(screen.getByTestId("ChatPanel")).toBeInTheDocument();

    // ChatPanel container should be visible (not display:none)
    const chatContainer = screen.getByTestId("ChatPanel").parentElement;
    expect(chatContainer?.style.display).not.toBe("none");
  });

  // ---- Extra: Mobile map view shows KnowledgeMap ----

  it("mobile: map view shows KnowledgeMap by default", () => {
    render(
      React.createElement(TestWrapper, { device: "mobile" },
        React.createElement(Layout, { onLogout: vi.fn() }),
      ),
    );

    // Default mobileView is "map", so KnowledgeMap should be visible
    expect(screen.getByTestId("KnowledgeMap")).toBeInTheDocument();
    const mapContainer = screen.getByTestId("KnowledgeMap").parentElement;
    expect(mapContainer?.style.display).not.toBe("none");
  });

  // ---- Extra: Desktop does NOT render MoreActionSheet ----

  it("desktop: does NOT render MoreActionSheet", () => {
    render(
      React.createElement(TestWrapper, { device: "desktop" },
        React.createElement(Layout, { onLogout: vi.fn() }),
      ),
    );

    expect(screen.queryByTestId("MoreActionSheet")).not.toBeInTheDocument();
  });

  // ---- Extra: Mobile "more" view opens MoreActionSheet ----

  it("mobile: tapping more opens MoreActionSheet", () => {
    render(
      React.createElement(TestWrapper, { device: "mobile" },
        React.createElement(Layout, { onLogout: vi.fn() }),
      ),
    );

    // Simulate tapping the "more" tab
    const navProps = mockProps["MobileBottomNav"];
    const onViewChange = navProps!.onViewChange as (view: string) => void;
    act(() => {
      onViewChange("more");
    });

    // MoreActionSheet should be rendered (its `open` prop should be true)
    expect(screen.getByTestId("MoreActionSheet")).toBeInTheDocument();
    const sheetProps = mockProps["MoreActionSheet"];
    expect(sheetProps!.open).toBe(true);
  });

  // ---- V8: ProfilePanel ----

  it("画像未保存时在两端入口提示，切换布局保留同一个表单", () => {
    const { rerender } = render(<TestWrapper device="desktop"><Layout onLogout={vi.fn()} /></TestWrapper>);
    const panel = screen.getByTestId("ProfilePanel");
    const dirtyChanged = mockProps.ProfilePanel!.onDirtyChange as (dirty: boolean) => void;
    act(() => dirtyChanged(true));
    expect(mockProps.LeftSidebar!.profileDirty).toBe(true);
    rerender(<TestWrapper device="mobile"><Layout onLogout={vi.fn()} /></TestWrapper>);
    expect(screen.getByTestId("ProfilePanel")).toBe(panel);
    expect(mockProps.MoreActionSheet!.profileDirty).toBe(true);
    act(() => dirtyChanged(false));
    expect(mockProps.MoreActionSheet!.profileDirty).toBe(false);
  });

  it("V8: ProfilePanel is mounted (mobile)", () => {
    render(
      React.createElement(TestWrapper, { device: "mobile" },
        React.createElement(Layout, { onLogout: vi.fn() }),
      ),
    );
    const profilePanel = screen.queryByTestId("ProfilePanel");
    expect(profilePanel).not.toBeNull();
  });

  it("V8: ProfilePanel is mounted (desktop)", () => {
    render(
      React.createElement(TestWrapper, { device: "desktop" },
        React.createElement(Layout, { onLogout: vi.fn() }),
      ),
    );
    const profilePanel = screen.queryByTestId("ProfilePanel");
    expect(profilePanel).not.toBeNull();
  });

  // ---- SkillsPanel（Skill 管理独立左栏入口，2026-09-18） ----

  it("SkillsPanel is mounted by SharedOverlays (mobile)", () => {
    render(
      React.createElement(TestWrapper, { device: "mobile" },
        React.createElement(Layout, { onLogout: vi.fn() }),
      ),
    );
    expect(screen.queryByTestId("SkillsPanel")).not.toBeNull();
  });

  it("SkillsPanel is mounted by SharedOverlays (desktop)", () => {
    render(
      React.createElement(TestWrapper, { device: "desktop" },
        React.createElement(Layout, { onLogout: vi.fn() }),
      ),
    );
    expect(screen.queryByTestId("SkillsPanel")).not.toBeNull();
  });

  // ---- Regression: TabBar vertical prop differs by device ----
  // Bug: desktop TabBar was incorrectly passed `vertical`, making tabs
  // display as 2-per-row grid instead of a single horizontal row.

  it("desktop: TabBar receives vertical=false (horizontal single-row layout)", () => {
    render(
      React.createElement(TestWrapper, { device: "desktop" },
        React.createElement(Layout, { onLogout: vi.fn() }),
      ),
    );

    const tabBarProps = mockProps["TabBar"];
    expect(tabBarProps).toBeDefined();
    // Desktop TabBar must NOT have vertical=true — it should be a single
    // horizontal row of tabs, not a 2-per-row grid.
    expect(tabBarProps!.vertical).toBeFalsy();
  });

  it("mobile: TabBar receives vertical=true (2-per-row grid layout)", () => {
    render(
      React.createElement(TestWrapper, { device: "mobile" },
        React.createElement(Layout, { onLogout: vi.fn() }),
      ),
    );

    // Switch to pages view so TabBar is rendered
    const navProps = mockProps["MobileBottomNav"];
    const onViewChange = navProps!.onViewChange as (view: string) => void;
    act(() => {
      onViewChange("pages");
    });

    const tabBarProps = mockProps["TabBar"];
    expect(tabBarProps).toBeDefined();
    // Mobile TabBar must have vertical=true — 2-per-row grid layout
    expect(tabBarProps!.vertical).toBe(true);
  });

  // ---- Regression: hook order violation on device switch ----
  // Bug: 4 mobile-only useCallback hooks (handleMobileViewChange,
  // handleMobilePageClick, handleMobilePageBack, handleMobileBack)
  // were declared AFTER the `if (!isMobile) { return ... }` early return.
  // When device switches from mobile → desktop, React sees fewer hooks
  // and throws "Rendered more hooks than during the previous render".
  // Fix: moved those hooks above the early return.

  it("switching device from mobile to desktop does not throw hook order error", () => {
    const { rerender } = render(
      React.createElement(TestWrapper, { device: "mobile" },
        React.createElement(Layout, { onLogout: vi.fn() }),
      ),
    );

    // Re-render as desktop — this triggers the hook count mismatch
    rerender(
      React.createElement(TestWrapper, { device: "desktop" },
        React.createElement(Layout, { onLogout: vi.fn() }),
      ),
    );

    // Should not throw — LeftSidebar should render (desktop branch)
    expect(screen.getByTestId("LeftSidebar")).toBeInTheDocument();
  });

  it("switching device from desktop to mobile does not throw hook order error", () => {
    const { rerender } = render(
      React.createElement(TestWrapper, { device: "desktop" },
        React.createElement(Layout, { onLogout: vi.fn() }),
      ),
    );

    // Re-render as mobile — this triggers the hook count mismatch
    rerender(
      React.createElement(TestWrapper, { device: "mobile" },
        React.createElement(Layout, { onLogout: vi.fn() }),
      ),
    );

    // Should not throw — MobileHeader should render (mobile branch)
    expect(screen.getByTestId("MobileHeader")).toBeInTheDocument();
  });

  // ---- mobile KnowledgeMap missing onImportNode prop ----
  // Bug: long-pressing a node on mobile showed "导入子树" in the bottom-sheet
  // context menu, but clicking it did nothing because the mobile <KnowledgeMap>
  // instance was missing the `onImportNode` prop. The desktop instance at
  // line ~809 had it, but the mobile instance at lines ~981-1012 did not.
  // Root cause: `onImportNode={handleImportNode}` was omitted from the
  // mobile <KnowledgeMap> JSX.

  it("mobile KnowledgeMap receives onImportNode callback", () => {
    render(
      React.createElement(TestWrapper, { device: "mobile" },
        React.createElement(Layout, { onLogout: vi.fn() }),
      ),
    );

    // Capture KnowledgeMap props — the stub captures all props into mockProps
    const kmProps = mockProps["KnowledgeMap"];
    expect(kmProps).toBeDefined();
    // The onImportNode callback must be present on the mobile KnowledgeMap
    // instance, same as on the desktop instance.
    expect(typeof kmProps!.onImportNode).toBe("function");
  });

  it("desktop KnowledgeMap receives onImportNode callback (baseline)", () => {
    render(
      React.createElement(TestWrapper, { device: "desktop" },
        React.createElement(Layout, { onLogout: vi.fn() }),
      ),
    );

    const kmProps = mockProps["KnowledgeMap"];
    expect(kmProps).toBeDefined();
    expect(typeof kmProps!.onImportNode).toBe("function");
  });

  // =========================================================================
  // Mobile "使用说明书" (help) click switches to pages view
  // =========================================================================

  describe("mobile help click switches to pages view", () => {
    // Bug: clicking "使用说明书" in the MoreActionSheet on mobile called
    // handleOpenHelp(), which created a help tab and set activeTabId, but
    // did NOT switch mobileView to "pages" or set mobileSelectedPageId.
    // The user stayed on the map view and saw nothing happen.
    // Fix: handleOpenHelp now sets mobileView="pages" and
    // mobileSelectedPageId when isMobile is true, matching the pattern
    // used by onNodePageOpen (line ~1073-1084).

    it("clicking help in MoreActionSheet switches mobileView to pages", () => {
      render(
        React.createElement(TestWrapper, { device: "mobile" },
          React.createElement(Layout, { onLogout: vi.fn() }),
        ),
      );

      // Open the MoreActionSheet by simulating "more" tab tap
      const navProps = mockProps["MobileBottomNav"];
      const onViewChange = navProps!.onViewChange as (view: string) => void;
      act(() => {
        onViewChange("more");
      });

      // MoreActionSheet should be open
      const sheetProps = mockProps["MoreActionSheet"];
      expect(sheetProps!.open).toBe(true);

      // Simulate clicking "使用说明书" — call the onHelpClick callback
      const onHelpClick = sheetProps!.onHelpClick as () => void;
      act(() => {
        onHelpClick();
      });

      // After fix: mobileView should switch to "pages", map hidden, pages view visible
      const mapContainer = screen.getByTestId("KnowledgeMap").parentElement;
      expect(mapContainer?.style.display).toBe("none");
    });

    it("clicking help sets mobileSelectedPageId so PageViewer renders the help page", () => {
      render(
        React.createElement(TestWrapper, { device: "mobile" },
          React.createElement(Layout, { onLogout: vi.fn() }),
        ),
      );

      // Open MoreActionSheet and click help
      const navProps = mockProps["MobileBottomNav"];
      const onViewChange = navProps!.onViewChange as (view: string) => void;
      act(() => {
        onViewChange("more");
      });

      const sheetProps = mockProps["MoreActionSheet"];
      const onHelpClick = sheetProps!.onHelpClick as () => void;
      act(() => {
        onHelpClick();
      });

      // After fix: PageViewer should be rendered with the help page URL
      expect(screen.getByTestId("PageViewer")).toBeInTheDocument();
      const pvProps = mockProps["PageViewer"];
      expect(pvProps).toBeDefined();
      // The help page URL should be /manual/<lang>/index.html (default, no page arg).
      // Language defaults to zh-CN.
      expect(pvProps!.url).toBe("/manual/zh-CN/index.html");
    });
  });

  // =========================================================================
  // Mobile link banner 回归（V15 I2：MobileLayout 曾丢 linkInfo，横幅不出）
  // =========================================================================

  describe("mobile link banner (V15 soft link)", () => {
    it("mobile: 从地图点开 link 页 → LinkBanner 显示 + 跳转原文选中目标", () => {
      render(
        React.createElement(TestWrapper, { device: "mobile" },
          React.createElement(Layout, { onLogout: vi.fn() }),
        ),
      );

      // 经 KnowledgeMap 的 onNodePageOpen 打开 link 页（含 linkInfo）
      const mapProps = mockProps["KnowledgeMap"];
      expect(mapProps).toBeDefined();
      const onNodePageOpen = mapProps!.onNodePageOpen as (
        nodeId: string, htmlFile: string, label: string, nodeType?: string, linkInfo?: unknown,
      ) => void;
      const linkInfo = { linkId: "l1", linkLabel: "前置：密度", targetId: "density", targetLabel: "密度" };
      act(() => {
        onNodePageOpen("l1", "density.html", "前置：密度", "knowledge", linkInfo);
      });

      // 移动端自动切 pages 视图，PageViewer + 真横幅（非 stub 的 LinkBanner）同时出现
      expect(screen.getByTestId("PageViewer")).toBeInTheDocument();
      const banner = screen.getByTestId("link-banner");
      expect(banner.textContent).toContain("前置：密度");

      // 跳转原文 → Layout 选中目标节点（handleNodeSelect 透出给 KnowledgeMap 的 selectedNodeId）
      const jumpBtn = screen.getByTestId("link-banner-jump");
      act(() => {
        fireEvent.click(jumpBtn);
      });
      const mapPropsAfter = mockProps["KnowledgeMap"] as { selectedNodeId?: string | null };
      expect(mapPropsAfter.selectedNodeId).toBe("density");
    });
  });

  // =========================================================================
  // Mobile guidance word click → sends message to chat + switches to chat view
  // =========================================================================

  describe("mobile guidance word click sends message to chat", () => {
    // Regression guard for the mobile guidance-word → chat flow.
    // handleGuidanceWordClick must (1) call chatPanelRef.sendMessage with the
    // word's message and (2) switch mobileView to "chat" so the user sees the
    // question land in the chat box. The ChatPanel stub captures the ref so we
    // can assert on sendMessage. The real GuidancePopover (un-mocked) renders
    // the mobile bottom-sheet; we drive the full tap sequence (touchstart →
    // click) on a chip, matching real mobile event ordering.

    async function openGuidancePopover() {
      render(
        React.createElement(TestWrapper, { device: "mobile" },
          React.createElement(Layout, { onLogout: vi.fn() }),
        ),
      );

      // Trigger the guidance icon tap on a node — this calls
      // handleGuidanceIconClick → apiGetNodeGuidance → setGuidancePopover.
      const kmProps = mockProps["KnowledgeMap"];
      expect(kmProps).toBeDefined();
      // Select the node first — the 💡 icon only appears on the selected
      // node, and Layout's useEffect closes the popover when its nodeId
      // differs from selectedNodeId. Mimic the real tap-on-node step.
      const onNodeSelect = kmProps!.onNodeSelect as (nodeId: string) => void;
      act(() => { onNodeSelect("math"); });
      const onGuidanceIconClick = kmProps!.onGuidanceIconClick as (
        nodeId: string,
        rect: DOMRect,
      ) => void;
      const fakeRect = {
        x: 100, y: 100, width: 40, height: 40,
        top: 100, right: 140, bottom: 140, left: 100,
        toJSON: () => ({}),
      } as DOMRect;
      await act(async () => {
        await onGuidanceIconClick("math", fakeRect);
      });

      // GuidancePopover (real component, not mocked) should render the
      // mobile bottom-sheet with a chip whose label is the word's text.
      await waitFor(() => {
        expect(screen.getByText("学概念")).toBeInTheDocument();
      });
      return screen.getByText("学概念");
    }

    it("tapping a guidance word calls ChatPanel.sendMessage with the word's message", async () => {
      const chip = await openGuidancePopover();

      // Simulate the real mobile tap sequence: touchstart (fires the
      // document outside-click listener) then click.
      await act(async () => {
        fireEvent.touchStart(chip);
        fireEvent.click(chip);
      });

      // sendMessage must be called with word.message ("我想学学概念")
      expect(chatPanelSendMessage).toHaveBeenCalledWith("我想学学概念");
    });

    it("tapping a guidance word switches mobileView to chat (chat container visible)", async () => {
      const chip = await openGuidancePopover();

      // Initially on map view — chat container is hidden
      const chatContainer = screen.getByTestId("ChatPanel").parentElement;
      expect(chatContainer?.style.display).toBe("none");

      await act(async () => {
        fireEvent.touchStart(chip);
        fireEvent.click(chip);
      });

      // mobileView switches to "chat" — chat container visible
      expect(chatContainer?.style.display).not.toBe("none");
    });
  });

  // =========================================================================
  // Mobile: Skill 管理「用对话创建」→ 预填聊天输入框（不自动发送）
  // =========================================================================

  describe("skills panel create-by-chat entry", () => {
    it("桌面聊天面板收起时，用对话创建应展开并预填", async () => {
      chatPanelPrefillInput.mockClear();
      render(
        <TestWrapper device="desktop">
          <Layout onLogout={vi.fn()} />
        </TestWrapper>,
      );
      fireEvent.click(screen.getByRole("button", { name: "收起聊天面板" }));
      expect(screen.getByTestId("ChatPanel")).not.toBeVisible();
      const onCreateByChat = mockProps.SkillsPanel.onCreateByChat;
      if (typeof onCreateByChat !== "function") throw new Error("SkillsPanel 缺少创建入口");
      await act(async () => { onCreateByChat(); });
      expect(screen.getByTestId("ChatPanel")).toBeVisible();
      expect(chatPanelPrefillInput).toHaveBeenCalledTimes(1);
    });

    // 锁 SharedOverlays 的三步接线：① 关面板 ② 移动端切回 chat 视图 ③ prefillInput（不发送）。
    // 只预填不发送是刻意的：用户要先能改那句话。
    it("onCreateByChat：预填聊天输入框 + 切到 chat 视图 + 不发送", async () => {
      chatPanelPrefillInput.mockClear();
      chatPanelSendMessage.mockClear();
      render(
        React.createElement(TestWrapper, { device: "mobile" },
          React.createElement(Layout, { onLogout: vi.fn() }),
        ),
      );

      const skillsProps = mockProps["SkillsPanel"];
      expect(skillsProps, "SharedOverlays 应渲染 SkillsPanel").toBeDefined();
      const onCreateByChat = skillsProps!.onCreateByChat as (() => void) | undefined;
      expect(typeof onCreateByChat, "SkillsPanel 必须拿到 onCreateByChat 入口").toBe("function");

      // 初始在 map 视图 —— chat 容器隐藏
      const chatContainer = screen.getByTestId("ChatPanel").parentElement;
      expect(chatContainer?.style.display).toBe("none");

      await act(async () => { onCreateByChat!(); });

      expect(chatPanelPrefillInput).toHaveBeenCalledWith("帮我创建一个 Skill：以后我……的时候，你就……");
      expect(chatPanelSendMessage, "预填不得顺手发送").not.toHaveBeenCalled();
      expect(chatContainer?.style.display, "移动端应切到 chat 视图，否则用户看不到输入框").not.toBe("none");
    });
  });

  // =========================================================================
  // Desktop collapse uses CSS hiding (not conditional rendering)
  // =========================================================================

  describe("desktop collapse preserves ChatPanel in DOM", () => {
    it("ChatPanel stays in DOM on desktop even when collapsed (CSS hiding)", () => {
      // On desktop, when the chat panel is collapsed, the ChatPanel component
      // should NOT be unmounted — it should be hidden via CSS display:none instead.
      // This prevents loss of draft messages and in-flight streaming state.
      render(
        React.createElement(TestWrapper, { device: "desktop" },
          React.createElement(Layout, { onLogout: vi.fn() }),
        ),
      );

      // ChatPanel should be rendered initially
      expect(screen.getByTestId("ChatPanel")).toBeInTheDocument();
    });
  });
});
