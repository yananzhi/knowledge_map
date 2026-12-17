/**
 * BatchProgressPanel.tsx — 批次进度任务树组件（S11c）。
 *
 * 消费 {@link BatchProgressState}（ChatPanel 自持，经 _remountCache 防 desktop/mobile
 * 切换 unmount 丢状态），递归渲染任务树：
 * - 顶层任务 = parentId === "root"（或 parentId === null 且自身被 batch_start 计入 taskCount）
 * - 子任务 = parentId 指向另一 task
 * - 状态着色：pending 灰 / running 蓝+pulse / completed 绿 / failed 红 / interrupted 黄
 * - 折叠/展开：每个有子任务的节点可折叠（默认展开 running 路径）
 *
 * 双布局共用：纯展示组件，宽高由父容器决定。desktop 与 mobile 均由 ChatPanel 在
 * 消息滚动容器外部渲染（flexShrink:0 钉顶），batchProgress 非 null 时显示。
 * progress 为 null 时返回 null（不占位）。
 *
 * S11c 边界：仅展示不可交互（点任务跳转节点等推后续）。
 */
import React, { useState, useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { BatchProgressState, SubTaskState } from "../ChatPanel/batch-progress-reducer.js";

interface BatchProgressPanelProps {
  progress: BatchProgressState | null;
}

/** 状态 → 颜色 + 标签 */
function statusStyle(status: SubTaskState["status"]): { color: string; label: string; pulse: boolean } {
  switch (status) {
    case "running":
      return { color: "#2563eb", label: "running", pulse: true };
    case "completed":
      return { color: "#16a34a", label: "done", pulse: false };
    case "failed":
      return { color: "#dc2626", label: "failed", pulse: false };
    case "pending":
      return { color: "#9ca3af", label: "pending", pulse: false };
    default:
      return { color: "#9ca3af", label: status, pulse: false };
  }
}

/** 批次整体状态徽章颜色 */
function batchStatusColor(status: BatchProgressState["status"]): string {
  switch (status) {
    case "running": return "#2563eb";
    case "reviewing": return "#d97706";
    case "completed": return "#16a34a";
    case "failed": return "#dc2626";
    case "interrupted": return "#ca8a04";
    default: return "#9ca3af";
  }
}

/** 递归渲染单个任务节点 + 其子任务 */
function TaskNode({
  task,
  tasks,
  depth,
  collapsedSet,
  toggleCollapse,
}: {
  task: SubTaskState;
  tasks: Readonly<Record<string, SubTaskState>>;
  depth: number;
  collapsedSet: Set<string>;
  toggleCollapse: (id: string) => void;
}): React.ReactElement {
  const { t } = useTranslation();
  const children = Object.values(tasks).filter(t => t.parentId === task.taskId);
  const hasChildren = children.length > 0;
  const isCollapsed = collapsedSet.has(task.taskId);
  const st = statusStyle(task.status);

  return (
    <div style={{ marginLeft: depth * 14 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "2px 0" }}>
        {hasChildren ? (
          <button
            type="button"
            onClick={() => toggleCollapse(task.taskId)}
            style={{
              border: "none", background: "transparent", cursor: "pointer",
              fontSize: 10, color: "#6b7280", width: 14, padding: 0,
            }}
            aria-label={isCollapsed ? t("batch.expand") : t("batch.collapse")}
          >
            {isCollapsed ? "▶" : "▼"}
          </button>
        ) : (
          <span style={{ display: "inline-block", width: 14 }} />
        )}
        <span
          style={{
            width: 8, height: 8, borderRadius: "50%", display: "inline-block",
            backgroundColor: st.color,
            animation: st.pulse ? "batch-pulse 1.2s infinite" : undefined,
          }}
        />
        <span style={{ fontSize: 12, color: st.color, fontWeight: task.status === "running" ? 600 : 400 }}>
          [{task.taskType}] {task.label || task.taskId}
        </span>
        <span style={{ fontSize: 10, color: "#9ca3af" }}>
          {st.label}
        </span>
      </div>
      {task.reportSummary && (
        <div style={{ marginLeft: 28, fontSize: 11, color: "#6b7280", marginBottom: 2 }}>
          {task.reportSummary}
        </div>
      )}
      {hasChildren && !isCollapsed && (
        <div>
          {children.map(c => (
            <TaskNode
              key={c.taskId}
              task={c}
              tasks={tasks}
              depth={depth + 1}
              collapsedSet={collapsedSet}
              toggleCollapse={toggleCollapse}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function BatchProgressPanel({ progress }: BatchProgressPanelProps): React.ReactElement | null {
  const { t } = useTranslation();
  const [collapsedSet, setCollapsedSet] = useState<Set<string>>(new Set());

  const toggleCollapse = (id: string) => {
    setCollapsedSet(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  // 顶层任务 = parentId === "root" 或 parentId === null（root 占位自身不渲染）
  const topTasks = useMemo(
    () => Object.values(progress?.tasks ?? {}).filter(t => t.parentId === "root" || t.parentId === null),
    [progress?.tasks],
  );

  if (!progress) return null;

  // 完成统计
  const allTasks = Object.values(progress.tasks);
  const completed = allTasks.filter(t => t.status === "completed").length;
  const failed = allTasks.filter(t => t.status === "failed").length;
  const running = allTasks.filter(t => t.status === "running").length;

  return (
    <div
      style={{
        borderBottom: "1px solid #e5e7eb",
        background: "#f9fafb",
        padding: "8px 12px",
        maxHeight: 240,
        overflowY: "auto",
        fontSize: 12,
      }}
      data-testid="batch-progress-panel"
    >
      <style>{`@keyframes batch-pulse { 0%,100%{opacity:1} 50%{opacity:0.3} }`}</style>
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
        <span
          style={{
            width: 10, height: 10, borderRadius: "50%", display: "inline-block",
            backgroundColor: batchStatusColor(progress.status),
            animation: progress.status === "running" || progress.status === "reviewing"
              ? "batch-pulse 1.2s infinite" : undefined,
          }}
        />
        <span style={{ fontWeight: 600, color: batchStatusColor(progress.status) }}>
          {progress.status === "running" ? t("batch.running")
            : progress.status === "reviewing" ? t("batch.reviewing")
            : progress.status === "completed" ? t("batch.completed")
            : progress.status === "failed" ? t("batch.failed")
            : progress.status}
        </span>
        <span style={{ color: "#6b7280", fontSize: 11 }}>
          {progress.rootRequest}
        </span>
      </div>
      <div style={{ fontSize: 11, color: "#6b7280", marginBottom: 6 }}>
        {t("batch.stats", { completed, failed, running, total: allTasks.length })}
      </div>
      {progress.summary && (
        <div style={{ fontSize: 11, color: "#374151", marginBottom: 6, whiteSpace: "pre-wrap" }}>
          {progress.summary}
        </div>
      )}
      {topTasks.length === 0 ? (
        <div style={{ fontSize: 11, color: "#9ca3af" }}>{t("batch.noTasks")}</div>
      ) : (
        <div>
          {topTasks.map(task => (
            <TaskNode
              key={task.taskId}
              task={task}
              tasks={progress.tasks}
              depth={0}
              collapsedSet={collapsedSet}
              toggleCollapse={toggleCollapse}
            />
          ))}
        </div>
      )}
    </div>
  );
}
