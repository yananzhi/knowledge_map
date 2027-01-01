import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  apiAdvanceLearningPlan,
  apiExportLearningPlan,
  apiGetLearningPlan,
  apiListLearningPlans,
  apiPreviewLearningPlanExport,
} from "../../services/api/index.js";
import { getUserId } from "../../services/config.js";
import { useIsMobile } from "../../contexts/DeviceContext.js";
import { PinButton } from "../Layout/PinButton.js";
import { ExportPreviewDialog } from "../ExportPreviewDialog/ExportPreviewDialog.js";
import { alertDialog } from "../AppDialog/index.js";
import type {
  AdvanceAction,
  LearningConceptEntry,
  LearningPlan,
  LearningPlanStatus,
  LearningPlanSummary,
  PlanPrerequisite,
  PlanApplication,
  PlanExtension,
  ShareExportPreview,
} from "@knowledge-world/shared";
import { safeFilenameSegment } from "@knowledge-world/shared";

interface LearningPlanPanelProps {
  open: boolean;
  onClose: () => void;
  pinned?: boolean;
  onPinnedChange?: (v: boolean) => void;
  /** 跳转到地图节点（聚焦高亮 + 打开页面），由 Layout 层注入；缺省时不渲染直链按钮 */
  onNavigateToNode?: (nodeId: string) => void;
  /** 地图版本（Layout.mapRefreshKey）：节点增删后详情重拉，死链自动消失 */
  mapVersion?: number;
}

interface ConceptRow {
  entry: LearningConceptEntry;
  depth: number;
}

/** concepts 按 parent_id DFS 排序（父前子后 + 深度缩进）；orphan（parent 指向不存在 id）兜底为 root；成环漏网节点追加在末尾不丢弃；重复 id 只保留首个（与后端 orderConceptsDfs 同语义，导出顺序才对得上）。
 * 显式栈迭代（不用递归：极深 parent 链会 RangeError 爆栈，后端同注释）。 */
export function orderConcepts(concepts: LearningConceptEntry[]): ConceptRow[] {
  const byId = new Map<string, LearningConceptEntry>();
  for (const c of concepts) {
    if (!byId.has(c.id)) byId.set(c.id, c);
  }
  const childrenOf = new Map<string | null, LearningConceptEntry[]>();
  for (const c of byId.values()) {
    const parentKey = c.parent_id != null && byId.has(c.parent_id) ? c.parent_id : null;
    const list = childrenOf.get(parentKey);
    if (list) list.push(c);
    else childrenOf.set(parentKey, [c]);
  }
  const out: ConceptRow[] = [];
  const visited = new Set<string>();
  // roots 逆序入栈 ⇒ 出栈仍按原顺序；children 逆序入栈 ⇒ 先序父→子树→下一兄弟
  const stack: Array<{ entry: LearningConceptEntry; depth: number }> =
    [...(childrenOf.get(null) ?? [])].reverse().map((entry) => ({ entry, depth: 0 }));
  while (stack.length > 0) {
    const { entry, depth } = stack.pop()!;
    if (visited.has(entry.id)) continue;
    visited.add(entry.id);
    out.push({ entry, depth });
    const children = childrenOf.get(entry.id);
    if (children) {
      for (let i = children.length - 1; i >= 0; i--) stack.push({ entry: children[i]!, depth: depth + 1 });
    }
  }
  for (const c of byId.values()) {
    if (visited.has(c.id)) continue;
    visited.add(c.id);
    out.push({ entry: c, depth: 0 });
  }
  return out;
}

const STATUS_COLORS: Record<LearningPlanStatus, string> = {
  probing: "#7b1fa2",
  planning: "#7b1fa2",
  active: "#2e7d32",
  paused: "#f9a825",
  completed: "#455a64",
  abandoned: "#999",
};

/** 条目级状态（prerequisite/concept/task/application/overview 共用的 pending/active/done/skipped） */
type ItemStatus = "pending" | "active" | "done" | "skipped";

const ITEM_STATUS_COLORS: Record<ItemStatus, string> = {
  pending: "#777",
  active: "#1976d2",
  done: "#2e7d32",
  skipped: "#999",
};

/**
 * LearningPlanPanel —— 学习计划面板（09 增量 6，05 §1）。
 *
 * 打开时拉取进行中计划摘要列表，默认展开最近更新的 plan；每次展开都重新 fetch 详情
 * （新鲜度优先：agent 可能在任意时刻通过工具推进同一计划）。
 * 操作全部走 apiAdvanceLearningPlan；成功后刷新该详情与列表摘要。
 */
export function LearningPlanPanel({ open, onClose, pinned, onPinnedChange, onNavigateToNode, mapVersion }: LearningPlanPanelProps) {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const [summaries, setSummaries] = useState<LearningPlanSummary[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [expandedId, setExpandedIdState] = useState<string | null>(null);
  /** expandedId 的同步镜像：handleAdvance 的 await 续体里读 state 是 stale closure，读 ref 才是当前值 */
  const expandedIdRef = useRef<string | null>(null);
  const [detail, setDetail] = useState<LearningPlan | null>(null);
  const [detailError, setDetailError] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmingAbandon, setConfirmingAbandon] = useState(false);
  const [advancing, setAdvancing] = useState(false);
  /** 当前展开「更多」菜单的计划 id（同一时刻只允许一张卡开菜单） */
  const [menuOpenId, setMenuOpenId] = useState<string | null>(null);
  /** 正在导出的计划 id：非 null 时菜单项禁用，防重复点击 */
  const [exportingId, setExportingId] = useState<string | null>(null);
  const [planExportPreview, setPlanExportPreview] = useState<{
    readonly planId: string;
    readonly withPages: boolean;
    readonly preview: ShareExportPreview;
  } | null>(null);
  const [planPreviewExporting, setPlanPreviewExporting] = useState(false);

  const setExpandedId = useCallback((id: string | null): void => {
    expandedIdRef.current = id;
    setExpandedIdState(id);
  }, []);

  const loadSummaries = useCallback(async (selectFirst: boolean): Promise<void> => {
    try {
      const list = await apiListLearningPlans(getUserId());
      setSummaries(list);
      setLoadError(false);
      if (selectFirst && list.length > 0) {
        const latest = list.reduce((a, b) => (b.updated_at > a.updated_at ? b : a));
        setExpandedId(latest.id);
      }
    } catch {
      setSummaries([]);
      setLoadError(true);
    }
  }, [setExpandedId]);

  useEffect(() => {
    if (!open) return;
    setSummaries(null);
    setExpandedId(null);
    setDetail(null);
    setActionError(null);
    setConfirmingAbandon(false);
    setMenuOpenId(null);
    void loadSummaries(true);
  }, [open, loadSummaries, setExpandedId]);

  useEffect(() => {
    if (!open || !expandedId) return;
    let cancelled = false;
    setDetail(null);
    setDetailError(false);
    apiGetLearningPlan(getUserId(), expandedId)
      .then((p) => {
        // 防御 ?? null：API 异常返回 undefined 时若直接 setDetail(undefined)，
        // 会绕过下方 detail !== null 渲染守卫（undefined !== null 为 true），
        // 随后 detail.status 抛 TypeError（smoke 重负载下偶发 uncaught exception）。
        if (!cancelled) setDetail(p ?? null);
      })
      .catch(() => {
        if (!cancelled) setDetailError(true);
      });
    return () => {
      cancelled = true;
    };
    // mapVersion：地图增删后重拉详情，死链自动消失（平时保持新鲜度优先语义）
  }, [open, expandedId, mapVersion]);

  const handleAdvance = async (planId: string, action: AdvanceAction): Promise<void> => {
    setAdvancing(true);
    setActionError(null);
    try {
      await apiAdvanceLearningPlan(getUserId(), planId, action);
      // 刷新详情与列表摘要（列表状态可能变化：如 pause/resume/start/自动 completed）
      await loadSummaries(false);
      // 读 ref 而非 stale 的 state closure：await 期间用户可能已切换/收起卡片
      if (expandedIdRef.current === planId) {
        try {
          const fresh = await apiGetLearningPlan(getUserId(), planId);
          if (expandedIdRef.current !== planId) return;
          setDetail(fresh ?? null);
          setDetailError(false);
        } catch {
          if (expandedIdRef.current === planId) setDetailError(true);
        }
      }
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setAdvancing(false);
    }
  };

  /**
   * 点菜单外部关闭。用 document 级 mousedown + `closest(".plan-card-menu")` 判断落点，
   * 与 GuidancePopover 同款做法（卡片列表里有多张卡，用单例 ref 表达不了"点到哪张卡外面"）。
   */
  useEffect(() => {
    if (menuOpenId === null) return;
    const onOutside = (e: MouseEvent | TouchEvent): void => {
      const target = e.target as HTMLElement | null;
      if (!target || typeof target.closest !== "function" || !target.closest(".plan-card-menu")) {
        setMenuOpenId(null);
      }
    };
    document.addEventListener("mousedown", onOutside);
    document.addEventListener("touchstart", onOutside);
    return () => {
      document.removeEventListener("mousedown", onOutside);
      document.removeEventListener("touchstart", onOutside);
    };
  }, [menuOpenId]);

  /**
   * 导出计划：blob URL → 野 `a` 标签 → click → 立即 revoke，
   * 成功无打扰（降级/死链除外，见下），失败弹既有 `layout.exportFailed`（不新增文案 key）。
   * 文件名优先用服务端实际名（降级后内容是纯计划包，不能再叫 with-pages），
   * 旧传输无响应头时回退按请求参数拼。导出期间菜单保持打开但禁用，避免连点重复请求。
   */
  const handleExportPlan = async (planId: string, withPages: boolean): Promise<void> => {
    if (exportingId !== null) return;
    setExportingId(planId);
    try {
      if (typeof apiPreviewLearningPlanExport === "function") {
        const preview = await apiPreviewLearningPlanExport(getUserId(), planId, withPages);
        setPlanExportPreview({ planId, withPages, preview });
        return;
      }
      const result = await apiExportLearningPlan(getUserId(), planId, withPages);
      const url = URL.createObjectURL(result.blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = result.filename
        ?? (withPages ? `${safeFilenameSegment(planId)}-plan-with-pages.zip` : `${safeFilenameSegment(planId)}-plan.zip`);
      a.click();
      URL.revokeObjectURL(url);
      if (result.note) {
        void alertDialog({ title: t("appDialog.noticeTitle"), message: t("learningPlans.exportDegraded"), tone: "warning" });
      } else if (result.deadLinks > 0) {
        void alertDialog({
          title: t("appDialog.noticeTitle"),
          message: t("learningPlans.exportPartialDead", { count: result.deadLinks }),
          tone: "warning",
        });
      }
    } catch (err) {
      void alertDialog({
        title: t("appDialog.noticeTitle"),
        message: t("layout.exportFailed", { error: err instanceof Error ? err.message : String(err) }),
        tone: "danger",
      });
    } finally {
      setExportingId(null);
      // 只关「正在导出的那张卡」的菜单：导出期间用户可能已打开别的卡菜单，不能顺手关掉
      setMenuOpenId((cur) => (cur === planId ? null : cur));
    }
  };

  const handleConfirmPlanExport = async (): Promise<void> => {
    if (!planExportPreview || planPreviewExporting) return;
    const { planId, withPages, preview } = planExportPreview;
    setPlanPreviewExporting(true);
    try {
      const result = await apiExportLearningPlan(
        getUserId(),
        planId,
        withPages,
        undefined,
        preview.package_digest,
      );
      const url = URL.createObjectURL(result.blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = result.filename
        ?? (withPages ? `${safeFilenameSegment(planId)}-plan-with-pages.zip` : `${safeFilenameSegment(planId)}-plan.zip`);
      a.click();
      URL.revokeObjectURL(url);
      setPlanExportPreview(null);
      if (result.note) {
        void alertDialog({ title: t("appDialog.noticeTitle"), message: t("learningPlans.exportDegraded"), tone: "warning" });
      } else if (result.deadLinks > 0) {
        void alertDialog({
          title: t("appDialog.noticeTitle"),
          message: t("learningPlans.exportPartialDead", { count: result.deadLinks }),
          tone: "warning",
        });
      }
    } catch (err) {
      void alertDialog({
        title: t("appDialog.noticeTitle"),
        message: t("layout.exportFailed", { error: err instanceof Error ? err.message : String(err) }),
        tone: "danger",
      });
    } finally {
      setPlanPreviewExporting(false);
    }
  };

  const statusBadge = (status: string): React.ReactNode => (
    <span
      style={{
        marginLeft: 6, fontSize: 11, color: STATUS_COLORS[status as LearningPlanStatus] ?? "#999",
        border: `1px solid ${STATUS_COLORS[status as LearningPlanStatus] ?? "#999"}`,
        borderRadius: 3, padding: "0 4px",
      }}
    >
      {t(`learningPlans.status.${status}`, { defaultValue: status })}
    </span>
  );

  /** 条目级状态徽章（pending/active/done/skipped）——与计划级 status 枚举分开翻译 */
  const itemStatusBadge = (status: string): React.ReactNode => (
    <span
      style={{
        marginLeft: 6, fontSize: 11, color: ITEM_STATUS_COLORS[status as ItemStatus] ?? "#999",
        border: `1px solid ${ITEM_STATUS_COLORS[status as ItemStatus] ?? "#999"}`,
        borderRadius: 3, padding: "0 4px",
      }}
    >
      {t(`learningPlans.itemStatus.${status}`, { defaultValue: status })}
    </span>
  );

  /** 地图直链按钮：有 node_id 且注入了导航回调时渲染，点击聚焦地图节点并打开页面 */
  const gotoLink = (nodeId: string | undefined, testId: string): React.ReactNode => {
    if (!nodeId || !onNavigateToNode) return null;
    const target = nodeId;
    return (
      <button
        data-testid={testId}
        onClick={(e) => { e.stopPropagation(); onNavigateToNode(target); }}
        title={nodeId}
        style={{
          fontSize: 11, border: "1px solid #2e7d32", color: "#2e7d32",
          background: "#fff", borderRadius: 4, padding: "1px 6px", cursor: "pointer", minHeight: 22,
        }}
      >
        {t("learningPlans.action.gotoMap", { defaultValue: "📍地图" })}
      </button>
    );
  };

  const actionButton = (label: string, onClick: () => void, danger = false): React.ReactNode => (
    <button
      onClick={onClick}
      disabled={advancing}
      style={{
        fontSize: 11, border: `1px solid ${danger ? "#d32f2f" : "#1976d2"}`, color: danger ? "#d32f2f" : "#1976d2",
        background: "#fff", borderRadius: 4, padding: "1px 6px", cursor: advancing ? "wait" : "pointer", minHeight: 22,
      }}
    >
      {label}
    </button>
  );

  /** 「更多」菜单项：导出进行中禁用（防连点重复请求），点击不冒泡到卡片 */
  const menuItem = (testId: string, label: string, onClick: () => void): React.ReactNode => (
    <button
      type="button"
      role="menuitem"
      data-testid={testId}
      disabled={exportingId !== null}
      onClick={(e) => { e.stopPropagation(); onClick(); }}
      style={{
        fontSize: 12, textAlign: "left", border: "none", background: "transparent",
        padding: "6px 10px", minHeight: 30, whiteSpace: "nowrap", color: "#333",
        cursor: exportingId !== null ? "wait" : "pointer",
      }}
    >
      {label}
    </button>
  );

  const isTerminal = detail?.status === "completed" || detail?.status === "abandoned";
  const planInProgress = detail !== null && !isTerminal;
  /** 预构建进行中：无直链条目占位「生成中」（前置诊断卷不进批量，不占位） */
  const prebuilding = detail?.prebuild?.status === "running";

  const generatingBadge = (testId: string): React.ReactNode => {
    if (!prebuilding) return null;
    return (
      <span
        data-testid={testId}
        style={{
          marginLeft: 6, fontSize: 11, color: "#666",
          border: "1px dashed #999", borderRadius: 3, padding: "0 4px",
        }}
      >
        {t("learningPlans.status.generating", { defaultValue: "生成中" })}
      </span>
    );
  };

  const renderPrerequisite = (planId: string, pre: PlanPrerequisite): React.ReactNode => {
    const isNext = summaries?.find((s) => s.id === expandedId)?.next?.ref === pre.id;
    return (
      <div key={pre.id} data-testid={`prereq-${pre.id}`} style={{ padding: "3px 0", ...(isNext ? { background: "#e8f0fe", borderRadius: 4 } : {}) }}>
        <span style={{ fontSize: 13, color: "#333" }}>{pre.concept}</span>
        {itemStatusBadge(pre.status)}
        {gotoLink(pre.node_id, `plan-goto-prereq-${pre.id}`)}
        {planInProgress && (pre.status === "pending" || pre.status === "active") && (
          <>
            {actionButton(t("learningPlans.action.prereqDone"), () =>
              void handleAdvance(planId, { type: "set_prerequisite_status", prerequisite_id: pre.id, status: "done" }))}
            {actionButton(t("learningPlans.action.skip"), () =>
              void handleAdvance(planId, { type: "set_prerequisite_status", prerequisite_id: pre.id, status: "skipped" }), true)}
          </>
        )}
      </div>
    );
  };

  const renderTaskChip = (planId: string, conceptId: string, taskType: string, status: string, taskIndex: number, taskNodeId?: string): React.ReactNode => (
    <span key={`${conceptId}-${taskIndex}`} style={{ display: "inline-flex", alignItems: "center", gap: 4, marginRight: 10 }}>
      <span style={{ fontSize: 12, color: status === "done" ? "#2e7d32" : status === "skipped" ? "#999" : "#555" }}>
        {t(`learningPlans.taskType.${taskType}`, { defaultValue: taskType })}
        {itemStatusBadge(status)}
      </span>
      {gotoLink(taskNodeId, `plan-goto-task-${conceptId}-${taskIndex}`)}
      {!taskNodeId && generatingBadge(`plan-generating-task-${conceptId}-${taskIndex}`)}
      {planInProgress && status === "pending" &&
        actionButton(t("learningPlans.action.taskDone"), () =>
          void handleAdvance(planId, { type: "task_done", concept_id: conceptId }))}
    </span>
  );

  const renderApplication = (planId: string, app: PlanApplication): React.ReactNode => (
    <div key={app.id} data-testid={`application-${app.id}`} style={{ padding: "3px 0" }}>
      <span style={{ fontSize: 13, color: "#333" }}>{app.title}</span>
      {itemStatusBadge(app.status)}
      {gotoLink(app.node_id, `plan-goto-application-${app.id}`)}
      {!app.node_id && generatingBadge(`plan-generating-application-${app.id}`)}
      {planInProgress && app.status === "pending" && (
        <>
          {actionButton(t("learningPlans.action.done"), () =>
            void handleAdvance(planId, { type: "set_application_status", application_id: app.id, status: "done" }))}
          {actionButton(t("learningPlans.action.skip"), () =>
            void handleAdvance(planId, { type: "set_application_status", application_id: app.id, status: "skipped" }), true)}
        </>
      )}
    </div>
  );

  const renderExtension = (planId: string, ext: PlanExtension, isNext: boolean): React.ReactNode => (
    <div key={ext.id} data-testid={`extension-${ext.id}`} style={{ padding: "3px 0", ...(isNext ? { background: "#e8f0fe", borderRadius: 4 } : {}) }}>
      <div>
        <span style={{ fontSize: 13, color: "#333" }}>{ext.title}</span>
        <span style={{ marginLeft: 6, fontSize: 11, color: "#5d4037", border: "1px solid #a1887f", borderRadius: 3, padding: "0 4px" }}>
          {t(`learningPlans.kind.${ext.kind}`, { defaultValue: ext.kind })}
        </span>
        {itemStatusBadge(ext.status)}
        {gotoLink(ext.node_id, `plan-goto-extension-${ext.id}`)}
        {!ext.node_id && generatingBadge(`plan-generating-extension-${ext.id}`)}
        {/* 有意比 applications 更宽松（pending+active 均可操作）：extension 无任务细分，active 不给按钮会卡死 */}
        {planInProgress && (ext.status === "pending" || ext.status === "active") && (
          <>
            {actionButton(t("learningPlans.action.done"), () =>
              void handleAdvance(planId, { type: "set_extension_status", extension_id: ext.id, status: "done" }))}
            {actionButton(t("learningPlans.action.skip"), () =>
              void handleAdvance(planId, { type: "set_extension_status", extension_id: ext.id, status: "skipped" }), true)}
          </>
        )}
      </div>
      {ext.why.trim().length > 0 && (
        <div style={{ fontSize: 12, color: "#666", marginTop: 2 }}>{ext.why}</div>
      )}
      {ext.outside.length > 0 && (
        <div style={{ marginTop: 2, display: "flex", flexWrap: "wrap", gap: 4 }}>
          {ext.outside.map((name) => (
            <span key={name} style={{ fontSize: 11, color: "#555", background: "#f5f5f5", borderRadius: 3, padding: "0 5px" }}>
              {name}
            </span>
          ))}
        </div>
      )}
    </div>
  );

  const sectionHeader = (label: string, isCurrentPhase: boolean): React.ReactNode => (
    <div style={{ display: "flex", alignItems: "center", gap: 6, margin: "10px 0 4px" }}>
      <span style={{ fontSize: 13, fontWeight: 600, color: "#555" }}>{label}</span>
      {isCurrentPhase && (
        <span style={{ fontSize: 10, color: "#fff", background: "#1976d2", borderRadius: 3, padding: "0 4px" }}>
          {t("learningPlans.current")}
        </span>
      )}
    </div>
  );

  const next = summaries?.find((s) => s.id === expandedId)?.next ?? null;

  return (
    <>
      {open && !(pinned && !isMobile) && (
        <div
          onClick={onClose}
          style={
            isMobile
              ? { position: "fixed", top: 0, left: 0, right: 0, bottom: 0, backgroundColor: "rgba(0,0,0,0.3)", zIndex: 100 }
              : { position: "fixed", top: 32, left: 48, right: 0, bottom: 0, backgroundColor: "rgba(0,0,0,0.15)", zIndex: 100 }
          }
        />
      )}

      <div
        role="dialog"
        aria-label={t("learningPlans.title")}
        style={{
          position: "fixed",
          top: isMobile ? undefined : pinned ? 0 : 32,
          left: isMobile ? undefined : 48,
          bottom: 0,
          width: isMobile ? "100%" : 400,
          height: isMobile ? "100%" : undefined,
          backgroundColor: "#fff",
          borderRight: isMobile ? undefined : "1px solid #e0e0e0",
          zIndex: 101,
          transform: open
            ? (isMobile ? "translateY(0)" : "translateX(0)")
            : isMobile
              ? "translateY(100%)"
              : "translateX(calc(-100% - 48px))",
          transition: "transform 0.25s ease",
          display: "flex",
          flexDirection: "column",
          boxShadow: open ? (isMobile ? "0 -2px 8px rgba(0,0,0,0.1)" : "2px 0 8px rgba(0,0,0,0.1)") : "none",
        }}
      >
        <div style={{ padding: "12px 16px", borderBottom: "1px solid #e0e0e0", display: "flex", justifyContent: "space-between", alignItems: "center", flexShrink: 0 }}>
          <span style={{ fontSize: 16, fontWeight: 600 }}>{t("learningPlans.title")}</span>
          <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
            {!isMobile && onPinnedChange && (
              <PinButton pinned={!!pinned} onToggle={() => onPinnedChange(!pinned)} />
            )}
            <button
              onClick={onClose}
              aria-label={t("common.close")}
              style={{ border: "none", background: "transparent", cursor: "pointer", fontSize: 20, color: "#999", lineHeight: 1, minHeight: 44, minWidth: 44 }}
            >
              ×
            </button>
          </div>
        </div>

        <div style={{ flex: 1, overflowY: "auto", padding: 16 }}>
          {summaries === null && <div style={{ fontSize: 14, color: "#666" }}>{t("profile.loading")}</div>}
          {loadError && <div style={{ fontSize: 14, color: "#d32f2f" }}>{t("profile.error")}</div>}
          {summaries !== null && summaries.length === 0 && !loadError && (
            <div style={{ fontSize: 14, color: "#666" }}>{t("learningPlans.empty")}</div>
          )}

          {/* 计划卡片列表 — 手风琴：内容跟在标题之下 */}
          {summaries !== null && summaries.length > 0 && (
            <div style={{ marginBottom: 8 }}>
              {summaries.map((s) => {
                const expanded = s.id === expandedId;
                const isThisDetail = expanded && detail != null && detail.id === s.id;
                const thisNext = expanded ? summaries.find((x) => x.id === s.id)?.next ?? null : null;
                const thisIsTerminal = isThisDetail && (detail!.status === "completed" || detail!.status === "abandoned");
                const thisPlanInProgress = isThisDetail && !thisIsTerminal;
                return (
                  <div
                    key={s.id}
                    data-testid={`plan-card-${s.id}`}
                    onClick={() => {
                      setConfirmingAbandon(false);
                      setActionError(null);
                      setExpandedId(expanded ? null : s.id);
                    }}
                    style={{
                      border: expanded ? "1px solid #1976d2" : "1px solid #e0e0e0",
                      borderRadius: 6, padding: "8px 10px", marginBottom: 6, cursor: "pointer",
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <span style={{ fontSize: 14, fontWeight: 600, color: "#333" }}>
                        {expanded ? "▾" : "▸"} {s.goal}
                      </span>
                      <span style={{ display: "flex", alignItems: "center", gap: 4 }}>
                        {statusBadge(s.status)}
                        {/* 「更多」菜单：className 供 document 级 mousedown 判断"落点在菜单内" */}
                        <div className="plan-card-menu" style={{ position: "relative", display: "inline-flex" }}>
                          <button
                            type="button"
                            data-testid={`plan-menu-${s.id}`}
                            aria-label={t("learningPlans.action.more")}
                            aria-haspopup="menu"
                            aria-expanded={menuOpenId === s.id}
                            onClick={(e) => {
                              e.stopPropagation();
                              setMenuOpenId(menuOpenId === s.id ? null : s.id);
                            }}
                            style={{
                              fontSize: 13, lineHeight: 1, border: "1px solid #d9d9d9", color: "#555",
                              background: "#fff", borderRadius: 4, padding: "2px 7px",
                              cursor: "pointer", minHeight: 22,
                            }}
                          >
                            ⋯
                          </button>
                          {menuOpenId === s.id && (
                            <div
                              role="menu"
                              style={{
                                position: "absolute", top: "100%", right: 0, marginTop: 2, zIndex: 5,
                                display: "flex", flexDirection: "column", minWidth: 150,
                                backgroundColor: "#fff", border: "1px solid #e0e0e0", borderRadius: 4,
                                boxShadow: "0 2px 8px rgba(0,0,0,0.12)", overflow: "hidden",
                              }}
                            >
                              {menuItem(`plan-export-${s.id}`, t("learningPlans.action.exportPlan"), () => void handleExportPlan(s.id, false))}
                              {menuItem(`plan-export-pages-${s.id}`, t("learningPlans.action.exportPlanWithPages"), () => void handleExportPlan(s.id, true))}
                            </div>
                          )}
                        </div>
                      </span>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 6 }}>
                      <div style={{ flex: 1, height: 6, background: "#eee", borderRadius: 3, overflow: "hidden" }}>
                        <div
                          style={{
                            width: `${s.progress.total_concepts === 0 ? 0 : Math.round((s.progress.done_concepts / s.progress.total_concepts) * 100)}%`,
                            height: "100%", background: "#2e7d32",
                          }}
                        />
                      </div>
                      <span style={{ fontSize: 11, color: "#777" }}>
                        {t("learningPlans.progress", { done: s.progress.done_concepts, total: s.progress.total_concepts })}
                      </span>
                    </div>

                    {/* ▼ 展开内容紧跟标题之下 */}
                    {expanded && (
                      <div
                        onClick={(e) => e.stopPropagation()}
                        style={{ marginTop: 10, paddingTop: 10, borderTop: "1px solid #f0f0f0", cursor: "default" }}
                      >
                        {detailError && (
                          <div style={{ fontSize: 14, color: "#d32f2f" }}>{t("profile.error")}</div>
                        )}
                        {!detailError && detail == null && (
                          <div style={{ fontSize: 14, color: "#666" }}>{t("profile.loading")}</div>
                        )}
                        {isThisDetail && (
                          <>
                            {!thisIsTerminal && (
                              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, margin: "4px 0 8px" }} data-testid="plan-actions">
                                {(detail!.status === "probing" || detail!.status === "planning") &&
                                  actionButton(t("learningPlans.action.start"), () => void handleAdvance(detail!.id, { type: "start" }))}
                                {detail!.status === "active" &&
                                  actionButton(t("learningPlans.action.pause"), () => void handleAdvance(detail!.id, { type: "pause" }))}
                                {detail!.status === "paused" &&
                                  actionButton(t("learningPlans.action.resume"), () => void handleAdvance(detail!.id, { type: "resume" }))}
                                {!confirmingAbandon
                                  ? actionButton(t("learningPlans.action.abandon"), () => setConfirmingAbandon(true), true)
                                  : (
                                    <>
                                      <span style={{ fontSize: 12, color: "#d32f2f", alignSelf: "center" }}>{t("learningPlans.confirmAbandon")}</span>
                                      {actionButton(t("learningPlans.action.confirmAbandonYes"), () => {
                                        void handleAdvance(detail!.id, { type: "abandon" }).then(() => setConfirmingAbandon(false));
                                      }, true)}
                                      {actionButton(t("common.cancel"), () => setConfirmingAbandon(false))}
                                    </>
                                  )}
                              </div>
                            )}
                            {actionError && (
                              <div data-testid="advance-error" style={{ fontSize: 12, color: "#d32f2f", margin: "4px 0" }}>
                                {t("learningPlans.actionFailed")}: {actionError}
                              </div>
                            )}
                            {detail!.overview.purpose.trim().length > 0 && (
                              <>
                                {sectionHeader(t("learningPlans.section.overview"), thisNext?.phase === "overview")}
                                <div style={{ fontSize: 13, color: "#333" }}>
                                  {detail!.overview.purpose}
                                  {itemStatusBadge(detail!.overview.status)}
                                </div>
                              </>
                            )}
                            {detail!.prerequisites.length > 0 && (
                              <>
                                {sectionHeader(t("learningPlans.section.prerequisites"), thisNext?.phase === "prerequisite")}
                                {detail!.prerequisites.map((pre) => renderPrerequisite(detail!.id, pre))}
                              </>
                            )}
                            {detail!.concepts.length > 0 && (
                              <>
                                {sectionHeader(t("learningPlans.section.concepts"), thisNext?.phase === "concept")}
                                {orderConcepts(detail!.concepts).map(({ entry, depth }) => {
                                  const isNext = thisNext?.phase === "concept" && thisNext.ref === entry.id;
                                  return (
                                    <div
                                      key={entry.id}
                                      data-testid={`concept-${entry.id}`}
                                      style={{
                                        padding: "3px 0", paddingLeft: depth * 14,
                                        ...(isNext ? { background: "#e8f0fe", borderRadius: 4 } : {}),
                                      }}
                                    >
                                      <div>
                                        <span style={{ fontSize: 13, fontWeight: 500, color: "#222" }}>{entry.concept}</span>
                                        {itemStatusBadge(entry.status)}
                                        {gotoLink(entry.node_id, `plan-goto-concept-${entry.id}`)}
                                        {!entry.node_id && generatingBadge(`plan-generating-concept-${entry.id}`)}
                                        {thisPlanInProgress && entry.status === "pending" &&
                                          actionButton(t("learningPlans.action.skipConcept"), () =>
                                            void handleAdvance(detail!.id, { type: "skip_concept", concept_id: entry.id }), true)}
                                      </div>
                                      {entry.tasks.length > 0 && (
                                        <div style={{ marginTop: 2 }}>
                                          {entry.tasks.map((task, ti) => renderTaskChip(detail!.id, entry.id, task.task_type, task.status, ti, task.node_id))}
                                        </div>
                                      )}
                                    </div>
                                  );
                                })}
                              </>
                            )}
                            {detail!.applications.length > 0 && (
                              <>
                                {sectionHeader(t("learningPlans.section.applications"), thisNext?.phase === "application")}
                                {detail!.applications.map((app) => renderApplication(detail!.id, app))}
                              </>
                            )}
                            {(detail!.extensions ?? []).length > 0 && (
                              <>
                                {sectionHeader(t("learningPlans.section.extensions"), thisNext?.phase === "extension")}
                                {(detail!.extensions ?? []).map((ext) => renderExtension(
                                  detail!.id,
                                  ext,
                                  thisNext?.phase === "extension" && thisNext.ref === ext.id,
                                ))}
                              </>
                            )}
                          </>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
      <ExportPreviewDialog
        open={planExportPreview !== null}
        preview={planExportPreview?.preview ?? null}
        exporting={planPreviewExporting}
        onCancel={() => {
          if (!planPreviewExporting) setPlanExportPreview(null);
        }}
        onConfirm={() => { void handleConfirmPlanExport(); }}
      />
    </>
  );
}
