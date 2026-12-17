/**
 * BatchInlineStatus.tsx — B方案：挂在发起消息下的后台任务内联状态条。
 *
 * 一条 assistant 消息发起 N 个 batch → N 条 strip（互不覆盖）：
 * - 常驻一行：状态点 + 「后台任务 · rootRequest · x/y」+ 展开/收起
 * - 展开：复用完整 BatchProgressPanel 任务树（与标题 ▾ popover 同一组件）
 * - progress 为 null（快照还没回来）：connecting 灰态占位，不闪不崩
 *
 * 纯展示：进度数据由 ChatPanel 的 batchMap 喂入，本组件不轮询。
 */
import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import { BatchProgressPanel } from "../BatchProgressPanel/BatchProgressPanel.js";
import type { BatchProgressState } from "./batch-progress-reducer.js";

interface BatchInlineStatusProps {
  batchId: string;
  progress: BatchProgressState | null;
}

function stripColor(status: BatchProgressState["status"] | "connecting"): string {
  switch (status) {
    case "running": return "#2563eb";
    case "reviewing": return "#d97706";
    case "completed": return "#16a34a";
    case "failed": return "#dc2626";
    case "interrupted": return "#ca8a04";
    default: return "#9ca3af";
  }
}

function stripIcon(status: BatchProgressState["status"] | "connecting"): string {
  switch (status) {
    case "running": return "🔨";
    case "reviewing": return "🧐";
    case "completed": return "✓";
    case "failed": return "✕";
    case "interrupted": return "⏸";
    default: return "⏳";
  }
}

export function BatchInlineStatus({ batchId, progress }: BatchInlineStatusProps): React.ReactElement {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const status = progress?.status ?? "connecting";
  const color = stripColor(status);
  const tasks = progress ? Object.values(progress.tasks) : [];
  const doneCount = tasks.filter((x) => x.status === "completed" || x.status === "failed").length;
  const statusText = progress
    ? progress.status === "running" ? t("batch.running")
      : progress.status === "reviewing" ? t("batch.reviewing")
      : progress.status === "completed" ? t("batch.completed")
      : progress.status === "failed" ? t("batch.failed")
      : progress.status
    : t("batch.connecting");

  return (
    <div data-testid={`batch-inline-${batchId}`} style={{ marginTop: 6, marginBottom: 6 }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 6,
          border: `1px solid ${color}30`,
          borderLeft: `4px solid ${color}`,
          borderRadius: 6,
          padding: "6px 10px",
          fontSize: 13,
          background: "#fff",
        }}
      >
        <span style={{ color, fontWeight: 700 }}>{stripIcon(status)}</span>
        <span style={{ color: "#333", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1 }}>
          {t("batch.panelTitle")} · {progress?.rootRequest || batchId} · {statusText}
          {tasks.length > 0 ? ` · ${doneCount}/${tasks.length}` : ""}
        </span>
        {progress && (
          <button
            type="button"
            onClick={() => setExpanded((e) => !e)}
            aria-label={expanded ? t("batch.collapse") : t("batch.expand")}
            style={{
              border: "none", background: "transparent", cursor: "pointer",
              color: "#666", fontSize: 12, whiteSpace: "nowrap", padding: "2px 4px",
            }}
          >
            {expanded ? t("batch.collapse") : t("batch.expand")}
          </button>
        )}
      </div>
      {expanded && progress && (
        <div style={{ border: "1px solid #e5e7eb", borderTop: "none", borderRadius: "0 0 6px 6px", overflow: "hidden" }}>
          <BatchProgressPanel progress={progress} />
        </div>
      )}
    </div>
  );
}
