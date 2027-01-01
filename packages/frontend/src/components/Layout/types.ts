import type { MutableRefObject, RefCallback, RefObject } from "react";
import type { ChatPanelHandle } from "../ChatPanel/ChatPanel.js";
import type { DependencyGraphEditorHandle } from "../DependencyGraph/DependencyGraphEditor.js";
import type { KnowledgeMapHandle } from "../KnowledgeMap/KnowledgeMap.js";
import type { MobileView } from "../MobileBottomNav/MobileBottomNav.js";
import type { PolicyType } from "../PrivacyPolicy/PrivacyPolicy.js";
import type { Tab } from "../TabBar/TabBar.js";
import type { CommitInfo, ContentSearchMode, ContentSearchResult, FullMapData, LinkInfo } from "../../services/api/index.js";
import type { GuidanceWord, KnowledgeNode, NoteScope, PlanForkResult, ShareExportPreview } from "@knowledge-world/shared";

export interface PendingExportPreview {
  readonly kind: "subtree" | "full-map";
  readonly nodeId?: string;
  readonly preview: ShareExportPreview;
}

export interface LayoutProps {
  onLogout: () => void;
}

/**
 * Props accepted by DesktopLayout / MobileLayout / SharedOverlays. This is the
 * full LayoutState returned by useLayoutState, spread verbatim via `{...L}`.
 */
export type LayoutViewProps = LayoutState & {
  isMobile: boolean;
  graphSlotRef?: RefCallback<HTMLDivElement>;
  onLogout: () => void;
};

/**
 * Normalize an i18n language tag to one of the three manual directories that
 * ship (zh-CN / zh-TW / en-US). Falls back to zh-CN for anything unrecognized
 * (including short codes like "en", "zh", or "zh-TW" variants) so the manual
 * never 404s.
 */
export function normalizeManualLang(language: string): "zh-CN" | "zh-TW" | "en-US" {
  const lower = language.toLowerCase();
  if (lower.startsWith("en")) return "en-US";
  if (lower === "zh-tw" || lower === "zh-hant" || lower.startsWith("zh-tw")) return "zh-TW";
  if (lower.startsWith("zh")) return "zh-CN";
  return "zh-CN";
}

/**
 * Shape returned by useLayoutState. Contains every piece of shared state,
 * setters, refs and callbacks used by both the desktop and mobile layout
 * branches (plus the shared overlays). Passed verbatim (`{...L}`) to
 * DesktopLayout / MobileLayout / SharedOverlays.
 */
export interface LayoutState {
  // Persisted / plain UI state
  chatWidth: number;
  setChatWidth: (w: number) => void;
  collapsed: boolean;
  setCollapsed: (c: boolean) => void;
  dragging: boolean;
  mapRefreshKey: number;
  isStreaming: boolean;
  setIsStreaming: (v: boolean) => void;
  highlightNodeIds: string[];
  setHighlightNodeIds: (v: string[]) => void;
  settingsOpen: boolean;
  setSettingsOpen: (v: boolean) => void;
  settingsLlmTarget?: { configId?: string; add?: boolean };
  openModelSettings: (configId?: string) => void;
  historyOpen: boolean;
  setHistoryOpen: (v: boolean) => void;
  profileOpen: boolean;
  setProfileOpen: (v: boolean) => void;
  profileDirty: boolean;
  setProfileDirty: (v: boolean) => void;
  learningPlansOpen: boolean;
  setLearningPlansOpen: (v: boolean) => void;
  skillsOpen: boolean;
  setSkillsOpen: (v: boolean) => void;
  gitAvailable: boolean | null;

  selectedNodeId: string | null;
  setSelectedNodeId: (v: string | null) => void;
  /** 用户点选节点（手势版 setSelectedNodeId，附带视图同步标记）。 */
  handleNodeSelect: (v: string | null) => void;
  selectedNodeLabel?: string;
  handleSelectedNodeChange: (node: Pick<KnowledgeNode, "id" | "label"> | null) => void;
  handleLocateNode: (nodeId: string) => void;

  /** ChatPanel 会话镜像（view-state 推送用）。 */
  activeSessionId: string | null;
  /** KnowledgeMap 折叠变更回传（镜像 + 视图同步标记）。 */
  handleCollapsedChange: (ids: string[]) => void;
  /** ChatPanel 会话变更回传（镜像 + 手势时旧视图落盘；基线恢复只镜像）。 */
  handleActiveSessionChange: (sessionId: string | null, baseline?: boolean) => void;

  // Edit mode
  editMode: boolean;
  setEditMode: (v: boolean) => void;
  selectedNodeIds: Set<string>;
  setSelectedNodeIds: (v: Set<string>) => void;
  confirmDeleteOpen: boolean;
  setConfirmDeleteOpen: (v: boolean) => void;
  deleting: boolean;
  importModalOpen: boolean;
  setImportModalOpen: (v: boolean) => void;
  exportPreview: PendingExportPreview | null;
  setExportPreview: (value: PendingExportPreview | null) => void;
  exportingPreview: boolean;
  closeExportPreview: () => void;
  confirmExportPreview: () => Promise<void>;
  /** F07/F08：跨图复制/移入弹窗（可选，旧测试替身可不提供）。 */
  transferNodeId?: string | null;
  openTransferModal?: (nodeId: string) => void;
  closeTransferModal?: () => void;
  /**
   * P2-2a 跨图粘贴请求（右键复制/剪切 → 切图 → 粘贴）。
   * sourceMapId 为来源图，mode 由剪贴板模式决定（copy/cut→move）。
   */
  transferRequest?: {
    nodeIds: string[];
    sourceMapId: string;
    mode: "copy" | "move";
  } | null;
  openCrossMapPaste?: (
    clipboard: { mode: "cut" | "copy"; nodeIds: string[]; sourceMapId?: string | null },
    targetParentId: string,
  ) => void;
  closeTransferRequest?: () => void;
  /** 跨图粘贴传输确认后的收尾（cut 清剪贴板 + 刷图；copy 保留）。 */
  handleTransferRequestComplete?: () => void;

  // Preview revert
  previewRevertTarget: { hash: string; title: string } | null;
  setPreviewRevertTarget: (v: { hash: string; title: string } | null) => void;
  previewReverting: boolean;
  previewRevertWarnings: string[];
  setPreviewRevertWarnings: (v: string[]) => void;

  // Mobile view
  mobileView: MobileView;
  setMobileView: (v: MobileView) => void;
  mobileSelectedPageId: string | null;
  setMobileSelectedPageId: (v: string | null) => void;
  moreSheetOpen: boolean;
  setMoreSheetOpen: (v: boolean) => void;

  // Search
  searchOpen: boolean;
  setSearchOpen: (v: boolean) => void;

  // Sidebar pin
  sidebarPinned: boolean;
  setSidebarPinned: (v: boolean) => void;

  // Privacy / EULA modal
  policyModalOpen: boolean;
  setPolicyModalOpen: (v: boolean) => void;
  policyModalType: PolicyType;
  setPolicyModalType: (v: PolicyType) => void;

  // Guidance popover
  guidancePopover: {
    nodeId: string;
    nodeLabel: string;
    words: GuidanceWord[];
    anchorRect: DOMRect;
  } | null;
  setGuidancePopover: (v: LayoutState["guidancePopover"]) => void;

  // Tabs
  tabs: Tab[];
  setTabs: (v: Tab[] | ((prev: Tab[]) => Tab[])) => void;
  activeTabId: string;
  setActiveTabId: (v: string | ((prev: string) => string)) => void;
  /** 用户点 Tab（手势版 setActiveTabId，附带视图同步标记）。 */
  handleTabClick: (tabId: string) => void;
  /** Return from a page tab to its backing node on the knowledge map. */
  handleReturnToMap: (nodeId: string) => void;

  // Refs
  containerRef: RefObject<HTMLDivElement | null>;
  panelRef: RefObject<HTMLDivElement | null>;
  chatPanelRef: MutableRefObject<ChatPanelHandle | null>;
  dependencyGraphRef: RefObject<DependencyGraphEditorHandle | null>;
  draggingRef: MutableRefObject<boolean>;
  chatWidthRef: MutableRefObject<number>;
  knowledgeMapRef: MutableRefObject<KnowledgeMapHandle | null>;
  guidanceAbortRef: MutableRefObject<AbortController | null>;
  handleOpenHelpRef: MutableRefObject<((page?: string) => void) | null>;

  // Derived
  displayWidth: number;
  activeTab: Tab | undefined;
  mobileActivePage: Tab | null | undefined;

  // Callbacks
  handleSearchSelect: (nodeId: string) => void;
  handleSearchNoteOpen: (nodeId: string, readOnly: boolean) => void;
  /** 内容搜索（正文命中）→ 打开命中所在的**文件**（而不是节点显示页）。见 search-open-target.ts。 */
  handleSearchContentSelect: (result: ContentSearchResult) => void;
  /** 内容搜索降级提示（4s 自动消失）。 */
  searchNotice: string | null;
  setSearchNotice: (v: string | null) => void;
  handleEditModeToggle: () => void;
  handleExitEditMode: () => void;
  handleUndo: () => Promise<void>;
  handleBatchDelete: () => Promise<void>;
  handleExportNode: (nodeId: string) => Promise<void>;
  handleExportFullMap: () => Promise<void>;
  handleImportNode: (nodeId: string) => void;
  /** 导入收尾：计划包需据 result.kind 决定跳计划面板并报数（见 useLayoutState）。 */
  handleImportComplete: (result?: PlanForkResult) => void;
  closeTab: (tabId: string) => void;
  handlePreviewRevert: () => Promise<void>;
  handleOpenPreviewTab: (data: FullMapData, commitInfo: CommitInfo) => void;
  handleMouseDown: (e: React.MouseEvent) => void;
  handleMouseMove: (e: MouseEvent) => void;
  handleMouseUp: () => void;
  handleMapUpdate: (updatedNodeIds?: string[]) => void;
  refreshMap: (opts?: { markTabs?: boolean }) => void;
  handleManualRefresh: () => void;
  handleRefreshPage: (tabId: string) => void;
  openPageTab: (url: string, title?: string, silent?: boolean, linkInfo?: LinkInfo, mapNodeId?: string) => string;
  openNoteTab: (nodeId: string, label: string, noteUid: string, readOnly: boolean, scope: NoteScope) => string;
  openDependencyGraph: () => void;
  /** P2-2c：旧地址找回（切目标图 + 开目标页；可选，旧测试替身可不提供）。 */
  handleOpenMovedTarget?: (target: { targetMapId: string; targetNodeId: string; targetFile: string | null }) => void;
  handleOpenHelp: (page?: string) => void;
  handleOpenDebug: () => void;
  /** 用系统浏览器打开网页版（自动探测后端端口）。 */
  handleOpenInBrowser: () => void;
  closeAllTabs: () => void;
  closeRightTabs: (tabId: string) => void;
  closeLeftTabs: (tabId: string) => void;
  closeOtherTabs: (tabId: string) => void;
  handleNodePageOpen: (nodeId: string, htmlFile: string, label: string, nodeType?: string, silentOrLinkInfo?: boolean | LinkInfo, maybeLinkInfo?: LinkInfo, readOnlyNote?: boolean) => string | null;
  handlePlanGotoNode: (nodeId: string) => void;
  handleSubmitAnswers: (payload: { answers: Record<string, string | string[]>; nodeId: string; htmlFile: string }) => void;
  handleGuidanceIconClick: (nodeId: string, anchorRect: DOMRect) => Promise<void>;
  handleGuidanceWordClick: (word: GuidanceWord) => void;
  handleMobileViewChange: (view: MobileView) => void;
  handleMobilePageClick: (tabId: string) => void;
  handleMobilePageBack: () => void;
  handleMobileBack: () => void;
  onSearchContent: (q: string, mode: ContentSearchMode) => Promise<ContentSearchResult[]>;
}
