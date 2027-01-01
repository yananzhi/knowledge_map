import { useEffect, useRef, useState, useCallback, forwardRef, useImperativeHandle } from "react";
import { useTranslation } from "react-i18next";
import * as d3 from "d3";
import { apiGetMap, apiMoveNode, apiCloneNode, apiUpdateNodeStatus, apiAddNode, apiRenameNode, apiBatchDeleteNodes, apiCreateLink, generateTempNodeId, getDefaultBaseUrl, apiImportNodeHtml, type FullMapData, type LinkInfo } from "../../services/api/index.js";
import { HtmlImportDialog } from "./HtmlImportDialog.js";
import { LinkCreateDialog } from "./LinkCreateDialog.js";
import { MarkStatusMenu, type NodeStatusAction } from "./MarkStatusMenu.js";
import { NoteCreateDialog } from "../NoteViewer/NoteCreateDialog.js";
import { confirmDialog } from "../AppDialog/index.js";
import { beginInlineEdit, type InlineEditHandle } from "./inline-edit.js";
import { getUserId } from "../../services/config.js";
import { getCurrentMapId } from "../../services/map-scope.js";
import { usePersistedState } from "../../hooks/usePersistedState.js";
import { useIsMobile } from "../../contexts/DeviceContext.js";
import { useColorScheme } from "../../contexts/ColorSchemeContext.js";
import type { KnowledgeNode, GuidanceWord, NodeGuidance, NoteCreateResult } from "@knowledge-world/shared";
import {
  buildTree,
  extractCollapsedNodeIds,
  applyCollapsedNodeIds,
  computeEffectiveSelection,
  canPaste,
  canCrossMapPaste,
  isCrossMapPaste,
  loadClipboard,
  saveClipboard,
  shouldPromptParentStatusUpdate,
  getStatusLabel,
  linkInfoOf,
  type ClipboardState,
  type ContextMenuState,
  type TreeNode,
  type MapNodeEntry,
} from "./tree-utils.js";
import {
  measureNode,
  computeNodeSize,
  LINE_HEIGHT,
  PAD_Y,
  RECT_RY,
  BTN_OFFSET,
  BTN_RADIUS_DESKTOP,
  BTN_RADIUS_MOBILE,
} from "./measure.js";
import { HIGHLIGHT_STYLE } from "./highlight-style.js";
import { isWithinCenterTolerance } from "./center-tolerance.js";

/**
 * 刷新恢复居中的容差：节点投影后偏离视口中心超过宽/高的 15% 才认为“不在中心”。
 * 见下方 restore-center 逻辑（用户决策 2026-09-23）。
 */
const RESTORE_CENTER_TOLERANCE_RATIO = 0.15;

/**
 * 读取持久化的 zoom（容忍损坏 JSON 与旧版 usePersistedState 写下的 "null" 字符串，
 * 一律视为“无持久化视图”返回 null）。
 * initialZoom 与刷新恢复居中共用，保证两者对“有没有持久化视图”的判定一致——
 * 否则一边按默认视图算、一边按持久化算，居中决策会和实际应用的视图错位。
 */
function readPersistedZoomTransform(userId: string): { x: number; y: number; k: number } | null {
  try {
    const raw = localStorage.getItem(`knowledge-world:map:${userId}:zoomTransform`);
    if (!raw) return null;
    const t = JSON.parse(raw) as { x?: unknown; y?: unknown; k?: unknown } | null;
    if (!t || typeof t.x !== "number" || typeof t.y !== "number" || typeof t.k !== "number") return null;
    return { x: t.x, y: t.y, k: t.k };
  } catch {
    return null;
  }
}

interface KnowledgeMapProps {
  selectedNodeId?: string | null;
  onSelectedNodeChange?: (node: Pick<KnowledgeNode, "id" | "label"> | null) => void;
  onNodeSelect?: (nodeId: string | null) => void;
  onNodePageOpen?: (
    nodeId: string,
    htmlFile: string,
    label: string,
    nodeType?: string,
    silentOrLinkInfo?: boolean | LinkInfo,
    maybeLinkInfo?: LinkInfo,
    readOnlyNote?: boolean,
  ) => void;
  userId?: string;
  apiGetMapFn?: (userId: string) => Promise<FullMapData>;
  mapVersion?: number;
  highlightNodeIds?: string[];
  onHighlightConsumed?: () => void;
  editMode?: boolean;
  selectedNodeIds?: Set<string>;
  onSelectedNodesChange?: (ids: Set<string>) => void;
  onConfirmDelete?: () => void;
  onExitEditMode?: () => void;
  onExportNode?: (nodeId: string) => void;
  onExportFullMap?: () => void;
  /** Callback when "Import subtree" is selected from context menu. Receives the target parent node ID. */
  onImportNode?: (nodeId: string) => void;
  /** F07/F08：打开跨图复制/移入弹窗。 */
  onTransferToMap?: (nodeId: string) => void;
  /**
   * P2-2a 跨图粘贴：剪贴板来源图与当前图不同时，粘贴改为打开跨图传输预览。
   * 由 Layout 接到 TransferModal（sourceMapId + 初值模式 + 默认目标当前图）。
   */
  onCrossMapPaste?: (clipboard: ClipboardState, targetParentId: string) => void;
  readOnly?: boolean;
  onExitPreview?: () => void;
  onRevertToVersion?: () => void;
  previewLabel?: string;
  /** When set, readOnly mode still allows clicking HTML nodes to open pages */
  previewCommitHash?: string;
  /** Callback when 💡 guidance icon is clicked on the selected node.
   *  anchorRect is the bounding rect of the 💡 icon in viewport coordinates. */
  onGuidanceIconClick?: (nodeId: string, anchorRect: DOMRect) => void;
  /** Callback for Ctrl+Z undo in edit mode */
  onUndo?: () => void;
  /** Callback when "刷新知识地图" is selected from the map background context menu. */
  onBackgroundRefresh?: () => void;
  /** Callback when the persisted collapse set changes (user fold/unfold, self-heal cleanup).
   *  Used by cross-device view-state sync to mirror the state up to Layout. */
  onCollapsedChange?: (ids: string[]) => void;
}

export interface KnowledgeMapHandle {
  zoomToNode: (nodeId: string) => void;
  getNodesForSearch: () => Record<string, MapNodeEntry>;
  /** Get locally-available guidance words for a node. Returns null if not yet generated. */
  getLocalGuidance: (nodeId: string) => GuidanceWord[] | null;
  /** Lightweight update: patch a single node's guidance in fullMapDataRef and
   *  trigger a D3 redraw (💡 icon), without a full tree reload. */
  updateNodeGuidance: (nodeId: string, guidance: NodeGuidance) => void;
}

const DEFAULT_USER_ID = getUserId();

export const KnowledgeMap = forwardRef<KnowledgeMapHandle, KnowledgeMapProps>(
  function KnowledgeMap({ selectedNodeId, onSelectedNodeChange, onNodeSelect, onNodePageOpen, userId, apiGetMapFn, mapVersion, highlightNodeIds, onHighlightConsumed, editMode, selectedNodeIds, onSelectedNodesChange, onConfirmDelete, onExitEditMode, onExportNode, onExportFullMap, onImportNode, onTransferToMap, onCrossMapPaste, readOnly, onExitPreview, onRevertToVersion, previewLabel, previewCommitHash, onGuidanceIconClick, onUndo, onBackgroundRefresh, onCollapsedChange }, ref) {
    const { t } = useTranslation();
    const isMobile = useIsMobile();
    const { colors: colorScheme } = useColorScheme();
    const colorSchemeRef = useRef(colorScheme);
    colorSchemeRef.current = colorScheme;
    const statusColors = colorScheme;
    const effectiveUserId = userId ?? DEFAULT_USER_ID;
    /** 视图状态按「当前地图」分桶；旧布局没有地图时退回用户键。 */
    const scopeKey = getCurrentMapId() ?? effectiveUserId;
    const effectiveEditMode = readOnly ? false : editMode;
    const fetchMap = apiGetMapFn ?? apiGetMap;
    const svgRef = useRef<SVGSVGElement>(null);
    const [treeData, setTreeData] = useState<TreeNode | null>(null);
    const [error, setError] = useState<string>("");
    const [focusNodeId, setFocusNodeId] = usePersistedState<string | null>(`knowledge-world:map:${scopeKey}:focusNodeId`, null);
    const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
    const [htmlImport, setHtmlImport] = useState<{ nodeId: string; label: string; fileName: string; size: number; content: string } | null>(null);
    /** V15：添加前置引用弹窗（null = 关闭） */
    const [linkDialog, setLinkDialog] = useState<{ parentId: string; parentLabel: string } | null>(null);
    const [noteCreateParent, setNoteCreateParent] = useState<{ parentId: string; parentLabel: string } | null>(null);
    const [importToast, setImportToast] = useState<string | null>(null);
    const importToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const importInputRef = useRef<HTMLInputElement | null>(null);
    const pendingImportRef = useRef<{ nodeId: string; label: string } | null>(null);
    /** Active inline-edit handle (null when not editing a node label). */
    const inlineEditRef = useRef<InlineEditHandle | null>(null);
    const mapReloadDeferredRef = useRef(false);
    /** The node id currently being inline-edited (null when not editing).
     *  D3's update branch must NOT rebuild this node's `.node-label` elements,
     *  because inline-edit owns them (it hides them + overlays a foreignObject
     *  input). Rebuilding would resurrect the stale pre-edit label as visible. */
    const editingNodeIdRef = useRef<string | null>(null);
    /** Ref to the core D3 update function (assigned below, used by handlers above). */
    const updateFnRef = useRef<(() => void) | null>(null);
    /** Background (non-node) right-click menu — currently only "刷新知识地图". */
    const [bgContextMenu, setBgContextMenu] = useState<{ x: number; y: number } | null>(null);

    // Persisted collapse state
    const [collapsedNodeIds, setCollapsedNodeIds] = usePersistedState<string[]>(`knowledge-world:map:${scopeKey}:collapsedNodeIds`, []);
    // Mirror collapse changes up to Layout (cross-device view-state sync).
    // Ref pattern avoids re-subscribing D3 effects when the parent closure changes.
    const onCollapsedChangeRef = useRef(onCollapsedChange);
    onCollapsedChangeRef.current = onCollapsedChange;
    useEffect(() => {
      onCollapsedChangeRef.current?.(collapsedNodeIds);
    }, [collapsedNodeIds]);
    const [zoomTransform, setZoomTransform] = usePersistedState<{ x: number; y: number; k: number } | null>(`knowledge-world:map:${scopeKey}:zoomTransform`, null, { throttleMs: 300 });

    // Clipboard state (P2-2a: 会话级持久化，切图重载后仍在；关页签/退出即清）。
    // 挂载时从 sessionStorage 恢复（跨图粘贴的来源）；变更时写回。
    const [clipboard, setClipboard] = useState<ClipboardState | null>(() => loadClipboard(effectiveUserId));
    const clipboardRef = useRef(clipboard);
    clipboardRef.current = clipboard;
    // P2-2a：退出编辑时若剪贴板带来源图（V1），只清内存、保留存储，
    // 使“复制→退出编辑→切图→粘贴”免确认对话框；V0 沿用旧行为全清。
    const suppressPersistRef = useRef(false);
    useEffect(() => {
      if (suppressPersistRef.current) {
        suppressPersistRef.current = false;
        return;
      }
      saveClipboard(effectiveUserId, clipboard);
    }, [effectiveUserId, clipboard]);
    // 外部清剪贴板后同步（如跨图移入确认成功，Layout 清存储 + 刷 mapVersion）。
    useEffect(() => {
      setClipboard(loadClipboard(effectiveUserId));
    }, [effectiveUserId, mapVersion]);

    // D3 refs that survive re-renders
    const gRef = useRef<SVGGElement | null>(null);
    const zoomRef = useRef<d3.ZoomBehavior<SVGSVGElement, unknown> | null>(null);
    const rootRef = useRef<d3.HierarchyNode<TreeNode> | null>(null);
    const treeLayoutRef = useRef(d3.tree<TreeNode>().nodeSize([40, 80]));

    // Stabilized refs for callback props (avoid useEffect dependency churn)
    const onNodeSelectRef = useRef(onNodeSelect);
    onNodeSelectRef.current = onNodeSelect;
    const onNodePageOpenRef = useRef(onNodePageOpen);
    onNodePageOpenRef.current = onNodePageOpen;
    const selectedNodeIdRef = useRef(selectedNodeId);
    selectedNodeIdRef.current = selectedNodeId;
    /**
     * 刷新恢复居中（用户决策 2026-09-23）：
     * - 挂载时的 selectedNodeId 即“刷新前本地持久化下来的选中节点”（usePersistedState 同步读取）；
     *   新浏览器首次打开时为 null（选中来自稍后的远端应用），据此把“刷新”与“跨端首次打开”分开。
     * - 若挂载后选中被远端切换过（值变了），也不居中——那不是“刷新恢复”的那一个。
     */
    const restoreCenterCandidateRef = useRef<string | null>(selectedNodeId ?? null);
    const restoreCenterAttemptedRef = useRef(false);
    /** 供 D3 effect 调用 handleResetView（不把它塞进 effect 依赖，避免重跑）。 */
    const resetViewRef = useRef<(() => void) | null>(null);
    const focusNodeIdRef = useRef(focusNodeId);
    focusNodeIdRef.current = focusNodeId;
    const editModeRef = useRef(effectiveEditMode);
    editModeRef.current = effectiveEditMode;
    const readOnlyRef = useRef(readOnly);
    readOnlyRef.current = readOnly;
    const previewCommitHashRef = useRef(previewCommitHash);
    previewCommitHashRef.current = previewCommitHash;
    const onExitPreviewRef = useRef(onExitPreview);
    onExitPreviewRef.current = onExitPreview;
    const selectedNodeIdsRef = useRef(selectedNodeIds);
    selectedNodeIdsRef.current = selectedNodeIds;
    const onSelectedNodesChangeRef = useRef(onSelectedNodesChange);
    onSelectedNodesChangeRef.current = onSelectedNodesChange;
    const onConfirmDeleteRef = useRef(onConfirmDelete);
    onConfirmDeleteRef.current = onConfirmDelete;
    const onExitEditModeRef = useRef(onExitEditMode);
    onExitEditModeRef.current = onExitEditMode;
    const onCrossMapPasteRef = useRef(onCrossMapPaste);
    onCrossMapPasteRef.current = onCrossMapPaste;
    const onExportNodeRef = useRef(onExportNode);
    onExportNodeRef.current = onExportNode;
    const onExportFullMapRef = useRef(onExportFullMap);
    onExportFullMapRef.current = onExportFullMap;
    const onImportNodeRef = useRef(onImportNode);
    onImportNodeRef.current = onImportNode;
    const onTransferToMapRef = useRef(onTransferToMap);
    onTransferToMapRef.current = onTransferToMap;
    const onGuidanceIconClickRef = useRef(onGuidanceIconClick);
    onGuidanceIconClickRef.current = onGuidanceIconClick;
    const onUndoRef = useRef(onUndo);
    onUndoRef.current = onUndo;

    // Ref for handleSelectAll to avoid circular dependency in useEffect
    const handleSelectAllRef = useRef<(() => void) | null>(null);

    // Stabilized fetchMap ref to avoid infinite re-renders
    const fetchMapRef = useRef(fetchMap);
    fetchMapRef.current = fetchMap;
    const effectiveUserIdRef = useRef(effectiveUserId);
    effectiveUserIdRef.current = effectiveUserId;
    const scopeKeyRef = useRef(scopeKey);
    scopeKeyRef.current = scopeKey;

    // Retain raw FullMapData for search feature (nodes map with metadata)
    const fullMapDataRef = useRef<FullMapData | null>(null);

    useEffect(() => {
      if (!onSelectedNodeChange) return;
      if (!selectedNodeId) {
        onSelectedNodeChange(null);
        return;
      }
      const data = fullMapDataRef.current;
      const label = data?.nodes[selectedNodeId]?.label
        ?? (selectedNodeId === "root" ? data?.label : undefined)
        ?? selectedNodeId;
      onSelectedNodeChange({ id: selectedNodeId, label });
    }, [selectedNodeId, treeData, onSelectedNodeChange]);

    // Bumped by updateNodeGuidance so the 💡 icon useEffect re-runs
    // (fullMapDataRef is a ref — changes don't trigger React re-renders)
    const [guidanceVersion, setGuidanceVersion] = useState(0);

    // Pending search highlight: saved when focus is cleared so update() can process it
    const pendingHighlightRef = useRef<string[] | null>(null);

    const loadData = useCallback(async () => {
      // While an inline node-label edit is in progress, defer background reloads
      // (poller-driven refreshMap / mapVersion change). The edit is an in-memory
      // state; reloading from the backend would resurrect the stale pre-edit label
      // and wipe the editor's foreignObject input.
      if (inlineEditRef.current) {
        mapReloadDeferredRef.current = true;
        return;
      }
      mapReloadDeferredRef.current = false;
      console.warn(`[map-debug] loadData called, userId=${effectiveUserIdRef.current}, mapVersion=${mapVersion}`);
      try {
        const data = await fetchMapRef.current(effectiveUserIdRef.current);
        fullMapDataRef.current = data;
        const nodeIds = Object.keys(data.nodes || {});
        console.warn(`[map-debug] loadData got ${nodeIds.length} nodes:`, nodeIds);
        console.warn(`[map-debug] loadData root children:`, data.children?.map((c: {id: string}) => c.id));
        const tree = buildTree(data);
        // Restore persisted collapse state
        const stored = localStorage.getItem(`knowledge-world:map:${scopeKeyRef.current}:collapsedNodeIds`);
        let restoredCollapsedIds: string[] | null = null;
        if (stored) {
          try {
            const ids: string[] = JSON.parse(stored);
            applyCollapsedNodeIds(tree, ids);
            restoredCollapsedIds = ids;
          } catch { /* ignore corrupt data */ }
        }
        setTreeData(tree);
        // INV-3 自愈：重建 treeData 后校验 collapsedNodeIds 是否仍存在于新 map data。
        // 被删节点的折叠 ID 会残留为悬空 ID（applyCollapsedNodeIds 对树中不存在的
        // ID 是 no-op，不会清理数组），需过滤避免 localStorage 累积无效 ID。
        // 对比 focusNodeId 自愈（下方）—— 此处为 collapsedNodeIds 的等价清理。
        // 注意：loadData 用空依赖 + refs，不从闭包读 collapsedNodeIds（会是 stale），
        // 而是从刚解析的 localStorage 值读取（throttleMs=0 同步写入，与当前 state 一致）。
        if (restoredCollapsedIds && restoredCollapsedIds.length > 0 && fullMapDataRef.current) {
          const nodes = fullMapDataRef.current.nodes;
          const valid = restoredCollapsedIds.filter(id => nodes[id]);
          if (valid.length !== restoredCollapsedIds.length) {
            setCollapsedNodeIds(valid);
            // 同步写回 localStorage：usePersistedState 通过 useEffect 异步持久化，
            // 在 loadData 连续触发 setTreeData + setCollapsedNodeIds 的批处理渲染
            // 中，写入 effect 可能滞后于同步读取 localStorage 的调用方。此处与
            // usePersistedState 的 effect 写入幂等（同值），不会冲突。
            try { localStorage.setItem(`knowledge-world:map:${scopeKeyRef.current}:collapsedNodeIds`, JSON.stringify(valid)); } catch { /* ignore */ }
          }
        }
        // INV-3 自愈：重建 treeData 后校验 focusNodeId 是否仍存在于新 map data。
        // 删除/刷新后 focus 节点可能已不存在（悬空），需清理避免"回到全景"按钮残留。
        // fullMapDataRef.current 在上一行已更新为最新 data，其 nodes 是 id→NodeData 的 Record。
        if (focusNodeIdRef.current && !fullMapDataRef.current.nodes[focusNodeIdRef.current]) {
          setFocusNodeId(null);
        }
        setError("");
      } catch (e) {
        setError(t("map.loadFailed", { error: e instanceof Error ? e.message : String(e) }));
      }
    }, []); // No dependencies — uses refs internally

    // Load data on mount
    useEffect(() => {
      loadData();
    }, [loadData]); // eslint-disable-line react-hooks/exhaustive-deps

    // Reload when mapVersion changes
    const prevMapVersionRef = useRef(mapVersion);
    useEffect(() => {
      if (mapVersion !== undefined && mapVersion !== prevMapVersionRef.current) {
        prevMapVersionRef.current = mapVersion;
        loadData();
      }
    }, [mapVersion, loadData]);

    // Close context menu on outside click
    useEffect(() => {
      if (!contextMenu) return;
      const handler = () => setContextMenu(null);
      document.addEventListener("click", handler);
      return () => document.removeEventListener("click", handler);
    }, [contextMenu]);

    // Close background context menu on outside click
    useEffect(() => {
      if (!bgContextMenu) return;
      const handler = () => setBgContextMenu(null);
      document.addEventListener("click", handler);
      return () => document.removeEventListener("click", handler);
    }, [bgContextMenu]);

    /** Right-click on the map background (not on a node) → show a small menu
     *  with "刷新知识地图". Right-clicks on nodes are handled by the d3 node
     *  contextmenu handler (which sets the node context menu) and bubble here
     *  too, so we detect node targets via `.closest(".node")` and bail out. */
    const handleBackgroundContextMenu = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
      if (!onBackgroundRefresh) return;
      const target = event.target as Element | null;
      if (target && typeof target.closest === "function" && target.closest(".node")) {
        return; // node right-click — let the node context menu handle it
      }
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      setBgContextMenu({ x: event.clientX - rect.left, y: event.clientY - rect.top });
    }, [onBackgroundRefresh]);

    // Zoom to node — used by focus and highlight features
    const zoomToNode = useCallback((nodeId: string) => {
      const g = gRef.current;
      const svg = svgRef.current;
      const zoom = zoomRef.current;
      if (!g || !svg || !zoom) return;

      const nodeEl = g.querySelector(`[data-node-id="${nodeId}"]`);
      if (!nodeEl) return;

      const transform = nodeEl.getAttribute("transform");
      const match = transform?.match(/translate\(([^,]+),([^)]+)\)/);
      if (!match) return;
      const nx = parseFloat(match[1]);
      const ny = parseFloat(match[2]);

      const svgWidth = svg.clientWidth;
      const svgHeight = svg.clientHeight;
      const scale = 1;
      const tx = svgWidth / 2 - nx * scale;
      const ty = svgHeight / 2 - ny * scale;

      try {
        d3.select(svg).transition().duration(500).call(
          zoom.transform,
          d3.zoomIdentity.translate(tx, ty).scale(scale)
        );
      } catch { /* jsdom/svg env may not support viewBox.baseVal */ }
    }, []);

    // Reset view: center on selected node (or root/focus node) at scale 1
    const handleResetView = useCallback(() => {
      const currentFocus = focusNodeIdRef.current;
      const preferredTarget = selectedNodeIdRef.current;
      const fallbackTarget = currentFocus ?? "root";

      // If the target node is hidden inside a collapsed parent, expand ancestors
      if (rootRef.current && treeData) {
        const target = preferredTarget ?? fallbackTarget;
        ensureNodeVisible(target, rootRef.current);
        setCollapsedNodeIds(extractCollapsedNodeIds(treeData));
        updateFnRef.current?.();
      }

      // After D3 DOM update, zoom to selected node if visible;
      // otherwise fall back to focus node or root
      setTimeout(() => {
        const g = gRef.current;
        if (preferredTarget && g?.querySelector(`[data-node-id="${preferredTarget}"]`)) {
          zoomToNode(preferredTarget);
        } else {
          zoomToNode(fallbackTarget);
        }
      }, 100);
    }, [zoomToNode, treeData, setCollapsedNodeIds]);

    // 供 D3 effect 里的“刷新恢复居中”调用（每次渲染刷新闭包，避免 effect 依赖 handleResetView）
    resetViewRef.current = handleResetView;

    // Paste handler: move (cut) or clone (copy), with parent status prompt for cut.
    // P2-2a: 剪贴板来源图与当前图不同 → 改走跨图传输预览（Layout 接 TransferModal）。
    const handlePaste = useCallback(async (targetNodeId: string) => {
      if (!clipboard) return;
      if (isCrossMapPaste(clipboard, getCurrentMapId())) {
        onCrossMapPasteRef.current?.(clipboard, targetNodeId);
        return;
      }
      const { mode, nodeIds: sourceNodeIds } = clipboard;

      try {
        if (mode === "cut") {
          // Move each source node to target
          for (const sourceNodeId of sourceNodeIds) {
            // Check status consistency: child > parent → prompt user
            const sourceNode = fullMapDataRef.current?.nodes[sourceNodeId];
            const targetNode = fullMapDataRef.current?.nodes[targetNodeId];
            if (sourceNode && targetNode && shouldPromptParentStatusUpdate(sourceNode.status, targetNode.status)) {
              const message =
                t("map.pasteStatusPrompt", {
                  sourceLabel: sourceNode.label,
                  sourceStatus: getStatusLabel(t, sourceNode.status),
                  targetLabel: targetNode.label,
                  targetStatus: getStatusLabel(t, targetNode.status),
                  newStatus: getStatusLabel(t, sourceNode.status),
                });
              const upgradeParent = await confirmDialog({
                title: t("appDialog.confirmTitle"),
                message,
              });

              // Execute move
              await apiMoveNode(effectiveUserId, sourceNodeId, targetNodeId);

              // Optionally upgrade parent status
              if (upgradeParent) {
                try {
                  await apiUpdateNodeStatus(effectiveUserId, targetNodeId, sourceNode.status);
                } catch { /* non-critical: status update failure should not block move */ }
              }
            } else {
              // Status consistent or child ≤ parent: just move
              await apiMoveNode(effectiveUserId, sourceNodeId, targetNodeId);
            }
          }
          // Cut mode: clear clipboard after paste
          setClipboard(null);
        } else {
          // Copy: clone each source subtree to target
          for (const sourceNodeId of sourceNodeIds) {
            await apiCloneNode(effectiveUserId, sourceNodeId, targetNodeId);
          }
          // Keep clipboard (can paste multiple times)
        }

        // Reload map data and clear selection after paste
        await loadData();
        updateFnRef.current?.();
        onSelectedNodesChangeRef.current?.(new Set());

        // Add appear animation to newly pasted nodes
        const g = gRef.current;
        if (g) {
          for (const sourceId of sourceNodeIds) {
            const nodeEl = g.querySelector(`[data-node-id="${sourceId}"]`);
            if (nodeEl) {
              nodeEl.classList.add("node-appear");
              setTimeout(() => nodeEl.classList.remove("node-appear"), 500);
            }
          }
        }
      } catch (err) {
        console.error("Paste failed:", err);
      }
    }, [clipboard, effectiveUserId, loadData]);

    /**
     * P2-2a 粘贴门禁（渲染期用 state 版）：跨图剪贴板走目标存在性校验，
     * 同图走原 canPaste（防环/防粘到自身或后代/禁软链接下）。
     */
    const canPasteHere = (
      targetNodeId: string,
      nodesMap: Record<string, MapNodeEntry>,
    ): boolean => {
      if (!clipboard) return false;
      if (isCrossMapPaste(clipboard, getCurrentMapId())) {
        return canCrossMapPaste(targetNodeId, nodesMap);
      }
      return canPaste(targetNodeId, clipboard, nodesMap);
    };

    /** 右键「标记状态」：持久化节点状态 → 重载地图，让节点颜色即时生效。 */
    const handleMarkStatus = useCallback(async (nodeId: string, status: NodeStatusAction) => {
      setContextMenu(null);
      try {
        await apiUpdateNodeStatus(effectiveUserId, nodeId, status);
        await loadData();
        updateFnRef.current?.();
      } catch (err) {
        console.error("Mark status failed:", err);
      }
    }, [effectiveUserId, loadData]);

    /** Begin inline editing of a node's label. The node's <g> is located by data-node-id;
     *  a foreignObject+input is overlaid (see inline-edit.ts). onSave persists via
     *  apiRenameNode (which also relinks the id if the node is a temp id and the label
     *  sanitizes to a legal id). Esc undoes a fresh insert. Blur discards only the
     *  unsubmitted label so the persisted node remains available to other actions. */
    const beginEditNode = useCallback((nodeId: string, initialLabel: string, opts?: { justInserted?: boolean }) => {
      const g = gRef.current;
      if (!g) return;
      // Tear down any prior edit session first.
      inlineEditRef.current?.end();
      // Mark this node as being edited BEFORE the editor mounts, so any D3 update
      // that fires in between (e.g. a React re-render from selection change) skips
      // rebuilding this node's .node-label — rebuilding would resurrect the stale
      // pre-edit label as visible alongside the editor.
      editingNodeIdRef.current = nodeId;
      const { width, height } = measureNode(initialLabel);
      // Resolve the node's DOM element. On a fresh Insert, D3 may not have rendered
      // the new node yet — retry on the next animation frame rather than giving up
      // (giving up would leave editingNodeIdRef set but no editor mounted, so the
      // guard would block label rebuilds forever while showing no editor).
      const mountEditor = (attempt: number) => {
        const nodeEl = g.querySelector(`[data-node-id="${nodeId}"]`) as SVGGElement | null;
        if (!nodeEl) {
          if (attempt < 30) { // ~500ms at 16ms/frame
            requestAnimationFrame(() => mountEditor(attempt + 1));
          } else {
            // Gave up waiting for the node to render.
            editingNodeIdRef.current = null;
          }
          return;
        }
        const handle = beginInlineEdit(
          nodeEl,
          initialLabel,
          Math.max(width, 60),
          Math.max(height, 28),
          async (value: string) => {
            if (!value || value === initialLabel && !opts?.justInserted) {
              // No change (and not a fresh insert that needs naming) — just close.
              inlineEditRef.current = null;
              editingNodeIdRef.current = null;
              if (mapReloadDeferredRef.current) await loadData();
              return;
            }
            const existingIds = new Set(Object.keys(fullMapDataRef.current?.nodes ?? {}));
            // Remove the node's own id from the conflict set when deriving, so renaming
            // "math-child" → "math-child" (no-op) doesn't get a -b suffix.
            existingIds.delete(nodeId);
            const res = await apiRenameNode(effectiveUserId, nodeId, value || initialLabel, existingIds);
            // Clear the inline-edit guard BEFORE loadData so loadData's "edit in
            // progress" guard (inlineEditRef.current) lets the reload through.
            // Until this point, inlineEditRef.current is still set (it's only nulled
            // at the end of this onSave callback, AFTER loadData), so loadData would
            // be skipped — leaving the frontend on the pre-relink treeData (the stale
            // temp node "新节点" alongside the relinked node) until the next poller
            // tick ~3s later. That stale window is exactly the "新节点 flickers before
            // the new name" symptom. Null both refs here so loadData runs.
            inlineEditRef.current = null;
            editingNodeIdRef.current = null;
            // If the id changed (temp id relinked to a semantic id), remove the old
            // <g> from the DOM BEFORE loadData re-renders. A relink is the SAME
            // logical node changing id — the old <g> must not linger in D3's exit
            // branch (220ms fade-out) with its stale "新节点" label visible
            // alongside the new node. Removing it here, then relying on loadData's
            // setTreeData → useEffect → update() (which uses the NEW treeData where
            // the old id is gone, so it won't re-enter), makes the swap atomic.
            if (res.nodeId !== nodeId) {
              const g = gRef.current;
              g?.querySelectorAll(`[data-node-id="${nodeId}"]`).forEach((el) => el.remove());
              onNodeSelectRef.current?.(res.nodeId);
            }
            await loadData();
          },
          (reason) => {
            inlineEditRef.current = null;
            editingNodeIdRef.current = null;
            // Menus and file pickers can take focus while still using this node ID.
            if (opts?.justInserted && reason === "escape") {
              void apiBatchDeleteNodes(effectiveUserId, [nodeId]).then(() => loadData()).catch((e) => {
                console.error("Insert undo failed:", e);
                void loadData();
              });
            } else if (mapReloadDeferredRef.current) {
              void loadData();
            }
          },
        );
        inlineEditRef.current = handle;
      };
      mountEditor(0);
    }, [effectiveUserId, loadData]);
    const beginEditNodeRef = useRef(beginEditNode);
    beginEditNodeRef.current = beginEditNode;

    /** Guards concurrent handleInsertChild invocations (see below). Declared here
     *  so the callback can use it without adding a dependency. */
    const insertInFlightRef = useRef(false);

    /** Insert a new child node under `parentId` and immediately enter inline editing.
     *  The node is created with a temp id (new-node / new-node-b / ...) and the i18n
     *  default label; the user names it in-place. Enter saves (and may relink the id),
     *  Esc undoes the insert. The view is centered on the new node once D3 has
     *  rendered it, so it lands inside the viewport even when the parent already
     *  has many children (the fresh child would otherwise be created offscreen). */
    const handleInsertChild = useCallback(async (parentId: string) => {
      if (readOnlyRef.current) return;
      // V15: 软链接是叶子，不能在其下建子节点
      if ((fullMapDataRef.current?.nodes[parentId] as MapNodeEntry | undefined)?.is_link) return;
      // Re-entrancy guard: the Insert-key handler already ignores Insert while an
      // inline edit is active, but the context-menu path calls this callback
      // directly — without this, two rapid inserts derive the SAME temp id from
      // the still-stale fullMapDataRef and create duplicates.
      if (insertInFlightRef.current || inlineEditRef.current) return;
      insertInFlightRef.current = true;
      try {
        const existingIds = new Set(Object.keys(fullMapDataRef.current?.nodes ?? {}));
        const tempId = generateTempNodeId(existingIds);
        const defaultLabel = t("map.newNodeDefault");
        await apiAddNode(effectiveUserId, parentId, { id: tempId, label: defaultLabel });
        // A collapsed parent — or a collapsed ANCESTOR hiding the parent itself
        // inside `_children` — would hide the new child when loadData rebuilds
        // the tree from the persisted collapse state, so expand the whole
        // ancestor chain first. State and storage are written synchronously
        // here, before loadData reads them — same pattern as loadData's own
        // self-heal. Runs only after apiAddNode succeeded so a failed insert
        // leaves the user's fold state untouched.
        try {
          const collapseKey = `knowledge-world:map:${scopeKey}:collapsedNodeIds`;
          const storedCollapsed = localStorage.getItem(collapseKey);
          const parsed: unknown = storedCollapsed ? JSON.parse(storedCollapsed) : [];
          if (Array.isArray(parsed)) {
            const chain = new Set<string>([parentId]);
            let cursor: string | undefined = parentId;
            const nodes = fullMapDataRef.current?.nodes;
            while (cursor) {
              const nextParent: string | undefined = nodes?.[cursor]?.parent;
              if (!nextParent || chain.has(nextParent)) break;
              chain.add(nextParent);
              cursor = nextParent;
            }
            const storedIds: unknown[] = parsed;
            if (storedIds.some((id) => typeof id === "string" && chain.has(id))) {
              const next = storedIds.filter((id): id is string => typeof id === "string" && !chain.has(id));
              // State first: usePersistedState re-persists from state, so even if
              // the synchronous storage write below throws (quota/private mode)
              // the two cannot diverge for long.
              setCollapsedNodeIds(next);
              try { localStorage.setItem(collapseKey, JSON.stringify(next)); } catch { /* ignore quota errors */ }
            }
          }
        } catch { /* corrupt persisted state must not block insert */ }
        // Pre-mark the temp node as being edited BEFORE loadData re-renders the tree.
        // loadData triggers a D3 join where new-node enters; if editingNodeIdRef isn't
        // set yet, the enter branch creates the "新节点" label as VISIBLE and only hides
        // it a frame later when beginInlineEdit runs - leaving a visible stale label
        // alongside the editor during that window. Setting it here hides it from the
        // very first render.
        editingNodeIdRef.current = tempId;
        await loadData();
        updateFnRef.current?.();
        onNodeSelectRef.current?.(tempId);
        // Center the new node in the viewport. D3 mounts its `<g>` asynchronously
        // after loadData's setTreeData, so retry on animation frames until it
        // exists — same rAF pattern as beginEditNode's mountEditor above.
        // When a focus view is active, the update effect zooms back to the focus
        // node ~50ms after every treeData change, so re-assert our center after
        // that zoom + its 500ms transition have settled.
        const hadFocus = focusNodeIdRef.current;
        const centerWhenReady = (attempt: number) => {
          if (gRef.current?.querySelector(`[data-node-id="${tempId}"]`)) {
            zoomToNode(tempId);
            if (hadFocus) {
              setTimeout(() => {
                if (gRef.current?.querySelector(`[data-node-id="${tempId}"]`)) {
                  zoomToNode(tempId);
                }
              }, 700);
            }
            return;
          }
          if (attempt < 30) { // ~500ms at 16ms/frame
            requestAnimationFrame(() => centerWhenReady(attempt + 1));
          } else {
            // The backend accepted the node but it never rendered (stale fetch,
            // focus-subtree mismatch, ...). Log instead of failing silently so
            // the "inserted but invisible" state is diagnosable.
            console.warn(`Insert center: node ${tempId} never rendered, giving up centering`);
          }
        };
        requestAnimationFrame(() => centerWhenReady(0));
        // Begin editing. beginEditNode internally waits (via rAF retries) for D3 to
        // render the new node into the DOM, so it's safe to call immediately after
        // loadData — no fixed setTimeout delay needed.
        beginEditNode(tempId, defaultLabel, { justInserted: true });
      } catch (err) {
        console.error("Insert child failed:", err);
        // If we never reached the editor (e.g. apiAddNode threw, or a select
        // listener threw), the pre-marked editing guard would hide this node's
        // label forever with no editor mounted — release it and repaint.
        if (!inlineEditRef.current) {
          editingNodeIdRef.current = null;
          updateFnRef.current?.();
        }
      } finally {
        insertInFlightRef.current = false;
      }
    }, [effectiveUserId, loadData, t, beginEditNode, zoomToNode, setCollapsedNodeIds]);
    const handleInsertChildRef = useRef(handleInsertChild);
    handleInsertChildRef.current = handleInsertChild;

    const handleNoteCreated = useCallback(async (parentId: string, result: NoteCreateResult) => {
      setNoteCreateParent(null);
      try {
        // Expand the parent chain so D3 renders the new note inside the viewport.
        const collapseKey = `knowledge-world:map:${scopeKey}:collapsedNodeIds`;
        const storedCollapsed = localStorage.getItem(collapseKey);
        const parsed: unknown = storedCollapsed ? JSON.parse(storedCollapsed) : [];
        if (Array.isArray(parsed)) {
          const chain = new Set<string>([parentId]);
          let cursor: string | undefined = parentId;
          const nodes = fullMapDataRef.current?.nodes;
          while (cursor) {
            const nextParent: string | undefined = nodes?.[cursor]?.parent;
            if (!nextParent || chain.has(nextParent)) break;
            chain.add(nextParent);
            cursor = nextParent;
          }
          const storedIds: unknown[] = parsed;
          if (storedIds.some((id) => typeof id === "string" && chain.has(id))) {
            const next = storedIds.filter((id): id is string => typeof id === "string" && !chain.has(id));
            setCollapsedNodeIds(next);
            try { localStorage.setItem(collapseKey, JSON.stringify(next)); } catch { /* ignore quota */ }
          }
        }
      } catch { /* corrupt persisted state must not block opening the note */ }
      await loadData();
      onNodeSelectRef.current?.(result.nodeId);
      onNodePageOpenRef.current?.(result.nodeId, "", result.label, "page:note", undefined);
      const centerWhenReady = (attempt: number) => {
        if (gRef.current?.querySelector(`[data-node-id="${result.nodeId}"]`)) {
          zoomToNode(result.nodeId);
          return;
        }
        if (attempt < 30) requestAnimationFrame(() => centerWhenReady(attempt + 1));
      };
      requestAnimationFrame(() => centerWhenReady(0));
    }, [loadData, scopeKey, setCollapsedNodeIds, zoomToNode]);

    // HTML 导入：文件选择与上传（仅限空节点，20MB 上限由服务端强制）
    const handleImportFileChange = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = (e.target.files as FileList | undefined)?.[0];
      const pending = pendingImportRef.current;
      e.target.value = "";
      if (!file || !pending) return;
      try {
        let text: string;
        if (typeof (file as File).text === "function") {
          text = await (file as File).text();
        } else {
          text = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result as string);
            reader.onerror = () => reject(reader.error);
            reader.readAsText(file);
          });
        }
        setHtmlImport({ nodeId: pending.nodeId, label: pending.label, fileName: file.name, size: file.size, content: text });
      } catch (err) {
        console.error("Read file failed:", err);
      }
    }, []);

    const handleImportConfirm = useCallback(async () => {
      if (!htmlImport) return;
      await apiImportNodeHtml(effectiveUserId, htmlImport.nodeId, htmlImport.content);
      const doneLabel = htmlImport.label;
      setHtmlImport(null);
      await loadData();
      updateFnRef.current?.();
      if (importToastTimerRef.current) clearTimeout(importToastTimerRef.current);
      setImportToast(t("map.importHtmlSuccess", { label: doneLabel }));
      importToastTimerRef.current = setTimeout(() => setImportToast(null), 2500);
    }, [htmlImport, effectiveUserId, loadData, t]);

    useImperativeHandle(ref, () => ({
      zoomToNode,
      getNodesForSearch: () => fullMapDataRef.current?.nodes ?? {},
      /** Get locally-available guidance words for a node (from fullMapDataRef).
       *  Returns null if the node has no guidance yet. Used by Layout to
       *  decide whether to show the 💡 icon and to pop the popover instantly. */
      getLocalGuidance: (nodeId: string): GuidanceWord[] | null => {
        return fullMapDataRef.current?.nodes[nodeId]?.guidance?.words ?? null;
      },
      /** Lightweight update: patch a single node's guidance in fullMapDataRef
       *  and trigger a D3 redraw (💡 icon), without a full tree reload. */
      updateNodeGuidance: (nodeId: string, guidance: NodeGuidance): void => {
        if (!fullMapDataRef.current?.nodes[nodeId]) return;
        fullMapDataRef.current.nodes[nodeId].guidance = guidance;
        // Bump guidanceVersion to trigger the 💡 icon useEffect (which reads
        // fullMapDataRef) — a ref change alone doesn't cause React re-render.
        setGuidanceVersion((v) => v + 1);
      },
    }), [zoomToNode]);

    // Mount-only: create SVG container, set up zoom
    useEffect(() => {
      if (!svgRef.current) return;

      const svg = d3.select(svgRef.current);
      const g = svg.append("g");
      gRef.current = g.node();

      const zoom = d3.zoom<SVGSVGElement, unknown>()
        .scaleExtent([0.3, 3])
        .on("zoom", (event) => {
          g.attr("transform", event.transform.toString());
          // Persist zoom transform (throttled via usePersistedState)
          setZoomTransform({ x: event.transform.x, y: event.transform.y, k: event.transform.k });
        });
      try {
        svg.call(zoom);
      } catch { /* jsdom/svg env may not fully support d3-zoom gesture */ }
      zoomRef.current = zoom;

      return () => {
        svg.selectAll("*").remove();
        gRef.current = null;
        zoomRef.current = null;
      };
    }, []);

    // Track whether initial zoom has been applied (only once)
    const initialZoomAppliedRef = useRef(false);

    // Core D3 update function — called whenever data, selection, or focus changes
    // (updateFnRef declared with the other refs near the top of the component)

    // Build the update function whenever dependencies change
    useEffect(() => {
      if (!treeData || !gRef.current || !zoomRef.current || !svgRef.current) return;

      const g = d3.select(gRef.current);

      function update() {
        if (!gRef.current) return;

        // Rebuild hierarchy each time to pick up collapse/expand changes
        const root = d3.hierarchy<TreeNode>(treeData!, (d) => d.children);
        rootRef.current = root;
        const r = root;

        // If focus node is set, use it as effective root
        let effectiveRoot: d3.HierarchyNode<TreeNode>;
        const currentFocus = focusNodeIdRef.current;
        if (currentFocus) {
          const focusNode = r.find((d) => d.data.id === currentFocus);
          if (focusNode) {
            // Auto-expand ancestors so focus node is reachable
            let current = focusNode.parent;
            while (current) {
              if (current.data._children) {
                current.data.children = current.data._children;
                current.data._children = undefined;
              }
              current = current.parent;
            }
            effectiveRoot = focusNode;
          } else {
            effectiveRoot = r;
          }
        } else {
          effectiveRoot = r;
        }

        // Auto-compute nodeSize from actual label dimensions
        treeLayoutRef.current.nodeSize(computeNodeSize([treeData!]));

        const treeRoot = treeLayoutRef.current(effectiveRoot);
        const nodes = treeRoot.descendants();
        const links = treeRoot.links();

        // Interrupt any pending exit-element timers before data join
        // (prevents zombie elements with setTimeout-based removal from
        //  interfering with new data binding)
        gRef.current.querySelectorAll(".node-exit").forEach((el) => el.remove());
        gRef.current.querySelectorAll(".link-exit").forEach((el) => el.remove());
        // Also clean up any lingering appear animation classes from previous renders
        gRef.current.querySelectorAll(".node-appear").forEach((el) => {
          el.classList.remove("node-appear");
          (el as SVGElement).style.opacity = "1";
        });
        gRef.current.querySelectorAll(".link-appear").forEach((el) => {
          el.classList.remove("link-appear");
          (el as SVGElement).style.opacity = "1";
        });

        // Links
        const link = g.selectAll<SVGPathElement, d3.HierarchyLink<TreeNode>>(".link")
          .data(links, (d) => `${d.source.data.id}-${d.target.data.id}`);

        // Exit links: add CSS fade-out class, schedule removal
        // (remove link's identifying data so it won't interfere with data joins)
        link.exit()
          .attr("class", "link link-exit")
          .each(function () {
            const el = this as SVGElement;
            setTimeout(() => el.remove(), 220);
          });

        const linkEnter = link.enter()
          .append("path")
          .attr("class", "link")
          .attr("fill", "none")
          .attr("stroke", colorSchemeRef.current.link)
          .attr("stroke-width", 1.5)
          .style("opacity", 0);

        // Add appear animation class to materialized enter elements
        linkEnter
          .attr("class", "link link-appear")
          .each(function () {
            const el = this as SVGPathElement;
            setTimeout(() => {
              el.classList.remove("link-appear");
              el.style.opacity = "1";
            }, 320);
          });

        const linkMerge = linkEnter.merge(link);

        // Set link path immediately (transition on SVG d attr fails in jsdom)
        linkMerge
          .attr("d", (d) => {
            const sy = d.source.y ?? 0, sx = d.source.x ?? 0;
            const ty = d.target.y ?? 0, tx = d.target.x ?? 0;
            const my = (sy + ty) / 2;
            return `M${sy},${sx}C${my},${sx} ${my},${tx} ${ty},${tx}`;
          });

        // Nodes
        const node = g.selectAll<SVGGElement, d3.HierarchyNode<TreeNode>>(".node")
          .data(nodes, (d) => d.data.id);

        // Exit nodes: add CSS fade-out class, remove data attribute and schedule removal
        // (remove data-node-id so querySelector('[data-node-id=...]') won't find the
        //  fading-out element, and tests can assert on node visibility correctly)
        node.exit()
          .attr("class", "node node-exit")
          .attr("data-node-id", null)
          .each(function () {
            const el = this as SVGElement;
            setTimeout(() => el.remove(), 220);
          });

        const nodeEnter = node.enter()
          .append("g")
          .attr("class", "node")
          .attr("data-node-id", (d) => d.data.id)
          .attr("cursor", readOnly ? "default" : "pointer")
          .attr("transform", (d) => {
            // Start at parent's position for smooth entry animation
            const parent = d.parent;
            return `translate(${parent?.y ?? d.y},${parent?.x ?? d.x})`;
          })
          .style("opacity", 0);

        // Right button: expand/collapse children
        nodeEnter.each(function () {
          const group = d3.select(this);
          group.append("g")
            .attr("class", "expand-btn")
            .attr("cursor", "pointer")
            .style("display", "none")
            .on("click", function (event: MouseEvent, dd: unknown) {
              event.stopPropagation();
              const d = dd as d3.HierarchyNode<TreeNode>;
              // Block collapsing an *ancestor* of the focus node — doing so would
              // hide the focus node itself from the focus subtree view. The focus
              // node's own +/- is intentionally NOT blocked: collapsing it just
              // stashes its children into _children (same semantics as any node),
              // and focus routing (effectiveRoot = focusNode) is unaffected.
              if (focusNodeIdRef.current && isAncestorOf(d, focusNodeIdRef.current, rootRef.current!)) return;
              if (d.data.children) {
                d.data._children = d.data.children;
                d.data.children = undefined;
              } else if (d.data._children) {
                d.data.children = d.data._children;
                d.data._children = undefined;
              }
              if (treeData!) {
                setCollapsedNodeIds(extractCollapsedNodeIds(treeData!));
              }
              updateFnRef.current?.();
            })
            .append("circle")
            .attr("r", isMobile ? BTN_RADIUS_MOBILE : BTN_RADIUS_DESKTOP)
            .attr("fill", colorSchemeRef.current.expandBtnBg)
            .attr("stroke", colorSchemeRef.current.expandBtnBorder)
            .attr("stroke-width", 1);

          group.select(".expand-btn")
            .append("text")
            .attr("dy", "0.35em")
            .attr("text-anchor", "middle")
            .attr("font-size", 11)
            .attr("font-weight", "bold")
            .attr("fill", colorSchemeRef.current.expandBtnText)
            .attr("pointer-events", "none")
            .text("+");
        });

        // Left button: navigate up to parent focus
        nodeEnter.each(function () {
          const group = d3.select(this);
          group.append("g")
            .attr("class", "navigate-up-btn")
            .attr("cursor", "default")
            .on("click", function (event: MouseEvent, dd: unknown) {
              event.stopPropagation();
              const d = dd as d3.HierarchyNode<TreeNode>;
              const currentFocus = focusNodeIdRef.current;
              if (currentFocus !== d.data.id) return;
              const parentNode = d.parent?.data;
              if (!parentNode) return;
              // 1. Set focus to parent
              setFocusNodeId(parentNode.id);
              // 2. Force-reset expansion: expand parent's direct children, collapse deeper subtrees
              if (parentNode._children && !parentNode.children) {
                parentNode.children = parentNode._children;
                parentNode._children = undefined;
              }
              if (parentNode.children) {
                for (const child of parentNode.children) {
                  if (child.children) {
                    child._children = child.children;
                    child.children = undefined;
                  }
                }
              }
              // 3. Persist collapse state
              if (treeData!) {
                setCollapsedNodeIds(extractCollapsedNodeIds(treeData!));
              }
              // 4. Trigger re-render
              updateFnRef.current?.();
            })
            .append("circle")
            .attr("r", isMobile ? BTN_RADIUS_MOBILE : BTN_RADIUS_DESKTOP)
            .attr("fill", colorSchemeRef.current.navBtnBg)
            .attr("stroke", colorSchemeRef.current.navBtnBorder)
            .attr("stroke-width", 1);

          group.select(".navigate-up-btn")
            .append("text")
            .attr("dy", "0.35em")
            .attr("text-anchor", "middle")
            .attr("font-size", 11)
            .attr("font-weight", "bold")
            .attr("fill", colorSchemeRef.current.navBtnText)
            .attr("pointer-events", "none")
            .text("+");
        });

        // Main rounded rect — sized per label
        nodeEnter.append("rect")
          .attr("class", "node-rect")
          .attr("rx", RECT_RY)
          .attr("ry", RECT_RY)
          .attr("stroke", colorSchemeRef.current.border)
          .attr("stroke-width", 2.5);

        // Edit-mode selection indicator (red circle, top-left corner)
        nodeEnter.append("circle")
          .attr("class", "node-check")
          .attr("r", 6)
          .attr("fill", "#ff5252")
          .attr("stroke", "#fff")
          .attr("stroke-width", 1.5)
          .style("display", "none");

        // Label text — multi-line, wrapped
        nodeEnter.each(function (d) {
          // V15 link 显示 🔗 前缀（E2E 断言锚点：node-link 类 + 前缀文本）
          const displayLabel = d.data.is_link ? `🔗 ${d.data.label}` : d.data.label;
          const { lines, height } = measureNode(displayLabel);
          const group = d3.select(this);
          if (d.data.is_link) {
            group.append("title").text(t("map.linkTooltip", { target: d.data.target_label ?? "" }));
          }
          const topY = -height / 2 + PAD_Y;
          // If this node is being inline-edited (e.g. just Inserted), hide its label
          // — inline-edit overlays a foreignObject input and owns the label visibility.
          // Otherwise the freshly-entered "新节点" label shows alongside the editor.
          const isEditing = editingNodeIdRef.current === d.data.id;
          lines.forEach((line, i) => {
            const textSel = group.append("text")
              .attr("class", d.data.is_link ? "node-label node-link" : "node-label")
              .attr("x", 0)
              .attr("y", topY + i * LINE_HEIGHT)
              .attr("dy", "0.85em")
              .attr("text-anchor", "middle")
              .attr("font-size", 12)
              .attr("fill", colorSchemeRef.current.font)
              .attr("pointer-events", "auto")
              .text(line);
            if (isEditing) textSel.style("display", "none");
            // Label owns click (select, matching rect behavior) + dblclick (inline edit).
            // stopPropagation so the group's dblclick (focus) doesn't also fire when the
            // user double-clicks the text to edit.
            //
            // In edit mode the <g>'s click handler drives selection (single /
            // Ctrl+multi / Shift+range via selectedNodeIds). The label must NOT
            // stopPropagation or run its own single-select (onNodeSelect) here —
            // either would swallow the event before the <g> handler sees it, so
            // clicking a node's text area could not select it in edit mode. Let it
            // bubble and let the <g> handler own edit-mode selection.
            textSel.on("click", (event) => {
              if (editModeRef.current) return; // bubble to <g> for edit-mode selection
              event.stopPropagation();
              if (onNodeSelectRef.current) {
                onNodeSelectRef.current(selectedNodeIdRef.current === d.data.id ? null : d.data.id);
              }
            });
            textSel.on("dblclick", (event) => {
              event.preventDefault();
              event.stopPropagation();
              if (readOnlyRef.current) return;
              beginEditNodeRef.current?.(d.data.id, d.data.label);
            });
          });
        });

        // Page indicator icon for nodes with HTML — click opens the page
        // Also handles page:wrongbook nodes which have no HTML but are still clickable
        nodeEnter.each(function (d) {
          const isWrongbook = d.data.node_type === "page:wrongbook";
          if (d.data.has_html || isWrongbook || d.data.has_note) {
            const group = d3.select(this);

            // Transparent hit area — larger clickable circle behind the emoji
            group.append("circle")
              .attr("class", "page-indicator-hit")
              .attr("cx", "0.4em")
              .attr("cy", "-0.8em")
              .attr("r", 12)
              .attr("fill", "transparent")
              .attr("cursor", "pointer")
              .on("click", function (event) {
                // 编辑模式下不处理开页，且不能吞掉点击：让事件冒泡到 <g>，
                // 由节点选择逻辑把被指示器覆盖的笔记/页面节点选中。
                if (editModeRef.current) return;
                event.stopPropagation(); // prevent node-body click from also firing
                // Select the node (ensure selected, don't toggle)
                if (onNodeSelectRef.current && selectedNodeIdRef.current !== d.data.id) {
                  onNodeSelectRef.current(d.data.id);
                }
                // Open the page
                if (onNodePageOpenRef.current && (!readOnlyRef.current || previewCommitHashRef.current)) {
                  onNodePageOpenRef.current(d.data.id, d.data.html_file ?? "", d.data.label, d.data.node_type, linkInfoOf(d.data));
                }
              });

            // Visible emoji icon — pointer-events: none so the circle handles clicks
            // Use 📕 for wrongbook nodes, 📄 for regular page nodes
            group.append("text")
              .attr("class", "page-indicator")
              .attr("dx", "0.4em")
              .attr("dy", "-1.2em")
              .attr("text-anchor", "middle")
              .attr("font-size", 15)
              .attr("fill", "#4a90d9")
              .style("pointer-events", "none")
              .text(isWrongbook ? "\u{1F4D5}" : d.data.has_note ? "\u{1F4DD}" : "\u{1F4C4}");

            group.append("title").text(
              d.data.has_note ? t("note.open") : isWrongbook ? t("map.openWrongbook") : t("map.openPage"),
            );
          }
        });

        // Click handler: edit-mode single/multi/range-select or immediate select
        nodeEnter.on("click", (event, d) => {
          if (editModeRef.current) {
            // Edit mode: single-select by default, Ctrl+click for multi-select (skip root node)
            if (d.data.id === "root") return;
            // Clear legacy selectedNodeId — edit mode uses selectedNodeIds exclusively
            if (onNodeSelectRef.current) onNodeSelectRef.current(null);
            const currentSet = selectedNodeIdsRef.current ?? new Set<string>();
            const next = new Set(currentSet);
            if (event.shiftKey) {
              // Shift+click: range select — select all sibling nodes between last selected and clicked
              const nodesMap = fullMapDataRef.current?.nodes ?? {};
              const clickedParent = nodesMap[d.data.id]?.parent;
              if (!clickedParent) {
                // No parent info, fallback to single select
                next.clear();
                next.add(d.data.id);
              } else {
                const parentNode = nodesMap[clickedParent];
                const siblings = (parentNode?.children as string[] | undefined) ?? [];
                if (siblings.length === 0) {
                  next.clear();
                  next.add(d.data.id);
                } else {
                  // Find the last selected sibling as anchor
                  let anchorId: string | null = null;
                  for (const id of currentSet) {
                    if (nodesMap[id]?.parent === clickedParent) {
                      anchorId = id;
                      break;
                    }
                  }
                  if (!anchorId) {
                    // No anchor sibling, just single select the clicked node
                    next.clear();
                    next.add(d.data.id);
                  } else {
                    const anchorIdx = siblings.indexOf(anchorId);
                    const clickedIdx = siblings.indexOf(d.data.id);
                    if (anchorIdx >= 0 && clickedIdx >= 0) {
                      const start = Math.min(anchorIdx, clickedIdx);
                      const end = Math.max(anchorIdx, clickedIdx);
                      for (let i = start; i <= end; i++) {
                        next.add(siblings[i]);
                      }
                    } else {
                      next.clear();
                      next.add(d.data.id);
                    }
                  }
                }
              }
            } else if (event.ctrlKey || event.metaKey) {
              // Ctrl+click: toggle in multi-select
              next.has(d.data.id) ? next.delete(d.data.id) : next.add(d.data.id);
            } else {
              // Plain click: single select (clear previous selection)
              next.clear();
              next.add(d.data.id);
            }
            onSelectedNodesChangeRef.current?.(next);
            return;
          }
          // If this click is part of a double-click (detail >= 2), just ensure
          // the node stays selected — don't toggle off. The dblclick handler
          // will set focus.
          if (event.detail >= 2) {
            if (onNodeSelectRef.current && selectedNodeIdRef.current !== d.data.id) {
              onNodeSelectRef.current(d.data.id);
            }
            return;
          }
          // Normal single click: toggle selection immediately (no delay)
          if (onNodeSelectRef.current) {
            onNodeSelectRef.current(selectedNodeIdRef.current === d.data.id ? null : d.data.id);
          }
        });

        // Double-click handler: focus the node (legacy semantics, preserved so
        // existing focus-based flows and tests keep working). Inline label editing
        // is triggered by double-clicking the node's LABEL text specifically (see
        // the .node-label dblclick handler below), not the whole node group - this
        // lets dblclick-on-rect focus without entering edit mode.
        nodeEnter.on("dblclick", (event, d) => {
          event.preventDefault();
          event.stopPropagation();
          setFocusNodeId(d.data.id);
        });

        // Right-click handler: context menu
        nodeEnter.on("contextmenu", (event, d) => {
          event.preventDefault();
          const svgEl = svgRef.current!;
          const svgRect = svgEl.getBoundingClientRect();
          setContextMenu({
            x: event.clientX - svgRect.left,
            y: event.clientY - svgRect.top,
            nodeId: d.data.id,
          });
        });

        // Long-press handler (mobile): context menu
        const longPressTimer = { current: null as ReturnType<typeof setTimeout> | null };
        nodeEnter.on("touchstart", function (event) {
          const d3event = event as unknown as TouchEvent;
          longPressTimer.current = setTimeout(() => {
            d3event.preventDefault();
            const d = d3.select(this).datum() as unknown as d3.HierarchyNode<TreeNode>;
            setContextMenu({
              x: 0, y: 0,
              nodeId: d.data.id,
              isBottomSheet: true,
            });
          }, 500);
        });
        nodeEnter.on("touchend", () => {
          if (longPressTimer.current) clearTimeout(longPressTimer.current);
        });
        nodeEnter.on("touchmove", () => {
          if (longPressTimer.current) clearTimeout(longPressTimer.current);
        });

        // Merge enter + update
        // Set transform immediately (D3 transition on SVG transform fails in jsdom)
        const nodeMerge = node.merge(nodeEnter)
          .attr("transform", (d) => `translate(${d.y},${d.x})`);

        // Fade in new nodes via CSS animation (entering nodes start at opacity 0)
        // Use CSS class instead of D3 transition to avoid jsdom getPropertyValue errors
        nodeEnter
          .attr("class", "node node-appear")
          .each(function () {
            const el = this as SVGElement;
            // After CSS animation completes, reset to normal state
            setTimeout(() => {
              el.classList.remove("node-appear");
              el.style.opacity = "1";
            }, 320);
          });

        // Update rect size and fill for each node
        nodeMerge.each(function (d) {
          // V15 link 显示与 enter 路径一致：🔗 前缀（poller 刷新/改名后重建不能丢）
          const displayLabel = d.data.is_link ? `🔗 ${d.data.label}` : d.data.label;
          const { width, height, lines } = measureNode(displayLabel);
          const sel = d3.select(this);
          // Label text: re-render on update, not just on enter. A node's label can
          // change via inline edit (PUT label) without its id changing, so the update
          // branch must rewrite the multi-line <text> elements — otherwise the DOM
          // keeps the stale label from the original enter.
          //
          // BUT skip the node currently being inline-edited: inline-edit owns its
          // .node-label (hidden via display:none) + overlays a foreignObject input.
          // Rebuilding the label here would resurrect the stale pre-edit label as
          // visible, showing both the old name and the editor at once. We do, however,
          // force any pre-existing .node-label on the edited node to stay hidden -
          // a stale visible label (e.g. "新节点" from the insert render) must not
          // leak through alongside the editor.
          if (d.data.id === editingNodeIdRef.current) {
            sel.selectAll<SVGTextElement, unknown>(".node-label").style("display", "none");
          } else if (!sel.select(".node-label").empty()) {
            sel.selectAll(".node-label").remove();
            const topY = -height / 2 + PAD_Y;
            lines.forEach((line, i) => {
              const textSel = sel.append("text")
                .attr("class", d.data.is_link ? "node-label node-link" : "node-label")
                .attr("x", 0)
                .attr("y", topY + i * LINE_HEIGHT)
                .attr("dy", "0.85em")
                .attr("text-anchor", "middle")
                .attr("font-size", 12)
                .attr("fill", colorSchemeRef.current.font)
                .attr("pointer-events", "auto")
                .text(line);
              textSel.on("click", (event) => {
                if (editModeRef.current) return; // bubble to <g> for edit-mode selection
                event.stopPropagation();
                if (onNodeSelectRef.current) {
                  onNodeSelectRef.current(selectedNodeIdRef.current === d.data.id ? null : d.data.id);
                }
              });
              textSel.on("dblclick", (event) => {
                event.preventDefault();
                event.stopPropagation();
                if (readOnlyRef.current) return;
                beginEditNodeRef.current?.(d.data.id, d.data.label);
              });
            });
          }
          const isEditSelected = editModeRef.current && (selectedNodeIdsRef.current?.has(d.data.id) ?? false);
          const isCutNode = clipboardRef.current?.mode === "cut" && clipboardRef.current.nodeIds.includes(d.data.id);
          sel.select(".node-rect")
            .attr("x", -width / 2)
            .attr("y", -height / 2)
            .attr("width", width)
            .attr("height", height)
            .attr("fill", colorSchemeRef.current[d.data.status as keyof typeof colorSchemeRef.current] || colorSchemeRef.current.unvisited)
            .attr("stroke", isEditSelected ? "#ff5252" : (!editModeRef.current && d.data.id === selectedNodeIdRef.current ? "#ff5722" : "#fff"))
            .attr("stroke-width", isEditSelected ? 3 : (!editModeRef.current && d.data.id === selectedNodeIdRef.current ? 4 : 2.5))
            .attr("stroke-dasharray", isCutNode ? "4 2" : null)
            .attr("opacity", isCutNode ? 0.5 : null);

          // Position edit-mode check indicator
          sel.select(".node-check")
            .style("display", isEditSelected ? "" : "none")
            .attr("cx", -width / 2 + 10)
            .attr("cy", -height / 2 + 10);

          // Position right button (expand/collapse) to the right of the rect
          sel.select(".expand-btn")
            .style("display", (d.data.children || d.data._children) ? "" : "none")
            .attr("transform", `translate(${width / 2 + BTN_OFFSET}, 0)`);

          sel.select(".expand-btn text")
            .text(d.data._children ? "+" : "−");

          // Position left button (navigate up) to the left of the rect
          const isFocusNode = focusNodeIdRef.current === d.data.id;
          const isTreeRoot = !d.parent;
          const isActive = isFocusNode && !isTreeRoot;

          sel.select(".navigate-up-btn")
            .style("display", "")
            .attr("transform", `translate(${-width / 2 - BTN_OFFSET}, 0)`);

          sel.select(".navigate-up-btn circle")
            .attr("fill", isActive ? "#fff" : "#eee")
            .attr("stroke", isActive ? "#bbb" : "#ddd")
            .attr("cursor", isActive ? "pointer" : "default");

          sel.select(".navigate-up-btn text")
            .attr("fill", isActive ? "#666" : "#ccc");

          // Page indicator (📄 / 📕) — re-layer on update. The update branch
          // above rebuilds .node-label via remove()+append(), which moves the
          // label to the END of the <g> and therefore PAINTS IT ABOVE the
          // .page-indicator-hit circle (SVG paints later siblings on top). With
          // pointer-events:auto on the label, a wrapped multi-line label's first
          // line covers the hit circle's top-right corner, so a real-browser
          // click lands on the label (select-only, stopPropagation) instead of
          // the hit circle and the page never opens — the "换行节点点不开页面"
          // bug. raise() moves the hit circle + icon back above the label.
          //
          // We also re-bind the hit circle's click handler with the fresh datum
          // `d`: the enter-time handler closes over the enter-time `d`, which
          // never updates, so without this a successful click would open the
          // page with a stale label.
          const isWrongbookUpdate = d.data.node_type === "page:wrongbook";
          if (d.data.has_html || isWrongbookUpdate || d.data.has_note) {
            let hit = sel.select<SVGCircleElement>(".page-indicator-hit");
            if (hit.empty()) {
              const group = d3.select(this as unknown as SVGGElement);
              group.append("circle")
                .attr("class", "page-indicator-hit")
                .attr("cx", "0.4em")
                .attr("cy", "-0.8em")
                .attr("r", 12)
                .attr("fill", "transparent")
                .attr("cursor", "pointer");
              group.append("text")
                .attr("class", "page-indicator")
                .attr("dx", "0.4em")
                .attr("dy", "-1.2em")
                .attr("text-anchor", "middle")
                .attr("font-size", 15)
                .attr("fill", "#4a90d9")
                .style("pointer-events", "none")
                .text(isWrongbookUpdate ? "\u{1F4D5}" : d.data.has_note ? "\u{1F4DD}" : "\u{1F4C4}");
              group.append("title").text(
                d.data.has_note ? t("note.open") : isWrongbookUpdate ? t("map.openWrongbook") : t("map.openPage"),
              );
              hit = sel.select<SVGCircleElement>(".page-indicator-hit");
            }
            hit
              .on("click", function (event) {
                if (editModeRef.current) return;
                event.stopPropagation();
                if (onNodeSelectRef.current && selectedNodeIdRef.current !== d.data.id) {
                  onNodeSelectRef.current(d.data.id);
                }
                if (onNodePageOpenRef.current && (!readOnlyRef.current || previewCommitHashRef.current)) {
                  onNodePageOpenRef.current(d.data.id, d.data.html_file ?? "", d.data.label, d.data.node_type, linkInfoOf(d.data));
                }
              })
              .raise();
            sel.select(".page-indicator").raise();
            sel.select("title").text(
              d.data.has_note ? t("note.open") : isWrongbookUpdate ? t("map.openWrongbook") : t("map.openPage"),
            );
          } else {
            sel.select(".page-indicator-hit").remove();
            sel.select(".page-indicator").remove();
            sel.select("title").remove();
          }
        });

        // Update link endpoints to button outer edges
        const btnRadius = isMobile ? BTN_RADIUS_MOBILE : BTN_RADIUS_DESKTOP;
        const btnProtrusion = BTN_OFFSET + btnRadius;
        const allLinks = g.selectAll<SVGPathElement, d3.HierarchyLink<TreeNode>>(".link");
        allLinks
          .attr("d", (d) => {
            const src = measureNode(d.source.data.label);
            const tgt = measureNode(d.target.data.label);
            const sx = (d.source.y ?? 0) + src.width / 2 + btnProtrusion;
            const sy = d.source.x ?? 0;
            const tx = (d.target.y ?? 0) - tgt.width / 2 - btnProtrusion;
            const ty = d.target.x ?? 0;
            const mx = (sx + tx) / 2;
            return `M${sx},${sy}C${mx},${sy} ${mx},${ty} ${tx},${ty}`;
          });
      }

      updateFnRef.current = update;
      update();

      // --- 刷新恢复居中：同步判定（用户决策 2026-09-23）---
      // Ctrl+R / 刷新键后，若本地恢复的选中节点不在视口中心，稍后在 initialZoom
      // 的 rAF 里执行一次“把选中节点恢复到正中间”（复用 handleResetView 语义）。
      // 判定是同步的（持久化视图 + 刚渲染的 DOM + 纯数学），不设延迟计时器——
      // 延迟计时器会漏进后续用户流程（如 Insert）的窗口并抢镜头（已踩坑）。
      // 三条边界：
      //  1) 仅刷新场景——挂载时本机已有持久化选中节点，且判定瞬间仍是它
      //     （新浏览器首次打开的选中来自远端应用，此时 candidate 为 null 或已变，不居中）；
      //  2) 仅当偏离中心超过容差才接管，避免把用户刚好看的视图抽一下；
      //  3) 选中节点优先于聚焦视图——接管时跳过本次的 focus 镜头。
      let takeOverCenter: string | null = null;
      if (!restoreCenterAttemptedRef.current) {
        const candidate = restoreCenterCandidateRef.current;
        const svgEl = svgRef.current;
        const vw = svgEl?.clientWidth ?? 0;
        const vh = svgEl?.clientHeight ?? 0;
        if (candidate && selectedNodeIdRef.current === candidate && vw > 0 && vh > 0) {
          const persisted = readPersistedZoomTransform(scopeKey);
          const zoomForCheck = persisted ?? { x: vw / 4, y: vh / 2, k: 1 };
          const nodeEl = gRef.current?.querySelector(`[data-node-id="${candidate}"]`);
          const m = nodeEl?.getAttribute("transform")?.match(/translate\(([^,]+),([^)]+)\)/);
          const offCenter =
            !m ||
            !isWithinCenterTolerance(
              { x: parseFloat(m[1]), y: parseFloat(m[2]) },
              zoomForCheck,
              { width: vw, height: vh },
              RESTORE_CENTER_TOLERANCE_RATIO,
            );
          if (offCenter) {
            takeOverCenter = candidate;
            restoreCenterAttemptedRef.current = true;
          }
        }
      }

      // After focus change, zoom to the focused node
      // （刷新恢复居中接管时跳过——选中节点优先，避免 focus 镜头覆盖它）
      if (focusNodeId && !takeOverCenter) {
        setTimeout(() => zoomToNode(focusNodeId), 50);
      }

      // Process pending search highlight (from search-while-focused scenario)
      if (!focusNodeId) {
        const pending = pendingHighlightRef.current;
        if (pending) {
          pendingHighlightRef.current = null;
          setTimeout(() => {
            zoomToNode(pending[0]);
            applyHighlight(pending);
          }, 100);
        }
      }

      // Apply initial or persisted zoom transform on first data load
      if (!initialZoomAppliedRef.current) {
        requestAnimationFrame(() => {
          if (initialZoomAppliedRef.current) return;
          const svg = svgRef.current;
          const zoom = zoomRef.current;
          if (!svg || !zoom) return;
          const width = svg.clientWidth;
          const height = svg.clientHeight;
          if (width > 0 && height > 0) {
            try {
              const persisted = readPersistedZoomTransform(scopeKey);
              if (persisted) {
                d3.select(svg).call(zoom.transform, d3.zoomIdentity.translate(persisted.x, persisted.y).scale(persisted.k));
              } else {
                d3.select(svg).call(zoom.transform, d3.zoomIdentity.translate(width / 4, height / 2).scale(1));
              }
            } catch { /* jsdom/svg env may not support viewBox.baseVal */ }
            initialZoomAppliedRef.current = true;
            // 刷新恢复居中：在初始视图落定的同一 rAF 链里执行（无额外延迟，
            // 不会漏进后续流程；选中节点优先，focus 镜头已被上文跳过）。
            // 分两层（与 Insert 流程的干扰隔离，二分实证）：
            //  - 节点已渲染 → 轻量直达 zoomToNode：零 React state 写入、零 update()、
            //    零 setTimeout，和 Insert 自身的居中路径完全同构，不会互相干扰；
            //  - 节点被折叠隐藏 → 走完整 handleResetView（展开祖先+持久化+居中），
            //    此时确实需要结构性操作。
            if (takeOverCenter && selectedNodeIdRef.current === takeOverCenter) {
              const rendered = gRef.current?.querySelector(`[data-node-id="${takeOverCenter}"]`);
              if (rendered) zoomToNode(takeOverCenter);
              else resetViewRef.current?.();
            }
          } else {
            setTimeout(() => {
              const w = svgRef.current?.clientWidth ?? 0;
              const h = svgRef.current?.clientHeight ?? 0;
              if (w > 0 && h > 0 && svgRef.current && zoomRef.current && !initialZoomAppliedRef.current) {
                try {
                  const persisted = readPersistedZoomTransform(scopeKey);
                  if (persisted) {
                    d3.select(svgRef.current).call(zoomRef.current.transform, d3.zoomIdentity.translate(persisted.x, persisted.y).scale(persisted.k));
                  } else {
                    d3.select(svgRef.current).call(zoomRef.current.transform, d3.zoomIdentity.translate(w / 4, h / 2).scale(1));
                  }
                } catch { /* jsdom/svg env may not support viewBox.baseVal */ }
                initialZoomAppliedRef.current = true;
              }
            }, 200);
          }
        });
      }

    }, [treeData, focusNodeId, zoomToNode]); // Only stable dependencies

    // Separate effect for selectedNodeId rect style update (lightweight, no full redraw)
    useEffect(() => {
      if (!gRef.current) return;
      const g = d3.select(gRef.current);
      g.selectAll<SVGGElement, d3.HierarchyNode<TreeNode>>(".node").each(function (d) {
        const sel = d3.select(this);
        const isEditSelected = effectiveEditMode && (selectedNodeIds?.has(d.data.id) ?? false);
        // Cut visual feedback: dashed border + reduced opacity
        const isCutNode = clipboard?.mode === "cut" && clipboard.nodeIds.includes(d.data.id);
        // In edit mode, selectedNodeId is not used for visual highlighting — use selectedNodeIds instead
        const isLegacySelected = !effectiveEditMode && d.data.id === selectedNodeId;
        sel.select(".node-rect")
          .attr("stroke", isEditSelected ? "#ff5252" : (isLegacySelected ? "#ff5722" : "#fff"))
          .attr("stroke-width", isEditSelected ? 3 : (isLegacySelected ? 4 : 2.5))
          .attr("stroke-dasharray", isCutNode ? "4 2" : null)
          .attr("opacity", isCutNode ? 0.5 : null);
        const { width, height } = measureNode(d.data.is_link ? `🔗 ${d.data.label}` : d.data.label);
        sel.select(".node-check")
          .style("display", isEditSelected ? "" : "none")
          .attr("cx", -width / 2 + 10)
          .attr("cy", -height / 2 + 10);

        // 💡 Guidance icon: only show when the selected node has guidance ready
        const isSelected = d.data.id === selectedNodeId;
        const hasLocalGuidance = !!(fullMapDataRef.current?.nodes[d.data.id]?.guidance?.words?.length);
        const showGuidanceIcon = isSelected
          && hasLocalGuidance
          && !effectiveEditMode
          && !readOnly
          && onGuidanceIconClickRef.current;

        // Remove existing guidance icon if node is not selected
        if (!showGuidanceIcon) {
          sel.select(".guidance-icon").remove();
          sel.select(".guidance-icon-hit").remove();
        }

        // Add guidance icon if selected and not already present
        if (showGuidanceIcon && sel.select(".guidance-icon").empty()) {
          const iconFontSize = isMobile ? 16 : 12;
          const hitRadius = isMobile ? 14 : 10;

          // Transparent hit area for click handling
          sel.append("circle")
            .attr("class", "guidance-icon-hit")
            .attr("cx", width / 2 + 6)
            .attr("cy", -height / 2 - 2)
            .attr("r", hitRadius)
            .attr("fill", "transparent")
            .attr("cursor", "pointer")
            .on("click", function (event: MouseEvent) {
              event.stopPropagation();
              // Get the bounding rect of the 💡 icon for popover positioning
              const iconEl = sel.select(".guidance-icon").node() as SVGElement | null;
              const svgEl = svgRef.current;
              if (iconEl && svgEl) {
                // Use SVG element's getBoundingClientRect for viewport coords
                const iconRect = (iconEl as SVGTextElement).getBoundingClientRect();
                onGuidanceIconClickRef.current?.(d.data.id, iconRect);
              }
            });

          // Visible 💡 emoji icon
          sel.append("text")
            .attr("class", "guidance-icon")
            .attr("x", width / 2 + 6)
            .attr("y", -height / 2 - 2)
            .attr("dy", "0.35em")
            .attr("text-anchor", "middle")
            .attr("font-size", iconFontSize)
            .style("pointer-events", "none")
            .text("\u{1F4A1}");

          sel.append("title")
            .attr("class", "guidance-icon-title")
            .text(t("map.viewGuidance"));
        }
      });
    }, [selectedNodeId, effectiveEditMode, selectedNodeIds, readOnly, isMobile, clipboard, treeData, guidanceVersion]);

    // Lightweight color scheme update — changes all scheme-driven colors without full tree redraw
    useEffect(() => {
      if (!gRef.current) return;
      const g = d3.select(gRef.current);

      // Update node fills and borders
      g.selectAll<SVGGElement, d3.HierarchyNode<TreeNode>>(".node").each(function (d) {
        const sel = d3.select(this);
        sel.select(".node-rect")
          .attr("fill", colorScheme[d.data.status as keyof typeof colorScheme] || colorScheme.unvisited)
          .attr("stroke", colorScheme.border);
        sel.select(".node-label")
          .attr("fill", colorScheme.font);
        sel.select(".expand-btn circle")
          .attr("fill", colorScheme.expandBtnBg)
          .attr("stroke", colorScheme.expandBtnBorder);
        sel.select(".expand-btn text")
          .attr("fill", colorScheme.expandBtnText);
        sel.select(".navigate-up-btn circle")
          .attr("fill", colorScheme.navBtnBg)
          .attr("stroke", colorScheme.navBtnBorder);
        sel.select(".navigate-up-btn text")
          .attr("fill", colorScheme.navBtnText);
      });

      // Update link strokes
      g.selectAll<SVGPathElement, unknown>(".link")
        .attr("stroke", colorScheme.link);

      // Update SVG background
      const svg = d3.select(svgRef.current);
      svg.select(".map-background")
        .attr("fill", colorScheme.background);
    }, [colorScheme]);

    // Keyboard shortcuts: Ctrl+X (cut), Ctrl+C (copy), Ctrl+V (paste), Ctrl+Z (undo) in edit mode
    useEffect(() => {
      if (readOnly || isMobile || !effectiveEditMode) return;

      const handler = (e: KeyboardEvent) => {
        if (!(e.ctrlKey || e.metaKey)) return;

        if (e.key === "z" || e.key === "Z") {
          e.preventDefault();
          setClipboard(null); // §5.2: undo clears clipboard
          onUndoRef.current?.();
          return;
        }

        const currentSelected = selectedNodeIdsRef.current ?? new Set<string>();
        const nodesMap = fullMapDataRef.current?.nodes ?? {};
        const { effectiveIds, implicitIds } = computeEffectiveSelection(currentSelected, nodesMap);

        if (e.key === "x" || e.key === "X") {
          e.preventDefault();
          if (effectiveIds.size === 0 || effectiveIds.has("root")) return;
          setClipboard({ mode: "cut", nodeIds: [...effectiveIds], sourceMapId: getCurrentMapId() });
          onSelectedNodesChangeRef.current?.(new Set([...effectiveIds, ...implicitIds]));
        } else if (e.key === "c" || e.key === "C") {
          e.preventDefault();
          if (effectiveIds.size === 0) return;
          setClipboard({ mode: "copy", nodeIds: [...effectiveIds], sourceMapId: getCurrentMapId() });
        } else if (e.key === "v" || e.key === "V") {
          e.preventDefault();
          // Paste needs a single target node
          const singleTarget = selectedNodeIdRef.current
            ?? (currentSelected.size === 1 ? [...currentSelected][0] : null);
          if (!singleTarget) return;
          // 键盘处理器走 ref 版门禁（与 canPasteHere 同语义，闭包 state 可能滞后一拍）。
          const cbRef = clipboardRef.current;
          const canDoPaste = cbRef && (isCrossMapPaste(cbRef, getCurrentMapId())
            ? canCrossMapPaste(singleTarget, nodesMap)
            : canPaste(singleTarget, cbRef, nodesMap));
          if (canDoPaste) {
            handlePaste(singleTarget);
          }
        }
      };

      document.addEventListener("keydown", handler);
      return () => document.removeEventListener("keydown", handler);
    }, [readOnly, isMobile, effectiveEditMode, handlePaste]);

    // Additional edit-mode keyboard shortcuts: Delete, Esc, Ctrl+A
    useEffect(() => {
      if (readOnly || isMobile || !effectiveEditMode) return;

      const handler = (e: KeyboardEvent) => {
        if (e.key === "Delete") {
          const currentSelected = selectedNodeIdsRef.current ?? new Set<string>();
          if (currentSelected.size === 0 || currentSelected.has("root")) return;
          e.preventDefault();
          onConfirmDeleteRef.current?.();
        } else if (e.key === "Escape") {
          e.preventDefault();
          setClipboard(null);
          onSelectedNodesChangeRef.current?.(new Set());
          onExitEditModeRef.current?.();
        } else if ((e.ctrlKey || e.metaKey) && (e.key === "a" || e.key === "A")) {
          // Ctrl+A in edit mode: select all visible nodes
          e.preventDefault();
          // Use ref to avoid circular dependency in useEffect deps
          handleSelectAllRef.current?.();
        }
      };

      document.addEventListener("keydown", handler);
      return () => document.removeEventListener("keydown", handler);
    }, [readOnly, isMobile, effectiveEditMode]);

    // Insert key: insert a child node under the currently-selected node and edit it inline.
    // Not gated on edit mode (inserting is a controlled write with a clear anchor), but
    // suppressed in readOnly and on mobile (no Insert key). Mirrors how setFocus /
    // exportSubtree / importSubtree work outside edit mode in the context menu.
    useEffect(() => {
      if (readOnly || isMobile) return;
      const handler = (e: KeyboardEvent) => {
        if (e.key !== "Insert") return;
        // Don't trigger while editing a node label (the inline input owns keystrokes).
        if (inlineEditRef.current) return;
        const target = selectedNodeIdRef.current;
        if (!target) return;
        e.preventDefault();
        void handleInsertChildRef.current?.(target);
      };
      document.addEventListener("keydown", handler);
      return () => document.removeEventListener("keydown", handler);
    }, [readOnly, isMobile]);

    // "F" accelerator while the context menu is open: focus the menu's node.
    // (Focus is no longer on dblclick; the right-click menu's "设为焦点 (F)" entry
    //  is the way to focus, and F is its keyboard shortcut.)
    useEffect(() => {
      if (!contextMenu) return;
      const handler = (e: KeyboardEvent) => {
        if (e.key !== "f" && e.key !== "F") return;
        e.preventDefault();
        setFocusNodeId(contextMenu.nodeId);
        setContextMenu(null);
      };
      document.addEventListener("keydown", handler);
      return () => document.removeEventListener("keydown", handler);
    }, [contextMenu]);

    // Highlight effect: debounce + viewport check + flash
    const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const debouncedHighlightRef = useRef<string[]>([]);

    useEffect(() => {
      if (!highlightNodeIds?.length) return;

      debouncedHighlightRef.current.push(...highlightNodeIds);

      if (highlightTimerRef.current) {
        clearTimeout(highlightTimerRef.current);
      }

      highlightTimerRef.current = setTimeout(() => {
        const nodesToHighlight = [...new Set(debouncedHighlightRef.current)];
        debouncedHighlightRef.current = [];

        const svg = svgRef.current;
        const g = gRef.current;
        if (!svg || !g) return;

        // Check if any highlighted node is outside the current focus subtree
        const currentFocus = focusNodeIdRef.current;
        if (currentFocus && fullMapDataRef.current) {
          const nodesMap = fullMapDataRef.current.nodes;
          const outsideFocus = nodesToHighlight.some(id => !isInFocusSubtree(id, currentFocus, nodesMap));
          if (outsideFocus) {
            // Expand ancestors of highlighted nodes in the raw tree data
            if (rootRef.current) {
              for (const nodeId of nodesToHighlight) {
                ensureNodeVisible(nodeId, rootRef.current);
              }
            }
            if (treeData) {
              setCollapsedNodeIds(extractCollapsedNodeIds(treeData));
            }
            // Clear focus so update() renders the full tree
            setFocusNodeId(null);
            // Save pending highlight; update effect will process after re-render
            pendingHighlightRef.current = nodesToHighlight;
            return;
          }
        }

        // Auto-expand collapsed parents of highlighted nodes
        if (rootRef.current && treeData) {
          for (const nodeId of nodesToHighlight) {
            ensureNodeVisible(nodeId, rootRef.current);
          }
          // Persist the expanded state so the main update effect re-renders with
          // the newly-visible nodes (collapsedNodeIds is a dependency of the
          // update effect indirectly via treeData, but calling setCollapsedNodeIds
          // triggers the React re-render that runs update() again)
          setCollapsedNodeIds(extractCollapsedNodeIds(treeData));
          // Re-run the D3 update so the newly-expanded nodes appear in the DOM
          // before we check viewport visibility and apply the highlight class
          updateFnRef.current?.();
        }

        // Check if any highlighted node is offscreen
        const svgRect = svg.getBoundingClientRect();
        let anyOffscreen = false;

        for (const nodeId of nodesToHighlight) {
          const nodeEl = g.querySelector(`[data-node-id="${nodeId}"]`);
          if (!nodeEl) continue;
          const nodeRect = nodeEl.getBoundingClientRect();
          const inViewport = (
            nodeRect.left >= svgRect.left &&
            nodeRect.right <= svgRect.right &&
            nodeRect.top >= svgRect.top &&
            nodeRect.bottom <= svgRect.bottom
          );
          if (!inViewport) {
            anyOffscreen = true;
            break;
          }
        }

        if (anyOffscreen) {
          zoomToNode(nodesToHighlight[0]);
          setTimeout(() => applyHighlight(nodesToHighlight), 550);
        } else {
          applyHighlight(nodesToHighlight);
        }
      }, 300);

      return () => {
        if (highlightTimerRef.current) {
          clearTimeout(highlightTimerRef.current);
        }
      };
    }, [highlightNodeIds, zoomToNode, treeData]);

    function applyHighlight(nodeIds: string[]) {
      const g = gRef.current;
      if (!g) return;

      for (const nodeId of nodeIds) {
        const nodeEl = g.querySelector(`[data-node-id="${nodeId}"]`);
        if (nodeEl) {
          nodeEl.classList.add("node-highlight");
        }
      }

      setTimeout(() => {
        for (const nodeId of nodeIds) {
          const nodeEl = g?.querySelector(`[data-node-id="${nodeId}"]`);
          if (nodeEl) {
            nodeEl.classList.remove("node-highlight");
          }
        }
        onHighlightConsumed?.();
      }, 1100);
    }

    function ensureNodeVisible(nodeId: string, root: d3.HierarchyNode<TreeNode>) {
      // Search the raw tree data (not D3 hierarchy) because collapsed nodes
      // are excluded from the D3 hierarchy and root.find() would miss them
      function findAndExpand(node: TreeNode): boolean {
        if (node.id === nodeId) return true;
        let found = false;
        if (node.children) {
          for (const child of node.children) {
            if (findAndExpand(child)) { found = true; break; }
          }
        }
        if (!found && node._children) {
          for (const child of node._children) {
            if (findAndExpand(child)) { found = true; break; }
          }
        }
        if (found && node._children && !node.children) {
          node.children = node._children;
          node._children = undefined;
        }
        return found;
      }
      findAndExpand(root.data);
    }

    function isInFocusSubtree(nodeId: string, focusId: string, nodesMap: Record<string, MapNodeEntry>): boolean {
      let current: string | undefined = nodeId;
      while (current) {
        if (current === focusId) return true;
        const node: MapNodeEntry | undefined = nodesMap[current];
        if (!node?.parent) return false;
        current = node.parent;
      }
      return false;
    }

    function isAncestorOf(node: d3.HierarchyNode<TreeNode>, targetId: string, root: d3.HierarchyNode<TreeNode>): boolean {
      const target = root.find((d) => d.data.id === targetId);
      if (!target) return false;
      let current = target.parent;
      while (current) {
        if (current.data.id === node.data.id) return true;
        current = current.parent;
      }
      return false;
    }

    // Rubber-band (lasso) selection state
    const rubberBandRef = useRef<{ x1: number; y1: number; x2: number; y2: number } | null>(null);
    const isDraggingRef = useRef(false);

    // computeDeletionSet: walk the tree to find all descendant IDs of selected nodes
    function computeDeletionSet(selectedIds: Set<string>): { explicitIds: string[]; cascadeIds: string[]; allIds: string[] } {
      if (!treeData) return { explicitIds: [], cascadeIds: [], allIds: [] };
      const allIds = new Set<string>();
      const walk = (node: TreeNode) => {
        if (selectedIds.has(node.id)) {
          allIds.add(node.id);
        }
        const collectDescendants = (n: TreeNode) => {
          allIds.add(n.id);
          if (n.children) for (const c of n.children) collectDescendants(c);
          if (n._children) for (const c of n._children) collectDescendants(c);
        };
        if (selectedIds.has(node.id)) {
          if (node.children) for (const c of node.children) collectDescendants(c);
          if (node._children) for (const c of node._children) collectDescendants(c);
        }
        if (node.children) for (const c of node.children) walk(c);
        if (node._children) for (const c of node._children) walk(c);
      };
      walk(treeData);
      const explicitIds = [...selectedIds].filter((id) => allIds.has(id));
      const cascadeIds = [...allIds].filter((id) => !selectedIds.has(id));
      return { explicitIds, cascadeIds, allIds: [...allIds] };
    }

    // Select all visible nodes (excluding root)
    const handleSelectAll = useCallback(() => {
      if (!treeData) return;
      const currentSize = selectedNodeIds?.size ?? 0;
      // If all visible nodes are already selected, deselect all (toggle behavior)
      let visibleCount = 0;
      const countVisible = (node: TreeNode) => {
        if (node.id !== "root") visibleCount++;
        if (node.children) for (const c of node.children) countVisible(c);
      };
      countVisible(treeData);
      if (currentSize > 0 && currentSize >= visibleCount) {
        onSelectedNodesChange?.(new Set());
        return;
      }
      const ids = new Set<string>();
      const walk = (node: TreeNode) => {
        if (node.id !== "root") ids.add(node.id);
        if (node.children) for (const c of node.children) walk(c);
      };
      walk(treeData);
      onSelectedNodesChange?.(ids);
    }, [treeData, onSelectedNodesChange, selectedNodeIds]);

    // Keep handleSelectAllRef in sync
    handleSelectAllRef.current = handleSelectAll;

    // Rubber-band mouse handlers
    useEffect(() => {
      if (!effectiveEditMode || !svgRef.current) return;
      if (isMobile) return; // Disable rubber-band on mobile — use tap-to-select instead
      const svgEl = svgRef.current;

      const onMouseDown = (e: MouseEvent) => {
        // Only start rubber-band on left click on the SVG background (not on a node)
        if (e.button !== 0) return;
        const target = e.target as SVGElement;
        if (target.closest(".node")) return; // clicked on a node, not background

        // §4.1: clicking empty area clears selection
        onSelectedNodesChangeRef.current?.(new Set());

        const svgRect = svgEl.getBoundingClientRect();
        rubberBandRef.current = {
          x1: e.clientX - svgRect.left,
          y1: e.clientY - svgRect.top,
          x2: e.clientX - svgRect.left,
          y2: e.clientY - svgRect.top,
        };
        isDraggingRef.current = true;
        // Disable zoom during drag
        const zoom = zoomRef.current;
        if (zoom) {
          try { d3.select(svgEl).on(".zoom", null); } catch { /* ignore */ }
        }
      };

      const onMouseMove = (e: MouseEvent) => {
        if (!isDraggingRef.current || !rubberBandRef.current) return;
        const svgRect = svgEl.getBoundingClientRect();
        rubberBandRef.current.x2 = e.clientX - svgRect.left;
        rubberBandRef.current.y2 = e.clientY - svgRect.top;
        // Update rubber-band visual
        const rbRect = svgEl.querySelector(".rubber-band") as SVGRectElement | null;
        if (rbRect) {
          const rb = rubberBandRef.current;
          rbRect.setAttribute("x", String(Math.min(rb.x1, rb.x2)));
          rbRect.setAttribute("y", String(Math.min(rb.y1, rb.y2)));
          rbRect.setAttribute("width", String(Math.abs(rb.x2 - rb.x1)));
          rbRect.setAttribute("height", String(Math.abs(rb.y2 - rb.y1)));
          rbRect.style.display = "";
        }
      };

      const onMouseUp = () => {
        if (!isDraggingRef.current) return;
        isDraggingRef.current = false;
        // Re-enable zoom
        const zoom = zoomRef.current;
        if (zoom) {
          try { d3.select(svgEl).call(zoom); } catch { /* ignore */ }
        }
        // Hide rubber-band
        const rbRect = svgEl.querySelector(".rubber-band") as SVGRectElement | null;
        if (rbRect) rbRect.style.display = "none";
        if (!rubberBandRef.current) return;
        // Compute selection
        const rb = rubberBandRef.current;
        const left = Math.min(rb.x1, rb.x2);
        const right = Math.max(rb.x1, rb.x2);
        const top = Math.min(rb.y1, rb.y2);
        const bottom = Math.max(rb.y1, rb.y2);
        rubberBandRef.current = null;

        const svgRect = svgEl.getBoundingClientRect();
        const currentSet = selectedNodeIdsRef.current ?? new Set<string>();
        const next = new Set(currentSet);
        const g = gRef.current;
        if (!g) return;
        const nodeEls = g.querySelectorAll(".node");
        nodeEls.forEach((nodeEl) => {
          const nodeId = nodeEl.getAttribute("data-node-id");
          if (!nodeId || nodeId === "root") return;
          const rect = nodeEl.getBoundingClientRect();
          const inBounds = rect.left >= svgRect.left + left && rect.right <= svgRect.left + right
            && rect.top >= svgRect.top + top && rect.bottom <= svgRect.top + bottom;
          if (inBounds) {
            next.has(nodeId) ? next.delete(nodeId) : next.add(nodeId);
          }
        });
        onSelectedNodesChangeRef.current?.(next);
      };

      svgEl.addEventListener("mousedown", onMouseDown);
      window.addEventListener("mousemove", onMouseMove);
      window.addEventListener("mouseup", onMouseUp);
      return () => {
        svgEl.removeEventListener("mousedown", onMouseDown);
        window.removeEventListener("mousemove", onMouseMove);
        window.removeEventListener("mouseup", onMouseUp);
      };
    }, [effectiveEditMode]);

    // Loading / error overlay
    const overlay = (!treeData || error) ? (
      <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", zIndex: 3, background: colorScheme.background }}>
        <span style={{ color: error ? "red" : "#999", padding: 20 }}>
          {error || t("map.loading")}
        </span>
      </div>
    ) : null;

    return (
      <div style={{ width: "100%", height: "100%", position: "relative" }} onContextMenu={handleBackgroundContextMenu}>
        <input
          ref={importInputRef}
          type="file"
          accept=".html,text/html"
          style={{ display: "none" }}
          data-testid="html-import-input"
          onChange={handleImportFileChange}
        />
        <style>{HIGHLIGHT_STYLE}</style>
        {readOnly && (
          <div style={{
            position: "absolute", top: 0, left: 0, right: 0,
            padding: "6px 12px",
            background: "linear-gradient(90deg, #e3f2fd, #bbdefb)",
            borderBottom: "2px solid #90caf9",
            fontSize: 12, color: "#1565c0", fontWeight: 500,
            display: "flex", alignItems: "center", justifyContent: "space-between",
            zIndex: 10,
          }}>
            <span>📄 {previewLabel ? t("map.previewLabel", { label: previewLabel }) : t("map.previewMode")}</span>
            <div style={{ display: "flex", gap: 6 }}>
              {onRevertToVersion && (
                <button onClick={onRevertToVersion} style={{
                  fontSize: 12, border: "1px solid #e65100", borderRadius: 4,
                  padding: "2px 8px", background: "#fff", color: "#e65100", cursor: "pointer",
                }}>{t("map.revertToVersion")}</button>
              )}
              {onExitPreview && (
                <button onClick={onExitPreview} style={{
                  fontSize: 12, border: "1px solid #1565c0", borderRadius: 4,
                  padding: "2px 8px", background: "#fff", color: "#1565c0", cursor: "pointer",
                }}>{t("map.exitPreview")}</button>
              )}
            </div>
          </div>
        )}
        <div style={{ position: "absolute", top: readOnly ? 42 : 10, left: 10, fontSize: 12, color: colorScheme.legendText, zIndex: 1 }}>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 4, marginRight: 12 }}>
            <span style={{ display: "inline-block", width: 14, height: 10, borderRadius: 3, backgroundColor: statusColors.unvisited }}></span> {t("map.statusUnvisited")}
          </span>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 4, marginRight: 12 }}>
            <span style={{ display: "inline-block", width: 14, height: 10, borderRadius: 3, backgroundColor: statusColors.mastered }}></span> {t("map.statusMastered")}
          </span>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
            <span style={{ display: "inline-block", width: 14, height: 10, borderRadius: 3, backgroundColor: statusColors.need_review }}></span> {t("map.statusNeedReview")}
          </span>
        </div>

        {focusNodeId && (
          <button
            onClick={() => setFocusNodeId(null)}
            style={{
              position: "absolute",
              top: readOnly ? 42 : 10,
              right: 10,
              padding: "6px 14px",
              background: "#4a90d9",
              color: "#fff",
              border: "none",
              borderRadius: 4,
              cursor: "pointer",
              fontSize: 13,
              zIndex: 2,
            }}
          >
            {t("map.resetView")}
          </button>
        )}

        {treeData && !error && (
          <button
            onClick={handleResetView}
            aria-label={t("map.centerView")}
            title={t("map.centerView")}
            style={{
              position: "absolute",
              bottom: 20,
              right: 16,
              width: 40,
              height: 40,
              borderRadius: "50%",
              background: "#fff",
              border: "1px solid #bbb",
              boxShadow: "0 2px 8px rgba(0,0,0,0.2)",
              cursor: "pointer",
              fontSize: 22,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              zIndex: 5,
              lineHeight: 1,
              color: "#555",
            }}
            onMouseEnter={(e) => { e.currentTarget.style.background = "#e3f2fd"; e.currentTarget.style.color = "#1565c0"; }}
            onMouseLeave={(e) => { e.currentTarget.style.background = "#fff"; e.currentTarget.style.color = "#555"; }}
          >
            {"◎"}
          </button>
        )}

        {contextMenu && (
          isMobile && contextMenu.isBottomSheet ? (
            /* Mobile: bottom sheet context menu */
            <div
              style={{
                position: "fixed", inset: 0, zIndex: 1100,
                background: "rgba(0,0,0,0.4)",
                display: "flex", flexDirection: "column",
                justifyContent: "flex-end",
              }}
              onClick={() => setContextMenu(null)}
            >
              <div
                style={{
                  backgroundColor: "#fff",
                  borderTopLeftRadius: 16,
                  borderTopRightRadius: 16,
                  padding: "8px 0",
                  paddingBottom: "calc(8px + env(safe-area-inset-bottom, 0px))",
                }}
                onClick={(e) => e.stopPropagation()}
              >
                {(() => {
                  const ctxNode = fullMapDataRef.current?.nodes[contextMenu.nodeId];
                  const isWrongbook = ctxNode?.node_type === "page:wrongbook";
                  if (!(ctxNode?.has_html || isWrongbook || ctxNode?.has_note)) return null;
                  return (
                    <div
                      onClick={(e) => {
                        e.stopPropagation();
                        if (onNodePageOpenRef.current && (!readOnlyRef.current || previewCommitHashRef.current)) {
                          onNodePageOpenRef.current(
                            contextMenu.nodeId,
                            ctxNode?.html_file ?? "",
                            ctxNode?.label ?? contextMenu.nodeId,
                            ctxNode?.node_type,
                            linkInfoOf(ctxNode ? { ...ctxNode, id: contextMenu.nodeId } : undefined),
                          );
                        }
                        setContextMenu(null);
                      }}
                      style={{
                        padding: "14px 20px", cursor: "pointer", fontSize: 15,
                        fontFamily: "system-ui, -apple-system, sans-serif",
                        color: "#333", textAlign: "left",
                        WebkitTapHighlightColor: "transparent",
                      }}
                    >
                      {ctxNode?.has_note ? t("note.open") : isWrongbook ? t("map.openWrongbook") : t("map.openPage")}
                    </div>
                  );
                })()}
                {(() => {
                  const ctxNode = fullMapDataRef.current?.nodes[contextMenu.nodeId];
                  if (!ctxNode?.has_note) return null;
                  return (
                    <div
                      onClick={(e) => {
                        e.stopPropagation();
                        if (onNodePageOpenRef.current && (!readOnlyRef.current || previewCommitHashRef.current)) {
                          onNodePageOpenRef.current(
                            contextMenu.nodeId,
                            ctxNode.html_file ?? "",
                            ctxNode.label ?? contextMenu.nodeId,
                            ctxNode.node_type,
                            linkInfoOf({ ...ctxNode, id: contextMenu.nodeId }),
                            undefined,
                            true,
                          );
                        }
                        setContextMenu(null);
                      }}
                      style={{
                        padding: "14px 20px", cursor: "pointer", fontSize: 15,
                        fontFamily: "system-ui, -apple-system, sans-serif",
                        color: "#333", textAlign: "left",
                        WebkitTapHighlightColor: "transparent",
                      }}
                    >
                      {t("note.openReadOnly")}
                    </div>
                  );
                })()}
                {(() => {
                  const ctxNode = fullMapDataRef.current?.nodes[contextMenu.nodeId];
                  // wrongbook 走应用内错题本 tab，无 /api/pages URL，不提供浏览器打开
                  if (!ctxNode?.has_html || !ctxNode.html_file || ctxNode.node_type === "page:wrongbook") return null;
                  return (
                    <div
                      onClick={(e) => {
                        e.stopPropagation();
                        // web 模式：当前浏览器新标签；Electron：setWindowOpenHandler 接住转
                        // shell.openExternal（系统默认浏览器）——两端统一，无需感知运行环境
                        window.open(
                          `${getDefaultBaseUrl()}/api/pages/${effectiveUserId}/${contextMenu.nodeId}/${ctxNode.html_file}`,
                          "_blank",
                          "noopener",
                        );
                        setContextMenu(null);
                      }}
                      style={{
                        padding: "14px 20px", cursor: "pointer", fontSize: 15,
                        fontFamily: "system-ui, -apple-system, sans-serif",
                        color: "#333", textAlign: "left",
                        WebkitTapHighlightColor: "transparent",
                      }}
                    >
                      {t("map.openInBrowser")}
                    </div>
                  );
                })()}
                {(() => {
                  const ctxNode = fullMapDataRef.current?.nodes[contextMenu.nodeId];
                  if (readOnly || ctxNode?.has_html || ctxNode?.node_type === "page:wrongbook" || contextMenu.nodeId === "root") return null;
                  return (
                    <div
                      onClick={(e) => {
                        e.stopPropagation();
                        pendingImportRef.current = { nodeId: contextMenu.nodeId, label: ctxNode?.label ?? contextMenu.nodeId };
                        importInputRef.current?.click();
                        setContextMenu(null);
                      }}
                      style={{
                        padding: "14px 20px", cursor: "pointer", fontSize: 15,
                        fontFamily: "system-ui, -apple-system, sans-serif",
                        color: "#333", textAlign: "left",
                        WebkitTapHighlightColor: "transparent",
                      }}
                    >
                      {t("map.importHtml")}
                    </div>
                  );
                })()}
                {!readOnly && contextMenu.nodeId !== "root" && (
                  <MarkStatusMenu
                    t={t}
                    currentStatus={fullMapDataRef.current?.nodes[contextMenu.nodeId]?.status ?? "unvisited"}
                    isMobile
                    onSelect={(status) => {
                      void handleMarkStatus(contextMenu.nodeId, status);
                    }}
                    onDismiss={() => setContextMenu(null)}
                  />
                )}
                <div
                  onClick={(e) => {
                    e.stopPropagation();
                    setFocusNodeId(contextMenu.nodeId);
                    setContextMenu(null);
                  }}
                  style={{
                    padding: "14px 20px", cursor: "pointer", fontSize: 15,
                    fontFamily: "system-ui, -apple-system, sans-serif",
                    color: "#333", textAlign: "left",
                    WebkitTapHighlightColor: "transparent",
                  }}
                >
                  {t("map.setFocus")} <span style={{ color: "#999", fontSize: 12 }}>(F)</span>
                </div>
                {!readOnly && !fullMapDataRef.current?.nodes[contextMenu.nodeId]?.is_link && (
                  <div
                    onClick={(e) => {
                      e.stopPropagation();
                      setContextMenu(null);
                      void handleInsertChildRef.current?.(contextMenu.nodeId);
                    }}
                    style={{
                      padding: "14px 20px", cursor: "pointer", fontSize: 15,
                      fontFamily: "system-ui, -apple-system, sans-serif",
                      color: "#333", textAlign: "left",
                      WebkitTapHighlightColor: "transparent",
                    }}
                  >
                    {t("map.insertChild")}
                  </div>
                )}
                {!readOnly && !fullMapDataRef.current?.nodes[contextMenu.nodeId]?.is_link && (
                  <div
                    onClick={(e) => {
                      e.stopPropagation();
                      setContextMenu(null);
                      if (effectiveEditMode) onExitEditMode?.();
                      setNoteCreateParent({
                        parentId: contextMenu.nodeId,
                        parentLabel: fullMapDataRef.current?.nodes[contextMenu.nodeId]?.label ?? contextMenu.nodeId,
                      });
                    }}
                    style={{
                      padding: "14px 20px", cursor: "pointer", fontSize: 15,
                      fontFamily: "system-ui, -apple-system, sans-serif",
                      color: "#333", textAlign: "left",
                      WebkitTapHighlightColor: "transparent",
                    }}
                  >
                    {t("note.create")}
                  </div>
                )}
                {(() => {
                  // V15: 真节点可"添加前置引用"，link 显示"跳转原文"
                  const ctxNode = fullMapDataRef.current?.nodes[contextMenu.nodeId];
                  if (readOnly || contextMenu.nodeId === "root") return null;
                  const itemStyle = {
                    padding: "14px 20px", cursor: "pointer", fontSize: 15,
                    fontFamily: "system-ui, -apple-system, sans-serif",
                    color: "#333", textAlign: "left",
                    WebkitTapHighlightColor: "transparent",
                  } as const;
                  if (ctxNode?.is_link) {
                    if (!ctxNode.link_target) return null;
                    const targetId: string = ctxNode.link_target;
                    return (
                      <div
                        onClick={(e) => {
                          e.stopPropagation();
                          setContextMenu(null);
                          if (onNodeSelectRef.current) onNodeSelectRef.current(targetId);
                        }}
                        style={itemStyle}
                      >
                        {t("map.jumpToTarget")} →
                      </div>
                    );
                  }
                  return (
                    <div
                      onClick={(e) => {
                        e.stopPropagation();
                        setContextMenu(null);
                        setLinkDialog({ parentId: contextMenu.nodeId, parentLabel: ctxNode?.label ?? contextMenu.nodeId });
                      }}
                      style={itemStyle}
                    >
                      {t("map.addPrereqLink")} 🔗
                    </div>
                  );
                })()}
                {!readOnly && effectiveEditMode && contextMenu.nodeId !== "root" && (
                  <>
                    <div
                      onClick={(e) => {
                        e.stopPropagation();
                        const effective = computeEffectiveSelection(selectedNodeIds ?? new Set(), fullMapDataRef.current?.nodes ?? {});
                        if (effective.effectiveIds.size === 0 || effective.effectiveIds.has("root")) return;
                        setClipboard({ mode: "cut", nodeIds: [...effective.effectiveIds], sourceMapId: getCurrentMapId() });
                        setContextMenu(null);
                      }}
                      style={{
                        padding: "14px 20px", cursor: "pointer", fontSize: 15,
                        fontFamily: "system-ui, -apple-system, sans-serif",
                        color: "#333", textAlign: "left",
                        WebkitTapHighlightColor: "transparent",
                      }}
                    >
                      {t("map.cut")}
                    </div>
                    <div
                      onClick={(e) => {
                        e.stopPropagation();
                        const effective = computeEffectiveSelection(selectedNodeIds ?? new Set(), fullMapDataRef.current?.nodes ?? {});
                        if (effective.effectiveIds.size === 0) return;
                        setClipboard({ mode: "copy", nodeIds: [...effective.effectiveIds], sourceMapId: getCurrentMapId() });
                        setContextMenu(null);
                      }}
                      style={{
                        padding: "14px 20px", cursor: "pointer", fontSize: 15,
                        fontFamily: "system-ui, -apple-system, sans-serif",
                        color: "#333", textAlign: "left",
                        WebkitTapHighlightColor: "transparent",
                      }}
                    >
                      {t("map.copy")}
                    </div>
                  </>
                )}
                {!readOnly && effectiveEditMode && clipboard && contextMenu.nodeId !== "root" && canPasteHere(contextMenu.nodeId, fullMapDataRef.current?.nodes ?? {}) && (
                  <div
                    onClick={(e) => {
                      e.stopPropagation();
                      handlePaste(contextMenu.nodeId);
                      setContextMenu(null);
                    }}
                    style={{
                      padding: "14px 20px", cursor: "pointer", fontSize: 15,
                      fontFamily: "system-ui, -apple-system, sans-serif",
                      color: "#333", textAlign: "left",
                      WebkitTapHighlightColor: "transparent",
                    }}
                  >
                    {t("map.paste")}
                  </div>
                )}
                {!readOnly && (
                  contextMenu.nodeId === "root" ? (
                    <div
                      onClick={(e) => {
                        e.stopPropagation();
                        onExportFullMapRef.current?.();
                        setContextMenu(null);
                      }}
                      style={{
                        padding: "14px 20px", cursor: "pointer", fontSize: 15,
                        fontFamily: "system-ui, -apple-system, sans-serif",
                        color: "#333", textAlign: "left",
                        WebkitTapHighlightColor: "transparent",
                      }}
                    >
                      {t("map.exportAll")}
                    </div>
                  ) : (
                    <div
                      onClick={(e) => {
                        e.stopPropagation();
                        onExportNodeRef.current?.(contextMenu.nodeId);
                        setContextMenu(null);
                      }}
                      style={{
                        padding: "14px 20px", cursor: "pointer", fontSize: 15,
                        fontFamily: "system-ui, -apple-system, sans-serif",
                        color: "#333", textAlign: "left",
                        WebkitTapHighlightColor: "transparent",
                      }}
                    >
                      {t("map.exportSubtree")}
                    </div>
                  )
                )}
                {!readOnly && (
                  <div
                    onClick={(e) => {
                      e.stopPropagation();
                      onImportNodeRef.current?.(contextMenu.nodeId);
                      setContextMenu(null);
                    }}
                    style={{
                      padding: "14px 20px", cursor: "pointer", fontSize: 15,
                      fontFamily: "system-ui, -apple-system, sans-serif",
                      color: "#333", textAlign: "left",
                      WebkitTapHighlightColor: "transparent",
                    }}
                  >
                    {t("map.importSubtree")}
                  </div>
                )}
                {!readOnly && onTransferToMapRef.current && (
                  <div
                    onClick={(e) => {
                      e.stopPropagation();
                      onTransferToMapRef.current?.(contextMenu.nodeId);
                      setContextMenu(null);
                    }}
                    style={{
                      padding: "14px 20px", cursor: "pointer", fontSize: 15,
                      fontFamily: "system-ui, -apple-system, sans-serif",
                      color: "#333", textAlign: "left",
                      WebkitTapHighlightColor: "transparent",
                    }}
                  >
                    {t("map.transferToMap")}
                  </div>
                )}
                <div style={{ height: 8, borderTop: "1px solid #e0e0e0", margin: "0 16px" }} />
                <div
                  onClick={() => setContextMenu(null)}
                  style={{
                    padding: "14px 20px", cursor: "pointer", fontSize: 15,
                    fontFamily: "system-ui, -apple-system, sans-serif",
                    color: "#999", textAlign: "center",
                    WebkitTapHighlightColor: "transparent",
                  }}
                >
                  {t("common.cancel")}
                </div>
              </div>
            </div>
          ) : (
            /* Desktop: positioned context menu */
            <div
              style={{
                position: "absolute",
                left: contextMenu.x,
                top: contextMenu.y,
                background: "#fff",
                border: "1px solid #ddd",
                borderRadius: 6,
                padding: "4px 0",
                boxShadow: "0 2px 8px rgba(0,0,0,0.15)",
                zIndex: 10,
              }}
            >
              {(() => {
                const ctxNode = fullMapDataRef.current?.nodes[contextMenu.nodeId];
                const isWrongbook = ctxNode?.node_type === "page:wrongbook";
                if (!(ctxNode?.has_html || isWrongbook || ctxNode?.has_note)) return null;
                return (
                  <div
                    onClick={(e) => {
                      e.stopPropagation();
                      if (onNodePageOpenRef.current && (!readOnlyRef.current || previewCommitHashRef.current)) {
                        onNodePageOpenRef.current(
                          contextMenu.nodeId,
                          ctxNode?.html_file ?? "",
                          ctxNode?.label ?? contextMenu.nodeId,
                          ctxNode?.node_type,
                          linkInfoOf(ctxNode ? { ...ctxNode, id: contextMenu.nodeId } : undefined),
                        );
                      }
                      setContextMenu(null);
                    }}
                    style={{ padding: "6px 16px", cursor: "pointer", fontSize: 13, whiteSpace: "nowrap" }}
                    onMouseEnter={(e) => (e.currentTarget.style.background = "#f0f0f0")}
                    onMouseLeave={(e) => (e.currentTarget.style.background = "")}
                  >
                    {ctxNode?.has_note ? t("note.open") : isWrongbook ? t("map.openWrongbook") : t("map.openPage")}
                  </div>
                );
              })()}
              {(() => {
                const ctxNode = fullMapDataRef.current?.nodes[contextMenu.nodeId];
                if (!ctxNode?.has_note) return null;
                return (
                  <div
                    onClick={(e) => {
                      e.stopPropagation();
                      if (onNodePageOpenRef.current && (!readOnlyRef.current || previewCommitHashRef.current)) {
                        onNodePageOpenRef.current(
                          contextMenu.nodeId,
                          ctxNode.html_file ?? "",
                          ctxNode.label ?? contextMenu.nodeId,
                          ctxNode.node_type,
                          linkInfoOf({ ...ctxNode, id: contextMenu.nodeId }),
                          undefined,
                          true,
                        );
                      }
                      setContextMenu(null);
                    }}
                    style={{ padding: "6px 16px", cursor: "pointer", fontSize: 13, whiteSpace: "nowrap" }}
                    onMouseEnter={(e) => (e.currentTarget.style.background = "#f0f0f0")}
                    onMouseLeave={(e) => (e.currentTarget.style.background = "")}
                  >
                    {t("note.openReadOnly")}
                  </div>
                );
              })()}
              {(() => {
                const ctxNode = fullMapDataRef.current?.nodes[contextMenu.nodeId];
                // wrongbook 走应用内错题本 tab，无 /api/pages URL，不提供浏览器打开
                if (!ctxNode?.has_html || !ctxNode.html_file || ctxNode.node_type === "page:wrongbook") return null;
                return (
                  <div
                    onClick={(e) => {
                      e.stopPropagation();
                      // web 模式：当前浏览器新标签；Electron：setWindowOpenHandler 接住转
                      // shell.openExternal（系统默认浏览器）——两端统一，无需感知运行环境
                      window.open(
                        `${getDefaultBaseUrl()}/api/pages/${effectiveUserId}/${contextMenu.nodeId}/${ctxNode.html_file}`,
                        "_blank",
                        "noopener",
                      );
                      setContextMenu(null);
                    }}
                    style={{ padding: "6px 16px", cursor: "pointer", fontSize: 13, whiteSpace: "nowrap" }}
                    onMouseEnter={(e) => (e.currentTarget.style.background = "#f0f0f0")}
                    onMouseLeave={(e) => (e.currentTarget.style.background = "")}
                  >
                    {t("map.openInBrowser")}
                  </div>
                );
              })()}
              {(() => {
                const ctxNode = fullMapDataRef.current?.nodes[contextMenu.nodeId];
                if (readOnly || ctxNode?.has_html || ctxNode?.node_type === "page:wrongbook" || contextMenu.nodeId === "root") return null;
                return (
                  <div
                    onClick={(e) => {
                      e.stopPropagation();
                      pendingImportRef.current = { nodeId: contextMenu.nodeId, label: ctxNode?.label ?? contextMenu.nodeId };
                      importInputRef.current?.click();
                      setContextMenu(null);
                    }}
                    style={{ padding: "6px 16px", cursor: "pointer", fontSize: 13, whiteSpace: "nowrap" }}
                    onMouseEnter={(e) => (e.currentTarget.style.background = "#f0f0f0")}
                    onMouseLeave={(e) => (e.currentTarget.style.background = "")}
                  >
                    {t("map.importHtml")}
                  </div>
                );
              })()}
              {!readOnly && contextMenu.nodeId !== "root" && (
                <MarkStatusMenu
                  t={t}
                  currentStatus={fullMapDataRef.current?.nodes[contextMenu.nodeId]?.status ?? "unvisited"}
                  isMobile={false}
                  onSelect={(status) => {
                    void handleMarkStatus(contextMenu.nodeId, status);
                  }}
                  onDismiss={() => setContextMenu(null)}
                />
              )}
              <div
                onClick={(e) => {
                  e.stopPropagation();
                  setFocusNodeId(contextMenu.nodeId);
                  setContextMenu(null);
                }}
                style={{ padding: "6px 16px", cursor: "pointer", fontSize: 13, whiteSpace: "nowrap" }}
                onMouseEnter={(e) => (e.currentTarget.style.background = "#f0f0f0")}
                onMouseLeave={(e) => (e.currentTarget.style.background = "")}
              >
                {t("map.setFocus")} <span style={{ color: "#999", fontSize: 11 }}>(F)</span>
              </div>
              {!readOnly && !fullMapDataRef.current?.nodes[contextMenu.nodeId]?.is_link && (
                <div
                  onClick={(e) => {
                    e.stopPropagation();
                    setContextMenu(null);
                    void handleInsertChildRef.current?.(contextMenu.nodeId);
                  }}
                  style={{ padding: "6px 16px", cursor: "pointer", fontSize: 13, whiteSpace: "nowrap" }}
                  onMouseEnter={(e) => (e.currentTarget.style.background = "#f0f0f0")}
                  onMouseLeave={(e) => (e.currentTarget.style.background = "")}
                >
                  {t("map.insertChild")}
                </div>
              )}
              {!readOnly && !fullMapDataRef.current?.nodes[contextMenu.nodeId]?.is_link && (
                <div
                  onClick={(e) => {
                    e.stopPropagation();
                    setContextMenu(null);
                    if (effectiveEditMode) onExitEditMode?.();
                    setNoteCreateParent({
                      parentId: contextMenu.nodeId,
                      parentLabel: fullMapDataRef.current?.nodes[contextMenu.nodeId]?.label ?? contextMenu.nodeId,
                    });
                  }}
                  style={{ padding: "6px 16px", cursor: "pointer", fontSize: 13, whiteSpace: "nowrap" }}
                  onMouseEnter={(e) => (e.currentTarget.style.background = "#f0f0f0")}
                  onMouseLeave={(e) => (e.currentTarget.style.background = "")}
                >
                  {t("note.create")}
                </div>
              )}
              {(() => {
                // V15: 真节点可"添加前置引用"，link 显示"跳转原文"（桌面端菜单）
                const ctxNode = fullMapDataRef.current?.nodes[contextMenu.nodeId];
                if (readOnly || contextMenu.nodeId === "root") return null;
                const itemStyle = {
                  padding: "6px 16px", cursor: "pointer", fontSize: 13, whiteSpace: "nowrap",
                } as const;
                const hover = {
                  onMouseEnter: (e: React.MouseEvent<HTMLDivElement>) => { e.currentTarget.style.background = "#f0f0f0"; },
                  onMouseLeave: (e: React.MouseEvent<HTMLDivElement>) => { e.currentTarget.style.background = ""; },
                };
                if (ctxNode?.is_link) {
                  if (!ctxNode.link_target) return null;
                  const targetId: string = ctxNode.link_target;
                  return (
                    <div
                      onClick={(e) => {
                        e.stopPropagation();
                        setContextMenu(null);
                        if (onNodeSelectRef.current) onNodeSelectRef.current(targetId);
                      }}
                      style={itemStyle}
                      {...hover}
                    >
                      {t("map.jumpToTarget")} →
                    </div>
                  );
                }
                return (
                  <div
                    onClick={(e) => {
                      e.stopPropagation();
                      setContextMenu(null);
                      setLinkDialog({ parentId: contextMenu.nodeId, parentLabel: ctxNode?.label ?? contextMenu.nodeId });
                    }}
                    style={itemStyle}
                    {...hover}
                  >
                    {t("map.addPrereqLink")} 🔗
                  </div>
                );
              })()}
              {!readOnly && effectiveEditMode && contextMenu.nodeId !== "root" && (
                <>
                  <div
                    onClick={(e) => {
                      e.stopPropagation();
                      const effective = computeEffectiveSelection(selectedNodeIds ?? new Set(), fullMapDataRef.current?.nodes ?? {});
                      if (effective.effectiveIds.size === 0 || effective.effectiveIds.has("root")) return;
                      setClipboard({ mode: "cut", nodeIds: [...effective.effectiveIds], sourceMapId: getCurrentMapId() });
                      setContextMenu(null);
                    }}
                    style={{ padding: "6px 16px", cursor: "pointer", fontSize: 13, whiteSpace: "nowrap" }}
                    onMouseEnter={(e) => (e.currentTarget.style.background = "#f0f0f0")}
                    onMouseLeave={(e) => (e.currentTarget.style.background = "")}
                  >
                    {t("map.cut")}
                  </div>
                  <div
                    onClick={(e) => {
                      e.stopPropagation();
                      const effective = computeEffectiveSelection(selectedNodeIds ?? new Set(), fullMapDataRef.current?.nodes ?? {});
                      if (effective.effectiveIds.size === 0) return;
                      setClipboard({ mode: "copy", nodeIds: [...effective.effectiveIds], sourceMapId: getCurrentMapId() });
                      setContextMenu(null);
                    }}
                    style={{ padding: "6px 16px", cursor: "pointer", fontSize: 13, whiteSpace: "nowrap" }}
                    onMouseEnter={(e) => (e.currentTarget.style.background = "#f0f0f0")}
                    onMouseLeave={(e) => (e.currentTarget.style.background = "")}
                  >
                    {t("map.copy")}
                  </div>
                </>
              )}
              {!readOnly && effectiveEditMode && clipboard && contextMenu.nodeId !== "root" && canPaste(contextMenu.nodeId, clipboard, fullMapDataRef.current?.nodes ?? {}) && (
                <div
                  onClick={(e) => {
                    e.stopPropagation();
                    handlePaste(contextMenu.nodeId);
                    setContextMenu(null);
                  }}
                  style={{ padding: "6px 16px", cursor: "pointer", fontSize: 13, whiteSpace: "nowrap" }}
                  onMouseEnter={(e) => (e.currentTarget.style.background = "#f0f0f0")}
                  onMouseLeave={(e) => (e.currentTarget.style.background = "")}
                >
                  {t("map.paste")}
                </div>
              )}
              {!readOnly && (
                contextMenu.nodeId === "root" ? (
                  <div
                    onClick={(e) => {
                      e.stopPropagation();
                      onExportFullMapRef.current?.();
                      setContextMenu(null);
                    }}
                    style={{ padding: "6px 16px", cursor: "pointer", fontSize: 13, whiteSpace: "nowrap" }}
                    onMouseEnter={(e) => (e.currentTarget.style.background = "#f0f0f0")}
                    onMouseLeave={(e) => (e.currentTarget.style.background = "")}
                  >
                    {t("map.exportAll")}
                  </div>
                ) : (
                  <div
                    onClick={(e) => {
                      e.stopPropagation();
                      onExportNodeRef.current?.(contextMenu.nodeId);
                      setContextMenu(null);
                    }}
                    style={{ padding: "6px 16px", cursor: "pointer", fontSize: 13, whiteSpace: "nowrap" }}
                    onMouseEnter={(e) => (e.currentTarget.style.background = "#f0f0f0")}
                    onMouseLeave={(e) => (e.currentTarget.style.background = "")}
                  >
                    {t("map.exportSubtree")}
                  </div>
                )
              )}
              {!readOnly && (
                <div
                  onClick={(e) => {
                    e.stopPropagation();
                    onImportNodeRef.current?.(contextMenu.nodeId);
                    setContextMenu(null);
                  }}
                  style={{ padding: "6px 16px", cursor: "pointer", fontSize: 13, whiteSpace: "nowrap" }}
                  onMouseEnter={(e) => (e.currentTarget.style.background = "#f0f0f0")}
                  onMouseLeave={(e) => (e.currentTarget.style.background = "")}
                >
                  {t("map.importSubtree")}
                </div>
              )}
              {!readOnly && onTransferToMapRef.current && (
                <div
                  onClick={(e) => {
                    e.stopPropagation();
                    onTransferToMapRef.current?.(contextMenu.nodeId);
                    setContextMenu(null);
                  }}
                  style={{ padding: "6px 16px", cursor: "pointer", fontSize: 13, whiteSpace: "nowrap" }}
                  onMouseEnter={(e) => (e.currentTarget.style.background = "#f0f0f0")}
                  onMouseLeave={(e) => (e.currentTarget.style.background = "")}
                >
                  {t("map.transferToMap")}
                </div>
              )}
            </div>
          )
        )}

        {bgContextMenu && onBackgroundRefresh && (
          <div
            style={{
              position: "absolute",
              left: bgContextMenu.x,
              top: bgContextMenu.y,
              background: "#fff",
              border: "1px solid #e0e0e0",
              borderRadius: 6,
              boxShadow: "0 2px 8px rgba(0,0,0,0.15)",
              zIndex: 20,
              minWidth: 120,
              overflow: "hidden",
            }}
          >
            <div
              onClick={(e) => {
                e.stopPropagation();
                setBgContextMenu(null);
                onBackgroundRefresh();
              }}
              style={{ padding: "6px 16px", cursor: "pointer", fontSize: 13, whiteSpace: "nowrap" }}
              onMouseEnter={(e) => (e.currentTarget.style.background = "#f0f0f0")}
              onMouseLeave={(e) => (e.currentTarget.style.background = "")}
            >
              🔄 {t("map.refreshMap")}
            </div>
          </div>
        )}

        <svg ref={svgRef} style={{ width: "100%", height: "100%" }}>
          <rect
            className="map-background"
            x={0} y={0} width="100%" height="100%"
            fill={colorScheme.background}
            style={{ pointerEvents: "none" }}
          />
          <rect
            className="rubber-band"
            x={0} y={0} width={0} height={0}
            fill="rgba(74,144,217,0.1)"
            stroke="#4a90d9"
            strokeWidth={1}
            strokeDasharray="4 2"
            style={{ display: "none", pointerEvents: "none" }}
          />
        </svg>
        {overlay}

        {/* Edit mode toolbar */}
        {effectiveEditMode && (
          <div style={{
            position: "absolute", top: 36, left: "50%", transform: "translateX(-50%)",
            display: "flex", alignItems: "center", gap: 6,
            background: "#fff", border: "1px solid #e0e0e0", borderRadius: 6,
            padding: "6px 12px", boxShadow: "0 2px 8px rgba(0,0,0,0.1)",
            zIndex: 5, fontSize: 13,
          }}>
            <span style={{ color: "#d32f2f", fontWeight: 600 }}>
              {t("map.selectedNodes", { count: selectedNodeIds?.size ?? 0 })}
            </span>
            <span style={{ width: 1, height: 20, background: "#e0e0e0" }} />
            <button
              onClick={onUndo}
              disabled={!onUndo}
              style={{
                padding: "4px 8px", border: "1px solid #ddd", borderRadius: 4,
                background: "#fff", cursor: onUndo ? "pointer" : "not-allowed",
                fontSize: 12, opacity: onUndo ? 1 : 0.5,
              }}
            >
              {t("map.undo")}↩
            </button>
            <span style={{ width: 1, height: 20, background: "#e0e0e0" }} />
            {(() => {
              const nodesMap = fullMapDataRef.current?.nodes ?? {};
              const { effectiveIds, implicitIds } = computeEffectiveSelection(selectedNodeIds ?? new Set(), nodesMap);
              const canCut = effectiveIds.size > 0 && !effectiveIds.has("root");
              const canCopy = effectiveIds.size > 0;
              const singleTarget = selectedNodeId ?? (selectedNodeIds?.size === 1 ? [...selectedNodeIds][0] : null);
              const canPasteAction = clipboard !== null && singleTarget !== null && canPasteHere(singleTarget, nodesMap);
              return (
                <>
                  <button
                    onClick={() => {
                      if (!canCut) return;
                      setClipboard({ mode: "cut", nodeIds: [...effectiveIds], sourceMapId: getCurrentMapId() });
                      onSelectedNodesChange?.(new Set([...effectiveIds, ...implicitIds]));
                    }}
                    disabled={!canCut}
                    style={{
                      padding: "4px 8px", border: "1px solid #ddd", borderRadius: 4,
                      background: "#fff", cursor: canCut ? "pointer" : "not-allowed",
                      fontSize: 12, opacity: canCut ? 1 : 0.5,
                    }}
                  >
                    {t("map.cut")}✂
                  </button>
                  <button
                    onClick={() => {
                      if (!canCopy) return;
                      setClipboard({ mode: "copy", nodeIds: [...effectiveIds], sourceMapId: getCurrentMapId() });
                    }}
                    disabled={!canCopy}
                    style={{
                      padding: "4px 8px", border: "1px solid #ddd", borderRadius: 4,
                      background: "#fff", cursor: canCopy ? "pointer" : "not-allowed",
                      fontSize: 12, opacity: canCopy ? 1 : 0.5,
                    }}
                  >
                    {t("map.copy")}📋
                  </button>
                  <button
                    onClick={() => {
                      if (!canPasteAction || !singleTarget) return;
                      handlePaste(singleTarget);
                    }}
                    disabled={!canPasteAction}
                    style={{
                      padding: "4px 8px", border: "1px solid #ddd", borderRadius: 4,
                      background: "#fff", cursor: canPasteAction ? "pointer" : "not-allowed",
                      fontSize: 12, opacity: canPasteAction ? 1 : 0.5,
                    }}
                  >
                    {t("map.paste")}📌
                  </button>
                </>
              );
            })()}
            <span style={{ width: 1, height: 20, background: "#e0e0e0" }} />
            <button onClick={handleSelectAll} style={{
              padding: "4px 8px", border: "1px solid #ddd", borderRadius: 4,
              background: "#fff", cursor: "pointer", fontSize: 12,
            }}>
              {(selectedNodeIds?.size ?? 0) > 0 ? t("map.deselectAll") : t("map.selectAll")}
            </button>
            <button onClick={() => onSelectedNodesChange?.(new Set())} disabled={(selectedNodeIds?.size ?? 0) === 0} style={{
              padding: "4px 8px", border: "1px solid #ddd", borderRadius: 4,
              background: "#fff", cursor: (selectedNodeIds?.size ?? 0) === 0 ? "not-allowed" : "pointer",
              fontSize: 12, opacity: (selectedNodeIds?.size ?? 0) === 0 ? 0.5 : 1,
            }}>
              {t("map.clear")}
            </button>
            <span style={{ width: 1, height: 20, background: "#e0e0e0" }} />
            <button
              onClick={() => {
                if (!onConfirmDeleteRef.current || (selectedNodeIds?.size ?? 0) === 0 || (selectedNodeIds?.has("root") ?? false)) return;
                onConfirmDeleteRef.current();
              }}
              disabled={(selectedNodeIds?.size ?? 0) === 0 || (selectedNodeIds?.has("root") ?? false)}
              style={{
                padding: "4px 8px", border: "none", borderRadius: 4,
                background: ((selectedNodeIds?.size ?? 0) === 0 || (selectedNodeIds?.has("root") ?? false)) ? "#ccc" : "#d32f2f",
                color: "#fff", cursor: ((selectedNodeIds?.size ?? 0) === 0 || (selectedNodeIds?.has("root") ?? false)) ? "not-allowed" : "pointer",
                fontSize: 12, fontWeight: 600,
              }}
            >
              {t("map.confirmDelete")}🗑
            </button>
            <span style={{ width: 1, height: 20, background: "#e0e0e0" }} />
            <button onClick={() => {
              // V1 跨图剪贴板退出编辑后仍保留（存 sessionStorage），
              // 切图重载后恢复，免切图确认框；V0/无来源时沿旧行为全清。
              if (clipboardRef.current?.sourceMapId) suppressPersistRef.current = true;
              setClipboard(null);
              onExitEditMode?.();
            }} style={{
              padding: "4px 8px", border: "1px solid #ddd", borderRadius: 4,
              background: "#fff", cursor: "pointer", fontSize: 12,
            }}>
              {t("map.exitEditMode")}
            </button>
          </div>
        )}
        {htmlImport && (
          <HtmlImportDialog
            open={!!htmlImport}
            nodeLabel={htmlImport.label}
            fileName={htmlImport.fileName}
            fileSize={htmlImport.size}
            content={htmlImport.content}
            onClose={() => setHtmlImport(null)}
            onConfirm={handleImportConfirm}
          />
        )}
        {linkDialog && (
          <LinkCreateDialog
            userId={effectiveUserId}
            parentId={linkDialog.parentId}
            parentLabel={linkDialog.parentLabel}
            nodes={fullMapDataRef.current?.nodes ?? {}}
            onClose={() => setLinkDialog(null)}
            onCreated={() => {
              setLinkDialog(null);
              void loadData();
            }}
          />
        )}
        {noteCreateParent && (
          <NoteCreateDialog
            scope={{ userId: effectiveUserId, mapId: getCurrentMapId() ?? null }}
            parentId={noteCreateParent.parentId}
            parentLabel={noteCreateParent.parentLabel}
            onCreated={(result) => {
              void handleNoteCreated(noteCreateParent.parentId, result);
            }}
            onCancel={() => setNoteCreateParent(null)}
          />
        )}
        {importToast && (
          <div
            data-testid="html-import-toast"
            style={{
              position: "fixed",
              bottom: 24,
              left: "50%",
              transform: "translateX(-50%)",
              background: "#323232",
              color: "#fff",
              padding: "8px 16px",
              borderRadius: 20,
              fontSize: 13,
              zIndex: 1300,
              boxShadow: "0 2px 8px rgba(0,0,0,0.22)",
              maxWidth: "80vw",
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
          >
            {importToast}
          </div>
        )}
      </div>
    );
  }
);
