import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";
import { TabBar } from "./TabBar.js";
import type { Tab } from "./TabBar.js";

const apiMock = vi.hoisted(() => ({ baseUrl: "" }));
vi.mock("../../services/api/index.js", () => ({
  getDefaultBaseUrl: () => apiMock.baseUrl,
}));

afterEach(() => {
  apiMock.baseUrl = "";
});

// --- Helpers ---

function makeTab(overrides: Partial<Tab> = {}): Tab {
  return {
    id: overrides.id ?? `tab-${Math.random().toString(36).slice(2, 8)}`,
    title: overrides.title ?? "Tab",
    ...overrides,
  };
}

function makeTabs(count: number, opts: { includeMap?: boolean } = {}): Tab[] {
  const tabs: Tab[] = [];
  if (opts.includeMap !== false) {
    tabs.push(makeTab({ id: "map", title: "知识地图" }));
  }
  for (let i = tabs.length; i < count; i++) {
    tabs.push(makeTab({ id: `page-${i}`, title: `Page ${i}` }));
  }
  return tabs;
}

function renderTabBar(overrides: Record<string, unknown> = {}) {
  const tabs = (overrides.tabs as Tab[] | undefined) ?? makeTabs(3);
  const activeTabId = (overrides.activeTabId as string | undefined) ?? tabs[0].id;
  const onTabClick = overrides.onTabClick as ReturnType<typeof vi.fn> ?? vi.fn();
  const onTabClose = overrides.onTabClose as ReturnType<typeof vi.fn> ?? vi.fn();
  const onCloseAll = overrides.onCloseAll as ReturnType<typeof vi.fn> ?? vi.fn();
  const onCloseRight = overrides.onCloseRight as ReturnType<typeof vi.fn> ?? vi.fn();
  const onCloseLeft = overrides.onCloseLeft as ReturnType<typeof vi.fn> ?? vi.fn();
  const onCloseOther = overrides.onCloseOther as ReturnType<typeof vi.fn> ?? vi.fn();
  const onReturnToMap = overrides.onReturnToMap as ReturnType<typeof vi.fn> ?? vi.fn();
  const vertical = overrides.vertical as boolean | undefined;

  return render(
    <TabBar
      tabs={tabs}
      activeTabId={activeTabId}
      onTabClick={onTabClick}
      onTabClose={onTabClose}
      onCloseAll={onCloseAll}
      onCloseRight={onCloseRight}
      onCloseLeft={onCloseLeft}
      onCloseOther={onCloseOther}
      onReturnToMap={onReturnToMap}
      vertical={vertical}
    />
  );
}

// =============================================================================
// TabBar tests
// =============================================================================

describe("TabBar", () => {
  // ===========================================================================
  // Layout: vertical=true (CSS Grid 2-column)
  // ===========================================================================

  describe("vertical=true", () => {
    it("renders CSS Grid 2-column layout", () => {
      renderTabBar({ vertical: true });

      const container = screen.getByTestId("tab-bar");
      expect(container.style.display).toBe("grid");
      expect(container.style.gridTemplateColumns).toBe("1fr 1fr");
    });

    it("wraps more than 2 tabs to next row (4 tabs all present)", () => {
      const tabs = makeTabs(4);
      renderTabBar({ vertical: true, tabs });

      // All 4 tabs should be rendered in the DOM
      for (const tab of tabs) {
        expect(screen.getByText(tab.title)).toBeInTheDocument();
      }
    });

    it("active tab has bottom box-shadow indicator", () => {
      const tabs = makeTabs(3);
      const activeTabId = tabs[1].id;
      const { container } = renderTabBar({ vertical: true, tabs, activeTabId });

      // Find the tab element that is active by checking the style
      const tabElements = container.querySelectorAll("[data-testid='tab-bar'] > div");
      let activeElement: HTMLDivElement | null = null;
      tabElements.forEach((el) => {
        const htmlEl = el as HTMLDivElement;
        if (htmlEl.style.boxShadow === "inset 0 -2px 0 #4a90d9") {
          activeElement = htmlEl;
        }
      });

      expect(activeElement).not.toBeNull();
      expect(activeElement!.style.backgroundColor).toBe("rgb(255, 255, 255)"); // #fff
    });
  });

  // ===========================================================================
  // Layout: vertical=false (horizontal flex)
  // ===========================================================================

  describe("vertical=false", () => {
    it("renders horizontal flex layout", () => {
      renderTabBar({ vertical: false });

      const container = screen.getByTestId("tab-bar");
      expect(container.style.display).toBe("flex");
      expect(container.style.overflowX).toBe("auto");
    });

    it("has height 32px on the container", () => {
      renderTabBar({ vertical: false });

      const container = screen.getByTestId("tab-bar");
      expect(container.style.height).toBe("32px");
    });
  });

  // ===========================================================================
  // Shared behavior (both modes)
  // ===========================================================================

  describe("tab title truncation", () => {
    it("tab title truncates with textOverflow: ellipsis when long", () => {
      const longTitle = "This is a very long tab title that should be truncated";
      const tabs = makeTabs(1, { includeMap: false });
      tabs[0].title = longTitle;
      renderTabBar({ vertical: true, tabs, activeTabId: tabs[0].id });

      const titleEl = screen.getByText(longTitle);
      expect(titleEl.style.textOverflow).toBe("ellipsis");
      expect(titleEl.style.overflow).toBe("hidden");
      // whiteSpace: nowrap is on the parent tab item, not the title span itself
      const tabItem = titleEl.closest("div")!;
      expect(tabItem.style.whiteSpace).toBe("nowrap");
    });
  });

  describe("click interactions", () => {
    it("clicking a tab calls onTabClick with the tab id", () => {
      const onTabClick = vi.fn();
      const tabs = makeTabs(3);
      renderTabBar({ tabs, onTabClick, activeTabId: tabs[0].id });

      // Click the second tab
      fireEvent.click(screen.getByText(tabs[1].title));
      expect(onTabClick).toHaveBeenCalledWith(tabs[1].id);
    });

    it("clicking close button calls onTabClose with the tab id", () => {
      const onTabClose = vi.fn();
      const tabs = makeTabs(3);
      renderTabBar({ tabs, onTabClose, activeTabId: tabs[0].id });

      // The "map" tab has no close button, so click the close button of the second tab
      // The close button is the <span> containing "×" — find it by text content
      const allTimes = screen.getAllByText("×");
      // The first × should belong to the first closable tab (tabs[1])
      fireEvent.click(allTimes[0]);
      expect(onTabClose).toHaveBeenCalledWith(tabs[1].id);
    });

    it("map tab does not show a close button", () => {
      const tabs = makeTabs(3, { includeMap: true });
      const { container } = renderTabBar({ tabs, activeTabId: "map" });

      // Map tab is the first child; it should not have a close button
      const mapTabElement = screen.getByText("知识地图").closest("div")!;
      // The close button is a <span> with × character inside the tab div
      const closeSpans = mapTabElement.querySelectorAll("span");
      const closeSpansWithTimes = Array.from(closeSpans).filter(
        (s) => s.textContent === "×"
      );
      expect(closeSpansWithTimes).toHaveLength(0);
    });
  });

  describe("context menu", () => {
    it("right-click on a tab opens context menu", () => {
      const tabs = makeTabs(3);
      renderTabBar({ tabs, activeTabId: tabs[0].id });

      // Right-click on the second tab
      fireEvent.contextMenu(screen.getByText(tabs[1].title));

      // Context menu should appear with the expected items
      expect(screen.getByText("关闭")).toBeInTheDocument();
      expect(screen.getByText("关闭左侧标签")).toBeInTheDocument();
      expect(screen.getByText("关闭右侧标签")).toBeInTheDocument();
      expect(screen.getByText("关闭其它标签")).toBeInTheDocument();
      expect(screen.getByText("关闭所有标签")).toBeInTheDocument();
    });

    it("clicking a context menu item closes the menu and calls the action", () => {
      const onTabClose = vi.fn();
      const tabs = makeTabs(3);
      // Make the second tab closable (not "map")
      renderTabBar({ tabs, activeTabId: tabs[0].id, onTabClose });

      // Right-click on the second tab (page-1)
      fireEvent.contextMenu(screen.getByText(tabs[1].title));

      // Click "关闭" in the context menu
      fireEvent.click(screen.getByText("关闭"));
      expect(onTabClose).toHaveBeenCalledWith(tabs[1].id);

      // Context menu should be gone
      expect(screen.queryByText("关闭左侧标签")).not.toBeInTheDocument();
    });

    it("clicking outside the context menu closes it", () => {
      const tabs = makeTabs(3);
      renderTabBar({ tabs, activeTabId: tabs[0].id });

      // Right-click on a tab to open context menu
      fireEvent.contextMenu(screen.getByText(tabs[1].title));
      expect(screen.getByText("关闭")).toBeInTheDocument();

      // Click on the document body (outside the menu)
      fireEvent.click(document.body);

      // Context menu should be gone
      expect(screen.queryByText("关闭")).not.toBeInTheDocument();
    });

    it("map tab context menu has disabled close option", () => {
      const tabs = makeTabs(3, { includeMap: true });
      renderTabBar({ tabs, activeTabId: "map" });

      // Right-click on the map tab
      fireEvent.contextMenu(screen.getByText("知识地图"));

      // The "关闭" item should exist but be styled as disabled
      const closeItem = screen.getByText("关闭");
      expect(closeItem).toBeInTheDocument();
      expect(closeItem.style.color).toBe("rgb(187, 187, 187)"); // #bbb
      expect(closeItem.style.cursor).toBe("not-allowed");
    });

    it("所有标签都有「在浏览器中打开」（内置依赖树 → /dependency-graph）", () => {
      const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
      const tabs: Tab[] = [
        makeTab({ id: "map", title: "知识地图" }),
        makeTab({ id: "dep", title: "内置依赖树", type: "dependency-graph" }),
        makeTab({ id: "pg", title: "某页面", url: "/api/pages/u1/math/intro.html", type: "page" }),
      ];
      renderTabBar({ tabs, activeTabId: tabs[0].id });

      // 注意：带 type 的标签标题前会加图标（如「🌲 内置依赖树」），
      // 所以必须用函数匹配子串，不能用 getByText 的精确文本匹配。
      const tabByText = (t: string) =>
        screen.getByText((_, el) => el?.tagName === "SPAN" && el.textContent === t);

      // 内置依赖树：应用内路由（独立页面）
      fireEvent.contextMenu(tabByText("🌲 内置依赖树"));
      fireEvent.click(screen.getByText("在浏览器中打开"));
      expect(openSpy.mock.calls[0]?.[0]).toContain("/dependency-graph");
      expect(openSpy.mock.calls[0]?.[1]).toBe("_blank");

      // 页面标签：资源 URL 补上 origin
      fireEvent.contextMenu(tabByText("某页面"));
      fireEvent.click(screen.getByText("在浏览器中打开"));
      expect(openSpy.mock.calls[1]?.[0]).toContain("/api/pages/u1/math/intro.html");
      expect(openSpy.mock.calls[1]?.[1]).toBe("_blank");

      openSpy.mockRestore();
    });

    it("没有可打开 URL 的标签（无 url、非应用路由）该项置灰", () => {
      const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
      const tabs: Tab[] = [makeTab({ id: "t1", title: "无地址标签" })];
      renderTabBar({ tabs, activeTabId: "t1" });

      fireEvent.contextMenu(screen.getByText("无地址标签"));
      const item = screen.getByText("在浏览器中打开");
      expect(item.style.color).toBe("rgb(187, 187, 187)"); // 置灰
      fireEvent.click(item);
      expect(openSpy).not.toHaveBeenCalled();
      openSpy.mockRestore();
    });

    it("绝对 URL 原样打开（不重复拼 origin）", () => {
      const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
      const tabs: Tab[] = [makeTab({ id: "t1", title: "外链页", url: "https://example.com/x.html" })];
      renderTabBar({ tabs, activeTabId: "t1" });

      fireEvent.contextMenu(screen.getByText("外链页"));
      fireEvent.click(screen.getByText("在浏览器中打开"));
      expect(openSpy).toHaveBeenCalledWith("https://example.com/x.html", "_blank", "noopener");
      openSpy.mockRestore();
    });

    it("笔记标签可通过「在浏览器中打开」打开 /note 只读页", () => {
      const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
      const tabs: Tab[] = [
        makeTab({ id: "map", title: "知识地图" }),
        makeTab({
          id: "note:u1:map-1:n1:uid-1",
          title: "面积笔记",
          type: "note",
          noteScope: { userId: "u1", mapId: "map-1" },
          noteNodeId: "n1",
          noteUid: "uid-1",
        }),
      ];
      renderTabBar({ tabs, activeTabId: tabs[1].id });

      fireEvent.contextMenu(screen.getByText("面积笔记"));
      const item = screen.getByText("在浏览器中打开");
      expect(item.style.color).not.toBe("rgb(187, 187, 187)");
      fireEvent.click(item);
      expect(openSpy).toHaveBeenCalledWith(
        `${window.location.origin}/note?user=u1&map=map-1&node=n1&uid=uid-1`,
        "_blank",
        "noopener",
      );
      openSpy.mockRestore();
    });

    it("缺少定位信息的笔记标签仍置灰", () => {
      const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
      const tabs: Tab[] = [makeTab({
        id: "note-missing",
        title: "缺信息笔记",
        type: "note",
        noteScope: { userId: "u1", mapId: null },
        noteNodeId: "n1",
      })];
      renderTabBar({ tabs, activeTabId: "note-missing" });

      fireEvent.contextMenu(screen.getByText("缺信息笔记"));
      const item = screen.getByText("在浏览器中打开");
      expect(item.style.color).toBe("rgb(187, 187, 187)");
      fireEvent.click(item);
      expect(openSpy).not.toHaveBeenCalled();
      openSpy.mockRestore();
    });

    it("桌面端使用后端 http base（而非 file:// origin），旧布局不出现在 map 参数", () => {
      apiMock.baseUrl = "http://localhost:3001";
      const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
      const tabs: Tab[] = [
        makeTab({ id: "dep", title: "内置依赖树", type: "dependency-graph" }),
        makeTab({
          id: "note:u1:v0:n1:uid-1",
          title: "旧布局笔记",
          type: "note",
          noteScope: { userId: "u1", mapId: null },
          noteNodeId: "n1",
          noteUid: "uid-1",
        }),
      ];
      renderTabBar({ tabs, activeTabId: tabs[0].id });

      const tabByText = (text: string) =>
        screen.getByText((_, el) => el?.tagName === "SPAN" && el.textContent === text);

      fireEvent.contextMenu(tabByText("🌲 内置依赖树"));
      fireEvent.click(screen.getByText("在浏览器中打开"));
      expect(openSpy.mock.calls[0]?.[0]).toBe("http://localhost:3001/dependency-graph");

      fireEvent.contextMenu(tabByText("旧布局笔记"));
      fireEvent.click(screen.getByText("在浏览器中打开"));
      expect(openSpy.mock.calls[1]?.[0]).toBe("http://localhost:3001/note?user=u1&node=n1&uid=uid-1");
      openSpy.mockRestore();
    });

    it("页面标签可以回到对应知识地图节点", () => {
      const onReturnToMap = vi.fn();
      const tabs: Tab[] = [
        makeTab({ id: "map", title: "知识地图" }),
        makeTab({ id: "page-1", title: "某页面", url: "/api/pages/u1/math-node/intro.html" }),
      ];
      renderTabBar({ tabs, activeTabId: "page-1", onReturnToMap });

      fireEvent.contextMenu(screen.getByText("某页面"));
      fireEvent.click(screen.getByText("回到知识地图对应节点"));

      expect(onReturnToMap).toHaveBeenCalledWith("math-node");
    });
  });

  describe("preview tab", () => {
    it("renders preview icon prefix for preview type tabs", () => {
      const tabs: Tab[] = [
        makeTab({ id: "map", title: "知识地图" }),
        makeTab({ id: "preview-1", title: "Preview Node", type: "preview" }),
      ];
      renderTabBar({ tabs, activeTabId: "map" });

      // Preview tab should show the 📄 icon prefix
      expect(screen.getByText(/📄/)).toBeInTheDocument();
    });
  });
});
