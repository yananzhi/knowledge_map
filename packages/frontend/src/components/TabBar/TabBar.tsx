import { useState, useEffect } from "react";
import { useTranslation } from "react-i18next";
import type { NoteScope } from "@knowledge-world/shared";
import { getDefaultBaseUrl, type FullMapData, type LinkInfo } from "../../services/api/index.js";
import { buildNoteStandaloneUrl } from "../../utils/note-standalone-url.js";

/**
 * Origin/base to give browser tabs. Server mode has no configured base URL
 * (relative paths are fine, but tests/Electron-style code want an absolute
 * http(s) URL); desktop mode sets `http://localhost:<port>` so system browsers
 * can reach the bundled HTTP server even though the app itself runs on file://.
 */
function appBaseUrl(): string {
  return getDefaultBaseUrl() || window.location.origin;
}

export interface Tab {
  id: string;
  title: string;
  url?: string;
  /** Knowledge-map node backing this page tab, when the tab was opened from a node. */
  mapNodeId?: string;
  /** Knowledge-map node_type of the backing node (e.g. page:intro / page:quiz); drives current-context slot classification. */
  nodeType?: string;
  type?: "map" | "page" | "preview" | "wrongbook" | "help" | "dependency-graph" | "note";
  /** Markdown note identity frozen when the tab was opened. */
  noteScope?: NoteScope;
  noteNodeId?: string;
  noteUid?: string;
  noteReadOnly?: boolean;
  /** Bumped when a revert/undo must reload this note from the restored identity. */
  noteReloadKey?: number;
  /** A restored tab must ask before applying an older local draft automatically. */
  noteDraftRequireConfirm?: boolean;
  /** Node ID for wrongbook tabs (used to fetch wrongbook data) */
  wrongbookNodeId?: string;
  /** V15: 软链接页签横幅信息（link 打开的仍是目标页，banner 说明来源 + 跳转原文） */
  linkInfo?: LinkInfo;
  previewData?: FullMapData;
  previewCommitHash?: string;
  /** Transient UI flag: page content has been updated on server, user should refresh */
  needsRefresh?: boolean;
  /** Bumped when the user explicitly refreshes this tab: remounts only this tab's iframe. */
  pageReloadKey?: number;
}

interface TabBarProps {
  tabs: Tab[];
  activeTabId: string;
  onTabClick: (tabId: string) => void;
  onTabClose: (tabId: string) => void;
  onCloseAll: () => void;
  onCloseRight: (tabId: string) => void;
  onCloseLeft: (tabId: string) => void;
  onCloseOther: (tabId: string) => void;
  /** Return to the map and center the node backing a page tab. */
  onReturnToMap?: (nodeId: string) => void;
  /**
   * DUAL-MODE WARNING: `vertical` controls tab layout direction.
   * - true  → CSS Grid 2-column (2-per-row grid, used by MOBILE pages view)
   * - false / undefined → horizontal flex single-row (used by DESKTOP)
   *
   * Mobile Layout passes `vertical` for the pages-view tab grid.
   * Desktop Layout must NOT pass `vertical` — PC browsers need single-row tabs.
   * See Layout.mobile.test.tsx "TabBar vertical prop differs by device".
   */
  vertical?: boolean;
  /** Desktop only: fixed-width slot at the far right that tabs never cover (e.g. layout toggle) */
  rightSlot?: React.ReactNode;
}

export function TabBar({ tabs, activeTabId, onTabClick, onTabClose, onCloseAll, onCloseRight, onCloseLeft, onCloseOther, onReturnToMap, vertical, rightSlot }: TabBarProps) {
  const { t } = useTranslation();
  const [contextTab, setContextTab] = useState<{ tabId: string; x: number; y: number } | null>(null);

  const isClosable = (tabId: string) => tabId !== "map";

  /**
   * 该标签对应的「浏览器可直接打开的 URL」；没有则返回 null（菜单项置灰）。
   *
   * 分三类：
   *   · 应用内路由（如内置依赖树 `/dependency-graph`）——独立页面，整页可开
   *   · 笔记独立页（`/note?...`）——按 noteScope / noteNodeId / noteUid 现拼
   *   · 资源 URL（`/api/pages/...`、`/manual/...` 等）——直接开那个资源
   *
   * 为什么不一律用 `tab.url`：页签的 url 可能是**站内资源相对路径**，
   * 直接 window.open 也能用；但像内置依赖树、笔记这种"应用路由"而非资源，
   * 没有 url，需要在 url 缺失时按 type 兜底。都覆盖，取不到才置灰。
   */
  const browserUrlFor = (tabId: string): string | null => {
    const tab = tabs.find((t) => t.id === tabId);
    if (!tab) return null;
    // 应用内路由：内置依赖树有独立页面（/dependency-graph），整页打开
    if (tab.type === "dependency-graph") {
      return `${appBaseUrl()}/dependency-graph`;
    }
    // 笔记：Markdown 不在独立 HTML 文件里，走前端独立页 /note（复用 NoteViewer，可编辑）
    if (tab.type === "note") {
      if (!tab.noteScope || !tab.noteNodeId || !tab.noteUid) return null;
      return buildNoteStandaloneUrl(tab.noteScope, tab.noteNodeId, tab.noteUid, appBaseUrl());
    }
    if (tab.url) {
      // 已经是绝对 URL 就用原样；相对路径补上应用 base（桌面端为后端 http 地址）
      return /^https?:\/\//i.test(tab.url) ? tab.url : `${appBaseUrl()}${tab.url}`;
    }
    return null;
  };

  /** 在浏览器打开该标签（web 新标签；Electron 由 setWindowOpenHandler 转系统浏览器）。 */
  const openInBrowser = (tabId: string) => {
    const url = browserUrlFor(tabId);
    if (!url) return;
    window.open(url, "_blank", "noopener");
    setContextTab(null);
  };

  /** Resolve the node behind a page tab, including tabs persisted before mapNodeId existed. */
  const mapNodeIdFor = (tabId: string): string | null => {
    const tab = tabs.find((t) => t.id === tabId);
    if (!tab) return null;
    if (tab.mapNodeId) return tab.mapNodeId;
    if (tab.wrongbookNodeId) return tab.wrongbookNodeId;
    const match = tab.url?.match(/\/api\/pages\/[^/]+\/([^/]+)(?:\/|$)/);
    if (!match) return null;
    try {
      return decodeURIComponent(match[1]);
    } catch {
      return match[1];
    }
  };

  const returnToMap = (tabId: string) => {
    const nodeId = mapNodeIdFor(tabId);
    if (!nodeId || !onReturnToMap) return;
    onReturnToMap(nodeId);
    setContextTab(null);
  };

  const getContextMenuItems = (tabId: string) => {
    const idx = tabs.findIndex((t) => t.id === tabId);
    const hasLeftClosable = idx >= 0 && tabs.some((t, i) => i < idx && isClosable(t.id));
    const hasRightClosable = idx >= 0 && tabs.some((t, i) => i > idx && isClosable(t.id));
    const hasOtherClosable = tabs.some((t) => t.id !== tabId && isClosable(t.id));
    const mapNodeId = mapNodeIdFor(tabId);

    return [
      // 「在浏览器打开」：所有标签通用。找不到可打开 URL 的标签（如地图）置灰。
      { label: t("tabBar.openInBrowser"), action: () => openInBrowser(tabId), disabled: !browserUrlFor(tabId) },
      { label: t("tabBar.returnToMapNode"), action: () => returnToMap(tabId), disabled: !mapNodeId || !onReturnToMap },
      { label: t("tabBar.close"), action: () => onTabClose(tabId), disabled: !isClosable(tabId) },
      { label: t("tabBar.closeLeft"), action: () => onCloseLeft(tabId), disabled: !hasLeftClosable },
      { label: t("tabBar.closeRight"), action: () => onCloseRight(tabId), disabled: !hasRightClosable },
      { label: t("tabBar.closeOthers"), action: () => onCloseOther(tabId), disabled: !hasOtherClosable },
      { label: t("tabBar.closeAll"), action: () => onCloseAll(), disabled: !hasOtherClosable },
    ];
  };

  useEffect(() => {
    if (!contextTab) return;
    const handler = () => setContextTab(null);
    document.addEventListener("click", handler);
    return () => document.removeEventListener("click", handler);
  }, [contextTab]);

  // --- Container: CSS Grid 2-column when vertical, single-row flex when not ---
  // Desktop (non-vertical) with rightSlot: outer flex row = [scrollable tabs | fixed rightSlot]
  // so tabs' overflow never covers the rightSlot.
  const outerStyle: React.CSSProperties | undefined = !vertical && rightSlot
    ? {
        display: "flex",
        alignItems: "stretch",
        boxSizing: "border-box",
        borderBottom: "1px solid #ddd",
        backgroundColor: "#f5f5f5",
        flexShrink: 0,
        height: 32,
      }
    : undefined;

  const containerStyle: React.CSSProperties = vertical
    ? {
        display: "grid",
        gridTemplateColumns: "1fr 1fr",
        boxSizing: "border-box",
        borderBottom: "1px solid #ddd",
        backgroundColor: "#f5f5f5",
        flexShrink: 0,
      }
    : rightSlot
      ? {
          display: "flex",
          alignItems: "stretch",
          boxSizing: "border-box",
          flex: 1,
          minWidth: 0,
          overflowX: "auto",
          scrollbarWidth: "thin" as const,
        }
      : {
          display: "flex",
          alignItems: "stretch",
          boxSizing: "border-box",
          borderBottom: "1px solid #ddd",
          backgroundColor: "#f5f5f5",
          overflowX: "auto",
          flexShrink: 0,
          height: 32,
        };

  // --- Per-tab item style ---
  const tabItemStyle = (isActive: boolean): React.CSSProperties => vertical
    ? {
        display: "flex",
        alignItems: "center",
        gap: 4,
        padding: "0 12px",
        height: 32,
        cursor: "pointer",
        whiteSpace: "nowrap",
        fontSize: 13,
        fontFamily: "system-ui, -apple-system, sans-serif",
        boxShadow: isActive ? "inset 0 -2px 0 #4a90d9" : "inset 0 -2px 0 transparent",
        backgroundColor: isActive ? "#fff" : "transparent",
        color: isActive ? "#333" : "#666",
        fontWeight: isActive ? 500 : 400,
        userSelect: "none",
        overflow: "hidden",
      }
    : {
        display: "flex",
        alignItems: "center",
        gap: 4,
        padding: "0 12px",
        height: "100%",
        cursor: "pointer",
        whiteSpace: "nowrap",
        fontSize: 13,
        fontFamily: "system-ui, -apple-system, sans-serif",
        boxShadow: isActive ? "inset 0 -2px 0 #4a90d9" : "inset 0 -2px 0 transparent",
        backgroundColor: isActive ? "#fff" : "transparent",
        color: isActive ? "#333" : "#666",
        fontWeight: isActive ? 500 : 400,
        userSelect: "none",
        minWidth: 0,
      };

  const titleStyle: React.CSSProperties = vertical
    ? {
        overflow: "hidden",
        textOverflow: "ellipsis",
        lineHeight: "31px",
        display: "block",
        paddingTop: "1px",
        flex: 1,
        minWidth: 0,
      }
    : {
        overflow: "hidden",
        textOverflow: "ellipsis",
        lineHeight: "31px",
        display: "block",
        paddingTop: "1px",
      };

  // Inner tabs fragment (shared by both outer/wrapped and standalone modes)
  const tabsFragment = (
    <>
      {tabs.map((tab) => {
        const isActive = tab.id === activeTabId;
        const isMapTab = tab.id === "map";
        return (
          <div
            key={tab.id}
            data-testid="tab-item"
            data-tab-id={tab.id}
            onClick={() => onTabClick(tab.id)}
            onContextMenu={(e) => {
              e.preventDefault();
              setContextTab({ tabId: tab.id, x: e.clientX, y: e.clientY });
            }}
            style={tabItemStyle(isActive)}
          >
            <span style={titleStyle}>{tab.type === "preview" && "📄 "}{tab.type === "wrongbook" && "📕 "}{tab.type === "help" && "📖 "}{tab.type === "dependency-graph" && "🌲 "}{tab.title}{tab.needsRefresh && (
              <span
                style={{
                  display: "inline-block",
                  width: 6,
                  height: 6,
                  borderRadius: "50%",
                  backgroundColor: "#ff9800",
                  marginLeft: 4,
                  verticalAlign: "middle",
                }}
                title={t("tabBar.pageUpdated")}
              />
            )}</span>
            {!isMapTab && (
              <span
                onClick={(e) => {
                  e.stopPropagation();
                  onTabClose(tab.id);
                }}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  width: 16,
                  height: 16,
                  borderRadius: "50%",
                  fontSize: 11,
                  color: "#999",
                  cursor: "pointer",
                  flexShrink: 0,
                }}
                onMouseEnter={(e) => {
                  (e.target as HTMLElement).style.backgroundColor = "#ddd";
                  (e.target as HTMLElement).style.color = "#333";
                }}
                onMouseLeave={(e) => {
                  (e.target as HTMLElement).style.backgroundColor = "transparent";
                  (e.target as HTMLElement).style.color = "#999";
                }}
              >
                ×
              </span>
            )}
          </div>
        );
      })}
      {contextTab && (
        <div
          style={{
            position: "fixed",
            left: contextTab.x,
            top: contextTab.y,
            background: "#fff",
            border: "1px solid #ddd",
            borderRadius: 6,
            padding: "4px 0",
            boxShadow: "0 2px 8px rgba(0,0,0,0.15)",
            zIndex: 1000,
            minWidth: 140,
          }}
        >
          {getContextMenuItems(contextTab.tabId).map(({ label, action, disabled }) => (
            <div
              key={label}
              onClick={(e) => {
                e.stopPropagation();
                if (disabled) return;
                setContextTab(null);
                action();
              }}
              style={{
                padding: "6px 16px",
                cursor: disabled ? "not-allowed" : "pointer",
                fontSize: 13,
                whiteSpace: "nowrap",
                color: disabled ? "#bbb" : "#333",
              }}
              onMouseEnter={(e) => {
                if (disabled) return;
                e.currentTarget.style.background = "#f0f0f0";
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.background = "";
              }}
            >
              {label}
            </div>
          ))}
        </div>
      )}
    </>
  );

  // When vertical (mobile) ignore rightSlot; standalone container
  if (vertical || !rightSlot) {
    return (
      <div data-testid="tab-bar" style={containerStyle}>
        {tabsFragment}
      </div>
    );
  }

  // Desktop with rightSlot: outer reserves fixed width, inner scrolls
  return (
    <div data-testid="tab-bar" style={outerStyle}>
      <div style={containerStyle}>{tabsFragment}</div>
      <div
        data-testid="tab-bar-actions"
        style={{
          // 槽位是固定内容（地图选择器 + 聊天折叠按钮）。原先写死 width: 56 只够放
          // 折叠按钮，加入 MapSelector 后内容溢出槽位、按到聊天面板分隔条下面
          // （实测 1280px 窗口「管理」按钮中心落在拖拽条上，点不到）。改由内容撑开。
          flexShrink: 0,
          minWidth: 56,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          borderLeft: "1px solid #e0e0e0",
          backgroundColor: "#f5f5f5",
          padding: "0 4px",
          gap: 4,
        }}
      >
        {rightSlot}
      </div>
    </div>
  );
}
