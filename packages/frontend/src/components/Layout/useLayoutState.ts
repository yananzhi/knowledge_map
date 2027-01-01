import { useState, useRef, useCallback, useEffect } from "react";
import { useTranslation } from "react-i18next";
import type { KnowledgeNode, NoteScope } from "@knowledge-world/shared";
import {
  apiBatchDeleteNodes,
  apiGetMap,
  parseHasReferrersError,
  apiExportSubtree,
  apiExportFullMap,
  apiPreviewExportSubtree,
  apiPreviewExportFullMap,
  apiRevertToCommit,
  apiListCommits,
  apiGetNodeGuidance,
  apiCheckGitStatus,
  apiSearchContent,
  apiGetPageVersions,
  apiReadNote,
  apiGetViewState,
  apiPutViewState,
  getDefaultBaseUrl,
  type CommitInfo,
  type ContentSearchMode,
  type ContentSearchResult,
  type FullMapData,
  type LinkInfo,
} from "../../services/api/index.js";
import { getUserId } from "../../services/config.js";
import { getCurrentMapId, registerMapSwitchGuard, confirmMapSwitch } from "../../services/map-scope.js";
import { alertDialog, confirmDialog } from "../AppDialog/index.js";
import { resolveLastSessionId } from "../../services/chat-local-keys.js";
import { saveClipboard } from "../KnowledgeMap/tree-utils.js";
import { shouldApplyRemoteSession } from "../../services/session-hint.js";
import { usePersistedState } from "../../hooks/usePersistedState.js";
import { useViewStateSync } from "../../hooks/useViewStateSync.js";
import { putViewStateBeacon } from "../../services/view-state-beacon.js";
import { useMapSyncPoller } from "../../hooks/useMapSyncPoller.js";
import { usePageVersionPoller } from "../../hooks/usePageVersionPoller.js";
import { parsePageFileUrl, resolveTabPageUrl } from "../../hooks/pageFileUrl.js";
import { useIsMobile } from "../../contexts/DeviceContext.js";
import { useDeploymentMode } from "../../contexts/DeploymentModeContext.js";
import { useMapsOptional } from "../../contexts/MapContext.js";
import { nextMobileSelectedPageId } from "./mobile-view-selection.js";
import { markNoteTabsForReload } from "./reload-note-tabs.js";
import type { ChatPanelHandle } from "../ChatPanel/ChatPanel.js";
import type { DependencyGraphEditorHandle } from "../DependencyGraph/DependencyGraphEditor.js";
import type { KnowledgeMapHandle } from "../KnowledgeMap/KnowledgeMap.js";
import type { MobileView } from "../MobileBottomNav/MobileBottomNav.js";
import type { PolicyType } from "../PrivacyPolicy/PrivacyPolicy.js";
import type { Tab } from "../TabBar/TabBar.js";
import { NODE_FALLBACK_GUIDANCE, type GuidanceWord, type PlanForkResult } from "@knowledge-world/shared";
import type { LayoutViewProps, PendingExportPreview } from "./types.js";
import { normalizeManualLang } from "./types.js";
import { openDebugDashboard } from "../../utils/open-debug.js";
import { openAppInBrowser } from "../../utils/open-in-browser.js";
import { resolveOpenableNode } from "./plan-goto.js";
import { deleteNoteDraftsForNote } from "../../services/notes/draft-store.js";
import {
  applyConfirmResult,
  resolveSearchOpenTarget,
  searchHitPageUrl,
  type SearchOpenDecision,
  type SearchTargetNodeView,
} from "./search-open-target.js";

const MIN_WIDTH = 240;
const MAX_WIDTH = 1000;
const DEFAULT_WIDTH = 480;
const COLLAPSED_WIDTH = 32;

const USER_ID = getUserId();

/** 视图状态按当前地图分桶（旧布局没有地图时退回用户键）。 */
function currentScopeKey(): string {
  return getCurrentMapId() ?? USER_ID;
}

/** P2-2c 跨图找回的待开标签（切图重载后由挂载 effect 消费，一次性）。 */
function pendingTabKey(userId: string): string {
  return `knowledge-world:pendingTab:${userId}`;
}

/**
 * All shared state, refs, effects and callbacks used by both the desktop and
 * mobile layout branches of Layout. Co-located here so that React's Rules of
 * Hooks are satisfied unconditionally regardless of which branch renders,
 * and so the two presentational branches stay pure.
 *
 * Returns a LayoutState object spread verbatim into DesktopLayout /
 * MobileLayout / SharedOverlays.
 */
export function useLayoutState({ onLogout: _onLogout }: { onLogout: () => void }): LayoutViewProps {
  const { t, i18n } = useTranslation();
  const isMobile = useIsMobile();
  const deploymentMode = useDeploymentMode();
  const maps = useMapsOptional();
  const mapId = maps?.currentMapId ?? getCurrentMapId();
  const compatMapId = maps?.compatMapId ?? null;

  const [chatWidth, setChatWidth] = usePersistedState(`knowledge-world:ui:${USER_ID}:chatWidth:v2`, DEFAULT_WIDTH, { throttleMs: 300 });
  const [collapsed, setCollapsed] = usePersistedState(`knowledge-world:ui:${USER_ID}:chatCollapsed`, false);

  // One-time migration: carry over old chatWidth key to v2 with new limits
  useEffect(() => {
    const oldKey = `knowledge-world:ui:${USER_ID}:chatWidth`;
    const newKey = `knowledge-world:ui:${USER_ID}:chatWidth:v2`;
    const oldVal = localStorage.getItem(oldKey);
    const newVal = localStorage.getItem(newKey);
    if (oldVal && !newVal) {
      try {
        const parsed = JSON.parse(oldVal);
        const migrated = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Number(parsed)));
        if (!Number.isNaN(migrated)) {
          setChatWidth(migrated);
        }
      } catch { /* ignore malformed value */ }
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const [dragging, setDragging] = useState(false);
  const [mapRefreshKey, setMapRefreshKey] = useState(0);
  /** True while a chat turn is streaming in this window. Used to pause the map
   *  sync poller (the SSE reactive refresh handles same-window updates); other
   *  windows/tabs keep polling since they don't share this flag. */
  const [isStreaming, setIsStreaming] = useState(false);
  const [highlightNodeIds, setHighlightNodeIds] = useState<string[]>([]);
  const [settingsOpen, setSettingsVisible] = useState(false);
  const [settingsLlmTarget, setSettingsLlmTarget] = useState<{ configId?: string; add?: boolean }>();
  const setSettingsOpen = useCallback((open: boolean) => {
    setSettingsLlmTarget(undefined);
    setSettingsVisible(open);
  }, []);
  const openModelSettings = useCallback((configId?: string) => {
    setSettingsLlmTarget({ configId, add: !configId });
    setSettingsVisible(true);
  }, []);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [profileDirty, setProfileDirty] = useState(false);
  const [learningPlansOpen, setLearningPlansOpen] = useState(false);
  const [skillsOpen, setSkillsOpen] = useState(false);
  /** Whether git is available on the system. null = not yet checked. */
  const [gitAvailable, setGitAvailable] = useState<boolean | null>(null);
  const [selectedNodeId, setSelectedNodeId] = usePersistedState<string | null>(`knowledge-world:map:${currentScopeKey()}:selectedNodeId`, null);
  const [selectedNode, setSelectedNode] = useState<Pick<KnowledgeNode, "id" | "label"> | null>(null);
  // --- 跨端视图状态同步（view-state）---
  // poke 中转 ref：用户手势包装器定义在 hook 挂载点之前，先经 ref 调用。
  const viewSyncPokeRef = useRef(() => {});
  const viewSyncSwitchRef = useRef((_prev: string | null, _next: string | null) => {});
  /** ChatPanel 会话镜像（view-state 推送需要当前会话指针）。 */
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  /** KnowledgeMap 折叠镜像（state 在 KnowledgeMap 内，经 onCollapsedChange 回传）。 */
  const [collapsedMirror, setCollapsedMirror] = useState<string[]>(() => {
    try {
      const stored = localStorage.getItem(`knowledge-world:map:${currentScopeKey()}:collapsedNodeIds`);
      const parsed: unknown = stored ? JSON.parse(stored) : [];
      return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
    } catch {
      return [];
    }
  });
  /** 用户点选节点（手势）：更新选中 + 标记视图同步。远端应用走 setSelectedNodeId 直写（不推）。 */
  const handleNodeSelect = useCallback((nodeId: string | null) => {
    setSelectedNodeId(nodeId);
    viewSyncPokeRef.current();
  }, []);
  const containerRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const chatPanelRef = useRef<ChatPanelHandle>(null);
  const dependencyGraphRef = useRef<DependencyGraphEditorHandle>(null);
  const draggingRef = useRef(false);
  const chatWidthRef = useRef(chatWidth);

  // Edit mode state
  const [editMode, setEditMode] = useState(false);
  const editModeRef = useRef(editMode);
  editModeRef.current = editMode;
  // F02：编辑未保存时切图先确认（避免整页重载丢改动）。
  useEffect(() => {
    return registerMapSwitchGuard(
      () => !editModeRef.current || confirmDialog({
        title: t("appDialog.unsavedTitle"),
        message: "当前有未保存的编辑，切换地图会放弃这些修改。继续？",
        tone: "warning",
      }),
    );
  }, [t]);
  // 切换地图会重载整个窗口，即使依赖树此刻在后台也会被卸载。
  useEffect(() => registerMapSwitchGuard(() => dependencyGraphRef.current?.requestClose() ?? true), []);
  const [selectedNodeIds, setSelectedNodeIds] = useState<Set<string>>(new Set());
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [exportPreview, setExportPreview] = useState<PendingExportPreview | null>(null);
  const [exportingPreview, setExportingPreview] = useState(false);
  const [transferNodeId, setTransferNodeId] = useState<string | null>(null);
  const [transferRequest, setTransferRequest] = useState<{
    nodeIds: string[];
    sourceMapId: string;
    mode: "copy" | "move";
  } | null>(null);

  // Preview revert state
  const [previewRevertTarget, setPreviewRevertTarget] = useState<{ hash: string; title: string } | null>(null);
  const [previewReverting, setPreviewReverting] = useState(false);
  const [previewRevertWarnings, setPreviewRevertWarnings] = useState<string[]>([]);

  // Mobile view state
  const [mobileView, setMobileView] = useState<MobileView>("map");
  const [mobileSelectedPageId, setMobileSelectedPageId] = useState<string | null>(null);
  const [moreSheetOpen, setMoreSheetOpen] = useState(false);

  // Search state
  const [searchOpen, setSearchOpen] = useState(false);
  /** 内容搜索命中降级时的非阻塞提示（4s 自动消失）。 */
  const [searchNotice, setSearchNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!searchNotice) return;
    const timer = window.setTimeout(() => setSearchNotice(null), 4000);
    return () => window.clearTimeout(timer);
  }, [searchNotice]);
  const knowledgeMapRef = useRef<KnowledgeMapHandle>(null);

  // Sidebar pin — kept pinned while interacting with map/chat (desktop only)
  const [sidebarPinned, setSidebarPinned] = usePersistedState(`knowledge-world:ui:${USER_ID}:sidebarPinned`, false);

  // Privacy policy / EULA modal state
  const [policyModalOpen, setPolicyModalOpen] = useState(false);
  const [policyModalType, setPolicyModalType] = useState<PolicyType>("privacy");

  // Node guidance popover state
  const [guidancePopover, setGuidancePopover] = useState<{
    nodeId: string;
    nodeLabel: string;
    words: GuidanceWord[];
    anchorRect: DOMRect;
  } | null>(null);
  const guidanceAbortRef = useRef<AbortController | null>(null);

  // Search: select node from search result → highlight + zoom + close
  const handleSearchSelect = useCallback((nodeId: string) => {
    setHighlightNodeIds([nodeId]);
    setSearchOpen(false);
    if (isMobile) setMobileView("map");
  }, [isMobile]);

  /** 聊天建议卡指定节点：高亮并在移动端切回地图，不打开页面、不改当前页。 */
  const handleLocateNode = useCallback((nodeId: string) => {
    setHighlightNodeIds([nodeId]);
    if (isMobile) {
      setMobileView("map");
      setMobileSelectedPageId(null);
    }
  }, [isMobile]);

  // Check git availability on mount (cached for app lifetime)
  useEffect(() => {
    apiCheckGitStatus()
      .then((result) => setGitAvailable(result.gitAvailable))
      .catch(() => setGitAvailable(true)); // Network error — assume available, don't block UI
  }, []);

  // Ctrl/Cmd+K keyboard shortcut to toggle search
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "k") {
        e.preventDefault();
        setSearchOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  // Ref for handleOpenHelp — used by Electron IPC listener to avoid dependency cycles
  const handleOpenHelpRef = useRef<((page?: string) => void) | null>(null);

  // Electron menu: listen for menu:open-help IPC event
  // Note: postMessage from manual HTML pages is handled via PageViewer's onOpenHelpPage prop
  useEffect(() => {
    if (deploymentMode !== "desktop") return;
    const api = (window as unknown as { electronAPI?: { onMenuOpenHelp: (cb: () => void) => () => void } }).electronAPI;
    if (!api?.onMenuOpenHelp) return;
    const unsubscribe = api.onMenuOpenHelp(() => {
      handleOpenHelpRef.current?.();
    });
    return unsubscribe;
  }, [deploymentMode]);

  const handleEditModeToggle = useCallback(() => {
    setEditMode((prev) => !prev);
    setSelectedNodeIds(new Set());
    handleNodeSelect(null); // Clear legacy selection — edit mode uses selectedNodeIds
    setConfirmDeleteOpen(false);
  }, [handleNodeSelect]);

  const handleExitEditMode = useCallback(() => {
    setEditMode(false);
    setSelectedNodeIds(new Set());
    handleNodeSelect(null); // Clear legacy selection on exit
    setConfirmDeleteOpen(false);
    // Refresh map in case it was modified externally
    setMapRefreshKey((k) => k + 1);
  }, [handleNodeSelect]);

  const handleUndo = useCallback(async () => {
    try {
      const { commits } = await apiListCommits(USER_ID, 0, 10);
      // Find the most recent pre-snapshot commit (pre-move / pre-clone / pre-batch-delete)
      const preCommit = commits.find((c) =>
        c.message.startsWith("pre-move:") || c.message.startsWith("pre-clone:") || c.message.startsWith("pre-batch-delete:")
      );
      if (!preCommit) return; // No undo-able commit found
      await apiRevertToCommit(USER_ID, preCommit.fullHash);
      setSelectedNodeIds(new Set());
      handleNodeSelect(null); // Clear legacy selection after undo
      setMapRefreshKey((k) => k + 1);
    } catch (err) {
      console.error("Undo failed:", err);
    }
  }, [handleNodeSelect]);

  const handleBatchDelete = useCallback(async () => {
    if (selectedNodeIds.size === 0) return;
    const deletingRootIds = [...selectedNodeIds];
    const draftIdentities: Array<{ userId: string; mapId: string | null; noteUid: string }> = [];
    try {
      const map = await apiGetMap(USER_ID);
      const mapId = getCurrentMapId();
      const subtree = new Set<string>();
      const stack = [...deletingRootIds];
      while (stack.length > 0) {
        const id = stack.pop()!;
        if (subtree.has(id)) continue;
        subtree.add(id);
        const node = map.nodes[id];
        if (node) for (const childId of node.children) stack.push(childId);
      }
      for (const id of subtree) {
        const node = map.nodes[id];
        if (
          node
          && node.node_type === "page:note"
          && !node.is_link
          && typeof node.note_uid === "string"
        ) {
          draftIdentities.push({ userId: USER_ID, mapId, noteUid: node.note_uid });
        }
      }
    } catch {
      // Draft cleanup is best-effort; deletion must still proceed.
    }
    setDeleting(true);
    try {
      try {
        await apiBatchDeleteNodes(USER_ID, deletingRootIds);
      } catch (err) {
        // V15: 删有前置引用的真节点 → 409 附引用清单+revision 基线，二次确认后带名单 force 重试；
        // 名单只连带确认过的引用，revision 保证干预→重试间树没变（变了就 409 revision_conflict 重确认）。
        const info = parseHasReferrersError(err);
        if (!info) throw err;
        const list = info.referrers.map((r) => `「${r.linkLabel}」（在「${r.parentLabel}」之下）`).join("、");
        const ok = await confirmDialog({
          title: t("layout.confirmDelete"),
          message: t("map.deleteBlockedByReferrers", { count: info.referrers.length, list }),
          confirmLabel: t("layout.confirmDelete"),
          tone: "danger",
        });
        if (!ok) {
          setDeleting(false);
          return;
        }
        try {
          await apiBatchDeleteNodes(USER_ID, deletingRootIds, undefined, info.revision, info.referrers.map((r) => r.linkId));
        } catch (err2) {
          if (err2 instanceof Error && err2.message.includes("revision_conflict")) {
            // 间隙树变了：刷新后让用户重选重删（名单已过期，不硬来）
            setMapRefreshKey((k) => k + 1);
          }
          throw err2;
        }
      }
      await Promise.all(draftIdentities.map((identity) => deleteNoteDraftsForNote(identity)));
      setMapRefreshKey((k) => k + 1);
      setSelectedNodeIds(new Set());
      setEditMode(false);
      setConfirmDeleteOpen(false);
    } catch (err) {
      void alertDialog({
        title: t("appDialog.noticeTitle"),
        message: t("layout.batchDeleteFailed", { error: err instanceof Error ? err.message : String(err) }),
        tone: "danger",
      });
    } finally {
      setDeleting(false);
    }
  }, [selectedNodeIds, t]);

  const handleExportNode = useCallback(async (nodeId: string) => {
    try {
      const preview = await apiPreviewExportSubtree(USER_ID, nodeId);
      setExportPreview({ kind: nodeId === "root" ? "full-map" : "subtree", nodeId, preview });
    } catch (err) {
      void alertDialog({
        title: t("appDialog.noticeTitle"),
        message: t("layout.exportFailed", { error: err instanceof Error ? err.message : String(err) }),
        tone: "danger",
      });
    }
  }, [t]);

  const handleExportFullMap = useCallback(async () => {
    try {
      const preview = await apiPreviewExportFullMap(USER_ID);
      setExportPreview({ kind: "full-map", preview });
    } catch (err) {
      void alertDialog({
        title: t("appDialog.noticeTitle"),
        message: t("layout.exportFailed", { error: err instanceof Error ? err.message : String(err) }),
        tone: "danger",
      });
    }
  }, [t]);

  const closeExportPreview = useCallback(() => {
    if (!exportingPreview) setExportPreview(null);
  }, [exportingPreview]);

  const confirmExportPreview = useCallback(async () => {
    if (!exportPreview || exportingPreview) return;
    setExportingPreview(true);
    try {
      const blob = exportPreview.kind === "full-map"
        ? await apiExportFullMap(USER_ID, undefined, undefined, exportPreview.preview.package_digest)
        : await apiExportSubtree(
          USER_ID,
          exportPreview.nodeId ?? "root",
          undefined,
          undefined,
          exportPreview.preview.package_digest,
        );
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = exportPreview.kind === "full-map" || exportPreview.nodeId === "root"
        ? "knowledge-map-share.zip"
        : `${exportPreview.nodeId}-share.zip`;
      a.click();
      URL.revokeObjectURL(url);
      setExportPreview(null);
    } catch (err) {
      void alertDialog({
        title: t("appDialog.noticeTitle"),
        message: t("layout.exportFailed", { error: err instanceof Error ? err.message : String(err) }),
        tone: "danger",
      });
    } finally {
      setExportingPreview(false);
    }
  }, [exportPreview, exportingPreview, t]);

  const handleImportNode = useCallback((nodeId: string) => {
    handleNodeSelect(nodeId);
    setImportModalOpen(true);
  }, [handleNodeSelect]);

  const openTransferModal = useCallback((nodeId: string) => {
    setTransferNodeId(nodeId);
  }, []);
  const closeTransferModal = useCallback(() => {
    setTransferNodeId(null);
  }, []);

  /**
   * P2-2a：跨图粘贴接 TransferModal。cut → move，copy → copy；
   * 目标默认当前图（弹窗内仍可改）。targetParentId 暂只做“用户在某节点下点粘贴”
   * 的意图记录：弹窗打开后用户仍需在目标父下拉中确认一次（与右键入口一致，
   * 避免跨图 id 巧合误挂）。
   */
  const openCrossMapPaste = useCallback(
    (
      clipboard: { mode: "cut" | "copy"; nodeIds: string[]; sourceMapId?: string | null },
      _targetParentId: string,
    ) => {
      if (!clipboard.sourceMapId || clipboard.nodeIds.length === 0) return;
      setTransferRequest({
        nodeIds: [...clipboard.nodeIds],
        sourceMapId: clipboard.sourceMapId,
        mode: clipboard.mode === "cut" ? "move" : "copy",
      });
    },
    [],
  );
  const closeTransferRequest = useCallback(() => {
    setTransferRequest(null);
  }, []);

  // handleTransferRequestComplete 定义在 refreshMap 之后（依赖它），见下方。

  /**
   * 导入完成后的收尾（设计 §4.4）。
   * 叶子树导入照旧只刷地图；计划包额外**跳到学习计划面板**并如实报数——
   * 否则用户导完计划却看不到它，等于白导。
   * 判定用「kind 以 plan 开头」：子树包没有 kind（老结果同样没有），一律不跳，零回归。
   */
  const handleImportComplete = useCallback((result?: PlanForkResult) => {
    setMapRefreshKey((k) => k + 1);
    setImportModalOpen(false);

    const kind = result?.kind;
    if (kind !== "plan" && kind !== "plan-with-pages") return;

    setLearningPlansOpen(true);
    // 计数一律取服务端返回值（锁内实际数），不用预览数——设计 C11
    const pages = Object.keys(result?.id_map ?? {}).length;
    const summary = t("import.importedPlan", {
      goal: result?.plan_goal ?? "",
      pages,
      renamed: result?.renamed_pages ?? 0,
      dead: result?.dead_links ?? 0,
    });
    // 父节点在预览与确认之间消失 ⇒ 服务端回退到根。必须告知，否则用户以为挂到了自己选的地方
    const fallbackNote = result?.parent_fallback ? `\n${t("import.parentFallback")}` : "";
    void alertDialog({
      title: t("appDialog.noticeTitle"),
      message: `${summary}${fallbackNote}`,
    });
  }, [t]);

  // Tab state (declared early — used by handlePreviewRevert below)
  const [tabs, setTabs] = usePersistedState<Tab[]>(`knowledge-world:ui:${currentScopeKey()}:tabs`, [{ id: "map", title: t("layout.knowledgeMap") }]);
  const [activeTabId, setActiveTabId] = usePersistedState(`knowledge-world:ui:${currentScopeKey()}:activeTabId`, "map");
  /** 与 tabs 同步的最新快照：用于在"不放进 setState updater"的地方读当前 tab（避免 updater 双跑/闭包陈旧）。 */
  const tabsRef = useRef<Tab[]>(tabs);
  tabsRef.current = tabs;
  const reloadNoteTabs = useCallback(() => {
    setTabs((prev) => markNoteTabsForReload(prev));
  }, []);

  // Clean up stale preview tabs and transient needsRefresh flags from previous sessions
  useEffect(() => {
    setTabs((prev) => {
      const next = prev
        .filter((t) => t.type !== "preview")
        .map(({ needsRefresh, ...rest }) => rest as Tab);
      if (next.length !== prev.length) {
        setActiveTabId((a) => next.some((t) => t.id === a) ? a : "map");
      }
      return next;
    });
  }, []);

  // 按操作发生时的标签 ID 一次性关闭。确认或保存期间新开的标签不在这批里。
  const closeTabs = useCallback(async (targets: Tab[], fallback = "map") => {
    const removed = new Set(targets.map(tab => tab.id));
    removed.delete("map");
    if (removed.size === 0) return;
    const editor = dependencyGraphRef.current;
    if (editor && targets.some(tab => tab.type === "dependency-graph")) {
      try {
        if (!(await editor.requestClose())) return;
      } catch (err) {
        void alertDialog({ message: t("dependencyGraph.saveFailed", { error: err instanceof Error ? err.message : String(err) }), tone: "danger" });
        return;
      }
    }
    setTabs(prev => prev.filter(tab => !removed.has(tab.id)));
    setActiveTabId(prev => removed.has(prev) ? fallback : prev);
    setMobileSelectedPageId(prev => prev && removed.has(prev) ? null : prev);
    viewSyncPokeRef.current();
  }, [setTabs, setActiveTabId, t]);

  const closeTab = useCallback((tabId: string) => {
    void closeTabs(tabsRef.current.filter(tab => tab.id === tabId));
  }, [closeTabs]);

  /** 用户点 Tab（手势）：切换激活 + 标记视图同步。远端应用走 setActiveTabId 直写。 */
  const handleTabClick = useCallback((tabId: string) => {
    setActiveTabId(tabId);
    viewSyncPokeRef.current();
  }, []);

  /** Return from a page tab to its backing knowledge-map node. */
  const handleReturnToMap = useCallback((nodeId: string) => {
    handleTabClick("map");
    handleNodeSelect(nodeId);
    setHighlightNodeIds([nodeId]);
    // The highlight effect only zooms when a node is off-screen. Returning from
    // a page must center the source node even when it is already visible.
    window.setTimeout(() => knowledgeMapRef.current?.zoomToNode(nodeId), 500);
    if (isMobile) {
      setMobileView("map");
      setMobileSelectedPageId(null);
    }
  }, [handleTabClick, handleNodeSelect, isMobile]);

  // Handle revert from preview tab
  const handlePreviewRevert = useCallback(async () => {
    if (!previewRevertTarget) return;
    setPreviewReverting(true);
    try {
      const result = await apiRevertToCommit(USER_ID, previewRevertTarget.hash);
      if (result.success) {
        setPreviewRevertTarget(null);
        closeTab(activeTabId);
        setMapRefreshKey((k) => k + 1);
        reloadNoteTabs();
        if (result.warnings.length > 0) {
          setPreviewRevertWarnings(result.warnings);
        }
      }
    } catch (err) {
      void alertDialog({
        title: t("appDialog.noticeTitle"),
        message: t("layout.revertFailed", { error: err instanceof Error ? err.message : String(err) }),
        tone: "danger",
      });
    } finally {
      setPreviewReverting(false);
    }
  }, [previewRevertTarget, closeTab, activeTabId, reloadNoteTabs, t]);

  // Preview tab
  const handleOpenPreviewTab = useCallback((data: FullMapData, commitInfo: CommitInfo) => {
    setTabs((prev) => {
      const filtered = prev.filter((t) => t.type !== "preview");
      const newId = `preview-${commitInfo.fullHash.slice(0, 8)}`;
      setActiveTabId(newId);
      return [...filtered, {
        id: newId,
        title: `${t("layout.previewPrefix")}${commitInfo.userMessage}`,
        type: "preview" as const,
        previewData: data,
        previewCommitHash: commitInfo.fullHash,
      }];
    });
  }, [t]);

  const handleMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    setDragging(true);
    draggingRef.current = true;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  }, []);

  const handleMouseMove = useCallback((e: MouseEvent) => {
    if (!draggingRef.current || !containerRef.current) return;
    const containerRect = containerRef.current.getBoundingClientRect();
    const newWidth = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, containerRect.right - e.clientX));
    chatWidthRef.current = newWidth;
    if (panelRef.current) {
      panelRef.current.style.width = newWidth + "px";
    }
  }, []);

  const handleMouseUp = useCallback(() => {
    if (draggingRef.current) {
      draggingRef.current = false;
      setDragging(false);
      if (panelRef.current) {
        panelRef.current.style.width = "";
      }
      setChatWidth(chatWidthRef.current);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    }
  }, [setChatWidth]);

  const handleMapUpdate = useCallback((updatedNodeIds?: string[]) => {
    console.warn(`[map-debug] handleMapUpdate called, updatedNodeIds:`, updatedNodeIds, `old mapRefreshKey: ${mapRefreshKey}`);
    setMapRefreshKey((k) => {
      const newKey = k + 1;
      console.warn(`[map-debug] mapRefreshKey: ${k} -> ${newKey}`);
      return newKey;
    });
    if (updatedNodeIds?.length) {
      setHighlightNodeIds(updatedNodeIds);
      const scope = { userId: USER_ID, mapId, compatMapId };
      // Mark matching page tabs as "needs refresh" instead of auto-refreshing,
      // so quiz/exam pages preserve their state (answers, scroll, markings)
      setTabs((prev) => prev.map((t) => {
        if (!t.url) return t;
        const page = parsePageFileUrl(t.url, scope);
        if (page && updatedNodeIds.includes(page.nodeId)) {
          return { ...t, needsRefresh: true };
        }
        return t;
      }));
    }
  }, [mapRefreshKey, mapId, compatMapId]);

  /** Reload the map tree. When markTabs is true (sync poller + manual refresh),
   *  also flag all open page tabs as needsRefresh so stale page content shows a
   *  refresh banner instead of silently drifting — without force-reloading tabs
   *  (preserves unsaved quiz answers / scroll). */
  const refreshMap = useCallback((opts?: { markTabs?: boolean }) => {
    setMapRefreshKey((k) => k + 1);
    if (opts?.markTabs) {
      setTabs((prev) => prev.map((t) => (t.url ? { ...t, needsRefresh: true } : t)));
    }
  }, []);

  useEffect(() => {
    const handleOperationUndone = () => {
      reloadNoteTabs();
      refreshMap();
    };
    window.addEventListener("kw:map-operation-undone", handleOperationUndone);
    window.addEventListener("kw:map-refresh-request", handleOperationUndone);
    return () => {
      window.removeEventListener("kw:map-operation-undone", handleOperationUndone);
      window.removeEventListener("kw:map-refresh-request", handleOperationUndone);
    };
  }, [refreshMap, reloadNoteTabs]);

  /** Manual refresh entry point (sidebar button / background context menu / mobile sheet). */
  const handleManualRefresh = useCallback(() => {
    refreshMap({ markTabs: true });
  }, [refreshMap]);

  /**
   * P2-2a：跨图传输确认后的收尾。cut（move）成功即清会话剪贴板
   *（源节点已摘除，留着会误导二次粘贴）；copy 保留可重复粘贴。
   * 两种都刷地图（目标图数据变了；mapVersion 变化顺带同步剪贴板挂载态）。
   */
  const handleTransferRequestComplete = useCallback(() => {
    if (transferRequest?.mode === "move") {
      saveClipboard(USER_ID, null);
    }
    setTransferRequest(null);
    refreshMap();
  }, [transferRequest, refreshMap]);

  // Poll backend map content revision; refresh the TREE when it changes
  // (cross-window / cross-tab sync, Electron reliability, SSE-miss recovery).
  // Page tabs are NOT marked here — per-page freshness is owned by the central
  // page-version poller below (Scheme C), so editing page A never dirties B.
  // Paused while this window is streaming a chat turn (SSE handles same-window
  // updates).
  useMapSyncPoller({
    userId: USER_ID,
    onStale: () => refreshMap(),
    paused: isStreaming,
  });

  // Central single-poller for per-page freshness (Scheme C): one batch request
  // per tick for all open pages, only changed tabs get needsRefresh.
  usePageVersionPoller({
    userId: USER_ID,
    mapId,
    compatMapId,
    tabs,
    onStale: (tabIds) => {
      setTabs((prev) => prev.map((t) => (tabIds.includes(t.id) ? { ...t, needsRefresh: true } : t)));
    },
  });

  const handleRefreshPage = useCallback((tabId: string) => {
    // Clear the needsRefresh flag and remount ONLY this tab's iframe.
    // （页面标签是保活的；用全局 key 会把其它标签的 iframe 一并重建，连带丢掉它们的滚动位置。）
    setTabs((prev) => prev.map((t) =>
      t.id === tabId
        ? { ...t, needsRefresh: false, pageReloadKey: (t.pageReloadKey ?? 0) + 1 }
        : t
    ));
  }, []);

  useEffect(() => {
    window.addEventListener("mousemove", handleMouseMove);
    window.addEventListener("mouseup", handleMouseUp);
    return () => {
      window.removeEventListener("mousemove", handleMouseMove);
      window.removeEventListener("mouseup", handleMouseUp);
    };
  }, [handleMouseMove, handleMouseUp]);

  const openPageTab = useCallback((url: string, title?: string, silent = false, linkInfo?: LinkInfo, mapNodeId?: string, nodeType?: string): string => {
    // 去重读 tabsRef（不在 updater 里生成 id / 不在 updater 里读状态）：
    // updater 在 React 严格模式下可能被执行两次，id 必须在外面生成才稳定。
    const scope = { userId: USER_ID, mapId, compatMapId };
    const pageUrl = resolveTabPageUrl(url, scope);
    const existing = tabsRef.current.find(tab => tab.url === pageUrl)
      ?? tabsRef.current.find(tab => tab.url && resolveTabPageUrl(tab.url, scope) === pageUrl);
    if (existing) {
      if (existing.url !== pageUrl || (nodeType && existing.nodeType !== nodeType)) {
        setTabs(prev => prev.map(tab => tab.id === existing.id
          ? { ...tab, url: pageUrl, ...(nodeType ? { nodeType } : {}) }
          : tab));
      }
      setActiveTabId(existing.id);
      if (!silent) viewSyncPokeRef.current();
      return existing.id;
    }
    const newId = `page-${Date.now()}`;
    setTabs((prev) => {
      if (prev.some((t) => t.url === pageUrl)) return prev; // 并发/批处理下的双保险
      return [...prev, { id: newId, title: title || t("layout.learningPage"), url: pageUrl, ...(mapNodeId ? { mapNodeId } : {}), ...(nodeType ? { nodeType } : {}), ...(linkInfo ? { linkInfo } : {}) }];
    });
    setActiveTabId(newId);
    if (!silent) viewSyncPokeRef.current();
    return newId;
  }, [t, mapId, compatMapId]);

  /**
   * P2-2c 旧地址找回：切到目标图并打开目标页。
   * 经 sessionStorage 传递待开标签（selectMap 式整页重载后由挂载 effect 消费）；
   * 遵守切图守卫（编辑未保存/对话进行中可取消）。
   */
  const handleOpenMovedTarget = useCallback(
    (target: { targetMapId: string; targetNodeId: string; targetFile: string | null }) => {
      void (async () => {
        if (!(await confirmMapSwitch())) return;
        const file = target.targetFile ?? "intro.html";
        const url = `/api/users/${encodeURIComponent(USER_ID)}/maps/${encodeURIComponent(target.targetMapId)}/pages/${encodeURIComponent(target.targetNodeId)}/${encodeURIComponent(file)}`;
        try {
          sessionStorage.setItem(
            pendingTabKey(USER_ID),
            JSON.stringify({ mapId: target.targetMapId, url, title: target.targetNodeId }),
          );
        } catch {
          return;
        }
        window.location.href = `/?user=${encodeURIComponent(USER_ID)}&map=${encodeURIComponent(target.targetMapId)}`;
      })();
    },
    [],
  );

  // 消费跨图找回的待开标签（与当前图匹配才开；StrictMode 双跑下第二次读不到，已清）。
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(pendingTabKey(USER_ID));
      if (!raw) return;
      sessionStorage.removeItem(pendingTabKey(USER_ID));
      const pending = JSON.parse(raw) as { mapId?: unknown; url?: unknown; title?: unknown };
      if (
        typeof pending.mapId === "string" &&
        pending.mapId === getCurrentMapId() &&
        typeof pending.url === "string"
      ) {
        openPageTab(pending.url, typeof pending.title === "string" ? pending.title : undefined);
      }
    } catch {
      // ignore corrupt payloads
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * 内置依赖树入口（仿照 openPageTab，用 tabsRef 去重避免 StrictMode 双跑）。
   * 桌面端：激活 tab + 视图同步 poke；移动端：切 pages 视图并选中该页。
   */
  const openDependencyGraph = useCallback(() => {
    const existing = tabsRef.current.find((t) => t.id === "dependency-graph");
    if (existing) {
      setActiveTabId(existing.id);
      if (isMobile) {
        setMobileView("pages");
        setMobileSelectedPageId(existing.id);
      } else {
        viewSyncPokeRef.current();
      }
      return;
    }
    setTabs((prev) => {
      if (prev.some((t) => t.id === "dependency-graph")) return prev;
      return [...prev, { id: "dependency-graph", title: t("sidebar.dependencyGraph"), type: "dependency-graph" as const }];
    });
    setActiveTabId("dependency-graph");
    if (isMobile) {
      setMobileView("pages");
      setMobileSelectedPageId("dependency-graph");
    } else {
      viewSyncPokeRef.current();
    }
  }, [isMobile, t]);

  // --- Help / Manual tab ---
  const getManualPageTitle = (page?: string): string => {
    if (!page) return t("manual.userGuide");
    const titles: Record<string, string> = {
      "quick-start": t("manual.quickStart"),
      "chat-guide": t("manual.chatGuide"),
      "map-guide": t("manual.mapGuide"),
      "page-guide": t("manual.pageGuide"),
      "settings-guide": t("manual.settingsGuide"),
      "import-export": t("manual.importExport"),
      "history-guide": t("manual.historyGuide"),
      "mobile-guide": t("manual.mobileGuide"),
      "faq": t("manual.faq"),
    };
    return titles[page] ?? t("manual.userGuide");
  };

  // Manual HTML pages live under /manual/<lang>/. Normalize i18n.language
  // (which may be a short code like "en" or "zh") to one of the three
  // directories that actually ship, defaulting to zh-CN.
  const handleOpenHelp = useCallback((page?: string) => {
    const rawLang = i18n.language ?? "zh-CN";
    const lang = normalizeManualLang(rawLang);
    const url = page ? `/manual/${lang}/${page}.html` : `/manual/${lang}/index.html`;
    const title = getManualPageTitle(page);
    setTabs((prev) => {
      const existing = prev.find((t) => t.type === "help" && t.url === url);
      if (existing) {
        setActiveTabId(existing.id);
        // Mobile: switch to pages view and select the help tab
        if (isMobile) {
          setMobileView("pages");
          setMobileSelectedPageId(existing.id);
        }
        return prev;
      }
      const newId = `help-${Date.now()}`;
      setActiveTabId(newId);
      // Mobile: switch to pages view and select the help tab
      if (isMobile) {
        setMobileView("pages");
        setMobileSelectedPageId(newId);
      }
      return [...prev, { id: newId, title, url, type: "help" as const }];
    });
    viewSyncPokeRef.current();
  }, [isMobile, i18n.language, t]);
  // Keep ref in sync so postMessage/IPC listeners can call the latest version
  handleOpenHelpRef.current = handleOpenHelp;

  // Debug dashboard entry (sidebar / More menu): same token flow as the
  // Settings "关于" triple-click — never bypasses the DEBUG_TOKEN gate.
  const handleOpenDebug = useCallback(async () => {
    const result = await openDebugDashboard();
    if (result === "disabled") {
      void alertDialog({ title: t("appDialog.noticeTitle"), message: t("layout.openDebugDisabled") });
    } else if (result === "failed") {
      void alertDialog({ title: t("appDialog.noticeTitle"), message: t("layout.openDebugFailed"), tone: "danger" });
    }
  }, [t]);

  // 用系统浏览器打开网页版：探测后端端口（含端口漂移）+ window.open。
  // 桌面端 window.open 被主进程 setWindowOpenHandler 接管成 shell.openExternal，
  // 所以这里一行就能落到系统默认浏览器，不需要额外的 IPC。
  const handleOpenInBrowser = useCallback(async () => {
    const result = await openAppInBrowser();
    if (result === "failed") {
      void alertDialog({ title: t("appDialog.noticeTitle"), message: t("sidebar.openInBrowserFailed"), tone: "danger" });
    }
  }, [t]);

  const closeAllTabs = useCallback(() => {
    void closeTabs(tabsRef.current);
  }, [closeTabs]);

  const closeRightTabs = useCallback((tabId: string) => {
    const idx = tabsRef.current.findIndex(tab => tab.id === tabId);
    if (idx >= 0) void closeTabs(tabsRef.current.slice(idx + 1));
  }, [closeTabs]);

  const closeLeftTabs = useCallback((tabId: string) => {
    const idx = tabsRef.current.findIndex(tab => tab.id === tabId);
    if (idx >= 0) void closeTabs(tabsRef.current.slice(0, idx));
  }, [closeTabs]);

  const closeOtherTabs = useCallback((tabId: string) => {
    void closeTabs(tabsRef.current.filter(tab => tab.id !== tabId), tabId);
  }, [closeTabs]);

  const openNoteTab = useCallback((nodeId: string, label: string, noteUid: string, readOnly: boolean, scope: NoteScope): string => {
    const existing = tabsRef.current.find((t) => (
      t.type === "note"
      && t.noteNodeId === nodeId
      && t.noteUid === noteUid
      && t.noteScope?.userId === scope.userId
      && t.noteScope?.mapId === scope.mapId
    ));
    if (existing) {
      setActiveTabId(existing.id);
      if (isMobile) {
        setMobileView("pages");
        setMobileSelectedPageId(existing.id);
      }
      viewSyncPokeRef.current();
      return existing.id;
    }
    const newId = `note:${scope.userId}:${scope.mapId ?? "v0"}:${nodeId}:${noteUid}`;
    setTabs((prev) => {
      if (prev.some((t) => t.id === newId)) return prev;
      return [...prev, {
        id: newId,
        title: label,
        type: "note" as const,
        noteScope: scope,
        noteNodeId: nodeId,
        noteUid,
        noteReadOnly: readOnly,
        mapNodeId: nodeId,
      }];
    });
    setActiveTabId(newId);
    if (isMobile) {
      setMobileView("pages");
      setMobileSelectedPageId(newId);
    }
    viewSyncPokeRef.current();
    return newId;
  }, [isMobile]);

  const handleNodePageOpen = useCallback((nodeId: string, htmlFile: string, label: string, nodeType?: string, silentOrLinkInfo?: boolean | LinkInfo, maybeLinkInfo?: LinkInfo, readOnlyNote?: boolean): string | null => {
    const noteNode = knowledgeMapRef.current?.getNodesForSearch()?.[nodeId];
    if (noteNode?.has_note || noteNode?.node_type === "page:note") {
      if (typeof noteNode.note_uid !== "string") return null;
      return openNoteTab(
        nodeId,
        label || noteNode.label,
        noteNode.note_uid,
        readOnlyNote === true || noteNode.is_link === true,
        { userId: USER_ID, mapId: getCurrentMapId() ?? null },
      );
    }
    // 兼容旧 5 参调用（silent 布尔）与新 6 参（linkInfo）：第 5 参是对象即 linkInfo。
    const silent = typeof silentOrLinkInfo === "boolean" ? silentOrLinkInfo : false;
    const linkInfo = typeof silentOrLinkInfo === "object" ? silentOrLinkInfo : maybeLinkInfo;
    if (nodeType === "page:wrongbook") {
      // Open a wrongbook tab instead of a page tab
      const existing = tabsRef.current.find((t) => t.wrongbookNodeId === nodeId);
      if (existing) {
        setActiveTabId(existing.id);
        if (!silent) viewSyncPokeRef.current();
        return existing.id;
      }
      const newId = `wrongbook-${Date.now()}`;
      setTabs((prev) => {
        if (prev.some((t) => t.wrongbookNodeId === nodeId)) return prev;
        return [...prev, { id: newId, title: `${label}`, type: "wrongbook" as const, wrongbookNodeId: nodeId, mapNodeId: nodeId }];
      });
      setActiveTabId(newId);
      if (!silent) viewSyncPokeRef.current();
      return newId;
    }
    if (htmlFile) {
      const resolvedNodeType = nodeType ?? noteNode?.node_type;
      return openPageTab(searchHitPageUrl(USER_ID, nodeId, htmlFile), label, silent, linkInfo, nodeId, resolvedNodeType);
    }
    return null;
  }, [openPageTab, openNoteTab]);

  /** 搜索结果中的笔记标题：直接打开/只读打开；非笔记仍按选点定位。 */
  const handleSearchNoteOpen = useCallback((nodeId: string, readOnly: boolean) => {
    setSearchOpen(false);
    const node = knowledgeMapRef.current?.getNodesForSearch()?.[nodeId];
    if (node?.has_note || node?.node_type === "page:note") {
      handleNodePageOpen(nodeId, "", node.label, node.node_type, undefined, undefined, readOnly);
      return;
    }
    handleSearchSelect(nodeId);
  }, [handleNodePageOpen, handleSearchSelect]);

  /** KnowledgeMap 折叠变更（手势/自愈）：镜像 + 标记视图同步。 */
  const handleCollapsedChange = useCallback((ids: string[]) => {
    setCollapsedMirror(ids);
    viewSyncPokeRef.current();
  }, []);

  /** ChatPanel 会话变更：镜像指针 + 旧会话视图落盘（归因精确，见 hook pokeSessionSwitch）。 */
  const handleActiveSessionChange = useCallback((next: string | null, baseline = false) => {
    const prev = activeSessionIdRef.current;
    if (prev === next) return;
    activeSessionIdRef.current = next;
    setActiveSessionId(next);
    if (!baseline) viewSyncSwitchRef.current(prev, next);
  }, []);

  // --- 跨端视图状态同步：挂载（远端应用 + 本地推送）---
  const viewSync = useViewStateSync({
    userId: USER_ID,
    activeSessionId,
    selectedNodeId,
    collapsedNodeIds: collapsedMirror,
    tabs,
    activeTabId,
    paused: isStreaming,
    fetchState: apiGetViewState,
    pushState: apiPutViewState,
    // 本机 LS 会话指针：与 ChatPanel 同源的按图分桶（含升级认领），跨端对齐才不会拿错图的指针。
    getLocalSessionHint: () => resolveLastSessionId(getCurrentMapId()),
    beaconPush: (uid, body) => putViewStateBeacon(getDefaultBaseUrl(), uid, body),
    onApplyGlobal: (collapsed) => {
      // KnowledgeMap 的折叠 state 在组件内：经 localStorage 种子 + 刷新重读应用。
      // （无论 KnowledgeMap 先挂载还是后挂载，loadData 每次都从该 key 读取。）
      try {
        localStorage.setItem(`knowledge-world:map:${currentScopeKey()}:collapsedNodeIds`, JSON.stringify(collapsed));
      } catch { /* ignore quota errors */ }
      setCollapsedMirror(collapsed);
      setMapRefreshKey((k) => k + 1);
    },
    onApplySession: async (sessionId, view) => {
      // 显式交接优先（?session=，Debug 自检报告入口）：本标签页是奔着某个会话
      // 打开的，过期的远端指针（别的标签页 LWW 推回旧值）不得把它抢走。
      if (!shouldApplyRemoteSession(sessionId)) {
        console.info("[view-state] remote session apply skipped (explicit ?session= handoff wins)", { sessionId });
        return;
      }
      // 1. 切会话（同一入口，含 LS_KEY/后端 activate；其通知会触发旧视图落盘）。
      await chatPanelRef.current?.loadSessionById(sessionId);
      // 2. 恢复选点（直写，不推）。
      if (view?.selectedNodeId !== undefined) setSelectedNodeId(view.selectedNodeId);
      // 3. 恢复最后一页：先预检存在性（用户决策：apiGetPageVersions），再建页。
      let openedId: string | null = null;
      const lp = view?.lastPage ?? null;
      if (lp?.type === "page" && lp.nodeId && lp.htmlFile && lp.url) {
        try {
          const versions = await apiGetPageVersions(USER_ID, [{ nodeId: lp.nodeId, file: lp.htmlFile }]);
          if (versions[`${lp.nodeId}/${lp.htmlFile}`] != null) {
            openedId = openPageTab(lp.url, lp.title, true);
          }
        } catch { /* 预检失败 → 跳过建页，只恢复地图 */ }
      } else if (lp?.type === "wrongbook" && lp.wrongbookNodeId) {
        const nodes = knowledgeMapRef.current?.getNodesForSearch() ?? {};
        if (nodes[lp.wrongbookNodeId]) {
          openedId = handleNodePageOpen(lp.wrongbookNodeId, "", lp.title || "错题", "page:wrongbook", true);
        }
      } else if (
        lp?.type === "note"
        && lp.noteScope
        && lp.noteNodeId
        && lp.noteUid
        && lp.noteScope.userId === USER_ID
      ) {
        try {
          const snapshot = await apiReadNote(lp.noteScope, lp.noteNodeId, lp.noteUid);
          openedId = openNoteTab(
            snapshot.nodeId,
            lp.title || snapshot.label,
            snapshot.noteUid,
            snapshot.linkSourceId !== null || !snapshot.canWrite,
            lp.noteScope,
          );
        } catch { /* UID 已变或笔记已删 → 跳过建页，只恢复地图 */ }
      }
      // 4. 恢复 active 指向（旧 tab id 已失效 → 用本次实际 id；无页 → 地图）。
      if (openedId && view?.activeTabId !== "map") {
        setActiveTabId(openedId);
        if (isMobile) {
          setMobileView("pages");
          setMobileSelectedPageId(openedId);
        }
      } else {
        setActiveTabId("map");
      }
    },
  });
  // hook 句柄接到中转 ref（手势包装器经此调用，无定义顺序问题）。
  viewSyncPokeRef.current = () => viewSync.poke();
  viewSyncSwitchRef.current = (prev, next) => viewSync.pokeSessionSwitch(prev, next);

  // V15：从地图快照解析 link 横幅信息（搜到/计划跳到 link 时同样挂横幅；取不到快照则无横幅，页照常开）。
  const linkInfoFor = useCallback((nodeId: string): LinkInfo | undefined => {
    const n = knowledgeMapRef.current?.getNodesForSearch()?.[nodeId];
    if (n && n.is_link && n.link_target) {
      return { linkId: nodeId, linkLabel: n.label, targetId: n.link_target, targetLabel: n.target_label ?? n.link_target };
    }
    return undefined;
  }, []);

  // 学习计划 → 地图链接：定位节点并打开它的页面。
  // 概念节点本身常常没有页面（页面在 `-intro` 子节点上）—— 先向下解析到一个"可打开"的后代，
  // 否则点击看起来毫无反应。定义在 handleNodePageOpen 之后（依赖它，不能提前）。
  const handlePlanGotoNode = useCallback((nodeId: string) => {
    const nodes = knowledgeMapRef.current?.getNodesForSearch() ?? {};
    const target = resolveOpenableNode(nodes, nodeId);
    const focusId = target?.id ?? (nodes[nodeId] ? nodeId : undefined);
    if (focusId) setHighlightNodeIds([focusId]);
    if (!target) {
      if (isMobile) setMobileView("map");
      return;
    }
    // 用返回值取 tabId（而不是 tabs.find(...)：闭包里的 tabs 可能陈旧）
    const tabId = handleNodePageOpen(target.id, target.htmlFile, target.label, undefined, linkInfoFor(target.id));
    if (isMobile && tabId) {
      setMobileView("pages");
      setMobileSelectedPageId(tabId);
    }
  }, [isMobile, handleNodePageOpen, linkInfoFor]);

  /**
   * 内容搜索（正文命中）→ 打开**那条命中所在的文件**，而不是节点的显示页。
   *
   * 修的是 bug md §2.8-A：结果里本来就有 `htmlFile`（后端按文件建索引），
   * 但点击链路把它丢了 ⇒ 用户"搜到 A 页、打开的是 B 页"。
   * 判定（能不能开、不能开退到哪）在 `search-open-target.ts`（纯函数，有表驱动单测）。
   */
  const handleSearchContentSelect = useCallback((result: ContentSearchResult) => {
    setHighlightNodeIds([result.nodeId]);
    setSearchOpen(false);

    const nodes = knowledgeMapRef.current?.getNodesForSearch() ?? {};
    const node = nodes[result.nodeId] as SearchTargetNodeView | undefined;

    const openHit = (file: string) => {
      const tabId = handleNodePageOpen(
        result.nodeId,
        file,
        result.title || node?.label || result.nodeId,
        undefined,
        linkInfoFor(result.nodeId),
      );
      if (isMobile && tabId) {
        setMobileView("pages");
        setMobileSelectedPageId(tabId);
      }
    };

    if (node?.has_note) {
      openHit("note.md");
      return;
    }

    const absorb = (decision: SearchOpenDecision): void => {
      switch (decision.kind) {
        case "open-hit":
          openHit(decision.htmlFile);
          return;
        case "fallback-display":
          openHit(decision.displayFile);
          setSearchNotice(t("search.openFallbackNotice", { file: decision.requested }));
          return;
        case "no-page":
          if (decision.nodeGone) refreshMap();
          setSearchNotice(t("search.noPageNotice"));
          return;
        case "confirm-hit":
          // 只在"疑似漂移"（不在快照 / 名字不合法 / 快照缺字段）时确认一次。
          // oracle = /api/pages/:user/versions：与页面路由同源；归档方案落地后归档页在该端点
          // 返回 null，同样落到"退显示页"，语义仍然正确（见设计 §9.5.2）。
          void apiGetPageVersions(USER_ID, [{ nodeId: result.nodeId, file: decision.htmlFile }])
            .then((versions) => {
              const version = versions[`${result.nodeId}/${decision.htmlFile}`] ?? null;
              absorb(applyConfirmResult(decision, { ok: true, version }, node));
            })
            .catch(() => absorb(applyConfirmResult(decision, { ok: false, version: null }, node)));
          return;
      }
    };

    absorb(resolveSearchOpenTarget({ node, htmlFile: result.htmlFile }));
  }, [isMobile, handleNodePageOpen, refreshMap, t, linkInfoFor]);

  const handleSubmitAnswers = useCallback((payload: { answers: Record<string, string | string[]>; nodeId: string; htmlFile: string }) => {
    // If the HTML file has unreplaced {NODE_ID}/{HTML_FILE} placeholders,
    // derive the actual values from the currently open tabs' URLs.
    let nodeId = payload.nodeId;
    let htmlFile = payload.htmlFile;
    if (nodeId === "{NODE_ID}" || htmlFile === "{HTML_FILE}") {
      // URL pattern: /api/pages/{userId}/{nodeId}/{fileName}
      // 或显式地图地址：/api/users/{userId}/maps/{mapId}/pages/{nodeId}/{fileName}
      const parsePageUrl = (url: string): RegExpMatchArray | null =>
        url.match(/\/api\/pages\/[^/]+\/([^/]+)\/(?:viz\/)?([^/]+)$/) ??
        url.match(/\/api\/users\/[^/]+\/maps\/[^/]+\/pages\/([^/]+)\/(?:viz\/)?([^/]+)$/);
      const matchingTab = tabs.find((t) => {
        if (!t.url) return false;
        const m = parsePageUrl(t.url);
        return m && (m[1] === nodeId || nodeId === "{NODE_ID}");
      });
      const urlMatch = matchingTab?.url ? parsePageUrl(matchingTab.url) : null;
      if (urlMatch) {
        if (nodeId === "{NODE_ID}") nodeId = urlMatch[1];
        if (htmlFile === "{HTML_FILE}") htmlFile = urlMatch[2];
      }
    }
    const messageText = t("layout.evalAnswersMsg", { nodeId, htmlFile, answers: JSON.stringify(payload.answers, null, 2) });
    chatPanelRef.current?.sendMessage(messageText);
  }, [tabs, t]);

  // --- Node guidance callbacks ---

  const handleGuidanceIconClick = useCallback(async (nodeId: string, anchorRect: DOMRect) => {
    // Try local guidance first (zero-delay, no API call)
    const localWords = knowledgeMapRef.current?.getLocalGuidance(nodeId);
    if (localWords && localWords.length > 0) {
      const nodeLabel = knowledgeMapRef.current?.getNodesForSearch()[nodeId]?.label ?? nodeId;
      setGuidancePopover({ nodeId, nodeLabel, words: localWords, anchorRect });
      return;
    }

    // Fallback: fetch from API (shouldn't happen — icon only shows when guidance is ready)
    if (guidanceAbortRef.current) guidanceAbortRef.current.abort();

    const controller = new AbortController();
    guidanceAbortRef.current = controller;

    try {
      const { words, node_label } = await apiGetNodeGuidance(USER_ID, nodeId, controller.signal);
      if (!controller.signal.aborted) {
        setGuidancePopover({ nodeId, nodeLabel: node_label, words, anchorRect });
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        console.warn("[Layout] fetchGuidance failed, using fallback:", err instanceof Error ? err.message : String(err));
        setGuidancePopover({
          nodeId,
          nodeLabel: nodeId,
          words: NODE_FALLBACK_GUIDANCE,
          anchorRect,
        });
      }
    }
  }, []);

  // Background guidance generation: when a node is selected but has no guidance yet,
  // trigger generation so the 💡 icon appears once ready. Also silently refresh
  // stale guidance for nodes that already have it (needs_regeneration).
  useEffect(() => {
    if (!selectedNodeId) return;

    const debounceTimer = setTimeout(async () => {
      // Check if guidance already exists locally
      const localGuidance = knowledgeMapRef.current?.getLocalGuidance(selectedNodeId);

      // Always call the API — it handles both "generate if missing" and
      // "regenerate if stale" via getOrGenerateGuidance on the backend.
      // Abort previous in-flight request
      if (guidanceAbortRef.current) guidanceAbortRef.current.abort();

      const controller = new AbortController();
      guidanceAbortRef.current = controller;

      try {
        const result = await apiGetNodeGuidance(USER_ID, selectedNodeId, controller.signal);
        if (!controller.signal.aborted) {
          // Lightweight update: patch fullMapDataRef with the new guidance
          // and trigger a D3 redraw (💡 icon), without a full tree reload
          // that would cause the map to jump/re-center.
          if (!localGuidance || result.needs_regeneration) {
            knowledgeMapRef.current?.updateNodeGuidance(selectedNodeId, {
              words: result.words,
              generated_at: result.generated_at,
              generated_for: result.generated_for,
            });
          }
        }
      } catch (err) {
        // Silently ignore — guidance generation is best-effort
        console.warn("[Layout] guidance generation best-effort call failed:", err instanceof Error ? err.message : String(err));
      }
    }, 300); // 300ms debounce to avoid rapid LLM calls on fast selection changes

    return () => {
      clearTimeout(debounceTimer);
      if (guidanceAbortRef.current) {
        guidanceAbortRef.current.abort();
      }
    };
  }, [selectedNodeId, refreshMap]);

  const handleGuidanceWordClick = useCallback((word: GuidanceWord) => {
    setGuidancePopover(null);
    // Send message to ChatPanel
    chatPanelRef.current?.sendMessage(word.message);
    // Mobile: auto-switch to chat view
    if (isMobile) {
      setMobileView("chat");
    }
  }, [isMobile]);

  // Close guidance popover when selected node changes or is deselected
  useEffect(() => {
    if (!selectedNodeId || guidancePopover?.nodeId !== selectedNodeId) {
      setGuidancePopover(null);
    }
  }, [selectedNodeId, guidancePopover?.nodeId]);

  // --- Mobile-only callbacks (declared before the desktop early return to satisfy Rules of Hooks) ---
  // These are only used in the mobile layout branch, but must be called
  // unconditionally so React sees the same hook count on every render.
  const handleMobileViewChange = useCallback((view: MobileView) => {
    if (view === "more") {
      setMoreSheetOpen(true);
      return;
    }
    setMobileView(view);
    setMobileSelectedPageId((currentId) => nextMobileSelectedPageId(view, currentId, tabsRef.current));
    // When switching to settings/history/import from bottom nav "more" sheet
    if (view === "settings") { setSettingsOpen(true); setMobileView("map"); }
    if (view === "history") { setHistoryOpen(true); setMobileView("map"); }
    if (view === "import") { setImportModalOpen(true); setMobileView("map"); }
  }, []);

  // Handle mobile page tab click — show the page full screen
  // （只切本机 mobile 视图，不改 tabs/activeTabId/选中，无需同步推送）
  const handleMobilePageClick = useCallback((tabId: string) => {
    setMobileSelectedPageId(tabId);
  }, []);

  // Handle back from mobile page view
  const handleMobilePageBack = useCallback(() => {
    setMobileSelectedPageId(null);
  }, []);

  // Handle mobile back from settings/history/import header
  const handleMobileBack = useCallback(() => {
    setMobileView("map");
  }, []);

  const displayWidth = collapsed ? COLLAPSED_WIDTH : chatWidth;

  const activeTab = tabs.find((t) => t.id === activeTabId);

  // Mobile: the active page when viewing in "pages" mode
  const mobileActivePage = mobileSelectedPageId
    ? tabs.find((t) => t.id === mobileSelectedPageId)
    : null;

  // onSearchContent delegates to apiSearchContent — extracted so SharedOverlays
  // doesn't need to import api itself.
  const onSearchContent = useCallback((q: string, mode: ContentSearchMode) => apiSearchContent(USER_ID, q, mode), []);

  return {
    isMobile,
    onLogout: _onLogout,
    chatWidth,
    setChatWidth,
    collapsed,
    setCollapsed,
    dragging,
    mapRefreshKey,
    isStreaming,
    setIsStreaming,
    highlightNodeIds,
    setHighlightNodeIds,
    settingsOpen,
    setSettingsOpen,
    settingsLlmTarget,
    openModelSettings,
    historyOpen,
    setHistoryOpen,
    profileOpen,
    setProfileOpen,
    profileDirty,
    setProfileDirty,
    learningPlansOpen,
    setLearningPlansOpen,
    skillsOpen,
    setSkillsOpen,
    gitAvailable,
    selectedNodeId,
    setSelectedNodeId,
    handleNodeSelect,
    selectedNodeLabel: selectedNode?.id === selectedNodeId ? selectedNode.label : undefined,
    handleSelectedNodeChange: setSelectedNode,
    activeSessionId,
    handleCollapsedChange,
    handleActiveSessionChange,
    editMode,
    setEditMode,
    selectedNodeIds,
    setSelectedNodeIds,
    confirmDeleteOpen,
    setConfirmDeleteOpen,
    deleting,
    importModalOpen,
    setImportModalOpen,
    exportPreview,
    setExportPreview,
    exportingPreview,
    closeExportPreview,
    confirmExportPreview,
    transferNodeId,
    openTransferModal,
    closeTransferModal,
    transferRequest,
    openCrossMapPaste,
    closeTransferRequest,
    handleTransferRequestComplete,
    previewRevertTarget,
    setPreviewRevertTarget,
    previewReverting,
    previewRevertWarnings,
    setPreviewRevertWarnings,
    mobileView,
    setMobileView,
    mobileSelectedPageId,
    setMobileSelectedPageId,
    moreSheetOpen,
    setMoreSheetOpen,
    searchOpen,
    setSearchOpen,
    searchNotice,
    setSearchNotice,
    handleSearchContentSelect,
    sidebarPinned,
    setSidebarPinned,
    policyModalOpen,
    setPolicyModalOpen,
    policyModalType,
    setPolicyModalType,
    guidancePopover,
    setGuidancePopover,
    tabs,
    setTabs,
    activeTabId,
    setActiveTabId,
    handleTabClick,
    handleReturnToMap,
    containerRef,
    panelRef,
    chatPanelRef,
    dependencyGraphRef,
    draggingRef,
    chatWidthRef,
    knowledgeMapRef,
    guidanceAbortRef,
    handleOpenHelpRef,
    displayWidth,
    activeTab,
    mobileActivePage,
    handleSearchSelect,
    handleSearchNoteOpen,
    handleEditModeToggle,
    handleExitEditMode,
    handleUndo,
    handleBatchDelete,
    handleExportNode,
    handleExportFullMap,
    handleImportNode,
    handleImportComplete,
    closeTab,
    handlePreviewRevert,
    handleOpenPreviewTab,
    handleMouseDown,
    handleMouseMove,
    handleMouseUp,
    handleMapUpdate,
    refreshMap,
    handleManualRefresh,
    handleRefreshPage,
    openPageTab,
    openNoteTab,
    openDependencyGraph,
    handleOpenMovedTarget,
    handleOpenHelp,
    handleOpenDebug,
    handleOpenInBrowser,
    closeAllTabs,
    closeRightTabs,
    closeLeftTabs,
    closeOtherTabs,
    handleNodePageOpen,
    handlePlanGotoNode,
    handleSubmitAnswers,
    handleGuidanceIconClick,
    handleGuidanceWordClick,
    handleMobileViewChange,
    handleMobilePageClick,
    handleMobilePageBack,
    handleMobileBack,
    handleLocateNode,
    onSearchContent,
  };
}

export { USER_ID };
