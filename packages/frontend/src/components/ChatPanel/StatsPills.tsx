import React, { useState } from "react";
import { formatCompact, formatHitRate, formatExactTokens, formatTokensPerSecond, formatDuration } from "../../utils/cache-stats-format.js";
import type { SessionCacheView } from "../../services/api/cache-stats.js";
import { StatsDialog } from "./StatsDialog.js";
import { GaugeIcon, DatabaseIcon } from "./StatsIcons.js";

// ---------------------------------------------------------------------------
// StatsPills.tsx — M12：聊天框命中率双 pill（对标 DSH StatsPills）。
//
// [仪表盘 N轮 M步 · X tokens/s]  [数据库 共X · 命中Y%]，各点开一个互斥弹窗。
// 数据走 M7 用户态端点（cacheView），口径不动；view==null 或 hitRate==null → 不渲染。
// 无时长（wall_ms 缺席/≤0）→ TimePill 降级为不可点的纯文本 span。
// ---------------------------------------------------------------------------

export interface StatsPillsProps {
  view: SessionCacheView | null;
  t: (key: string, options?: Record<string, unknown>) => string;
}

const pillStyle: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
  padding: "1px 8px",
  borderRadius: 24,
  border: "none",
  background: "transparent",
  fontSize: 11,
  color: "#999",
  fontFamily: "inherit",
};

const pillActiveStyle: React.CSSProperties = {
  ...pillStyle,
  background: "#f0f0f0",
  color: "#666",
};

function Dot(): React.ReactElement {
  return <span aria-hidden="true">·</span>;
}

export function StatsPills(props: StatsPillsProps): React.ReactElement | null {
  const { view, t } = props;
  const [openPill, setOpenPill] = useState<"time" | "usage" | null>(null);
  const [anchorRect, setAnchorRect] = useState<DOMRect | null>(null);

  // Hooks 前置（门控在 hooks 之后，保持调用顺序稳定）。
  if (!view || view.hitRate === null) return null;

  const turns = Array.isArray(view.turns) ? view.turns : [];
  const turnCount = turns.length;
  const steps = turns.reduce((n, x) => n + (x.requests ?? 0), 0);
  const wallMs = view.totals.wall_ms ?? null;
  const output = view.totals.output;
  const hasDuration = wallMs !== null && wallMs > 0;
  const tps = hasDuration && wallMs !== null ? output / (wallMs / 1000) : null;
  // M7 T5：input 已含 cacheRead，总量 = input + output。
  const total = view.totals.input + output;

  const onPillClick = (p: "time" | "usage") => (e: React.MouseEvent<HTMLButtonElement>) => {
    setAnchorRect(e.currentTarget.getBoundingClientRect());
    setOpenPill((prev) => (prev === p ? null : p));
  };
  const onClose = (): void => setOpenPill(null);

  const timeLabel = `${t("chat.statsTurns", { turns: turnCount })} ${t("chat.statsSteps", { steps })}`;
  const timeText = tps !== null ? `${timeLabel} · ${t("chat.statsSpeed", { tps: formatTokensPerSecond(tps) })}` : timeLabel;
  const usageText = `${t("chat.statsTotal", { total: formatCompact(total) })} · ${t("chat.statsHit", { rate: formatHitRate(view.hitRate) })}`;

  const rowStyle: React.CSSProperties = {
    display: "flex",
    justifyContent: "space-between",
    fontSize: 12,
    color: "#333",
    padding: "2px 0",
  };

  return (
    <div data-testid="stats-pills" style={{ display: "flex", alignItems: "center", gap: 12 }}>
      {hasDuration ? (
        <button
          type="button"
          data-testid="stats-pill-time"
          aria-haspopup="dialog"
          aria-expanded={openPill === "time"}
          aria-label={timeText.replace(/·/g, " ")}
          onClick={onPillClick("time")}
          style={openPill === "time" ? pillActiveStyle : { ...pillStyle, cursor: "pointer" }}
        >
          <GaugeIcon />
          <span>{t("chat.statsTurns", { turns: turnCount })}</span>
          <Dot />
          <span>{t("chat.statsSteps", { steps })}</span>
          {tps !== null && (
            <>
              <Dot />
              <span>{t("chat.statsSpeed", { tps: formatTokensPerSecond(tps) })}</span>
            </>
          )}
        </button>
      ) : (
        <span data-testid="stats-pill-time" style={pillStyle}>
          <GaugeIcon />
          <span>{timeText}</span>
        </span>
      )}
      <button
        type="button"
        data-testid="stats-pill-usage"
        aria-haspopup="dialog"
        aria-expanded={openPill === "usage"}
        aria-label={usageText.replace(/·/g, " ")}
        onClick={onPillClick("usage")}
        style={openPill === "usage" ? pillActiveStyle : { ...pillStyle, cursor: "pointer" }}
      >
        <DatabaseIcon />
        <span>{t("chat.statsTotal", { total: formatCompact(total) })}</span>
        <Dot />
        <span>{t("chat.statsHit", { rate: formatHitRate(view.hitRate) })}</span>
      </button>

      {openPill === "time" && hasDuration && (
        <StatsDialog
          open
          title={t("chat.statsTimeTitle")}
          icon={<GaugeIcon />}
          anchorRect={anchorRect}
          onClose={onClose}
        >
          <div style={rowStyle}>
            <span>{t("chat.statsSpeedRow")}</span>
            <span>{tps === null ? "—" : `${formatTokensPerSecond(tps)} tokens/s`}</span>
          </div>
          <div style={rowStyle}>
            <span>{t("chat.statsWallRow")}</span>
            <span>{formatDuration(wallMs ?? -1)}</span>
          </div>
          <div style={rowStyle}>
            <span>{t("chat.statsTurnsRow")}</span>
            <span>{turnCount}</span>
          </div>
          <div style={rowStyle}>
            <span>{t("chat.statsStepsRow")}</span>
            <span>{steps}</span>
          </div>
          <div aria-hidden="true" style={{ borderTop: "1px solid #eee", margin: "6px 0" }} />
          <div style={{ fontSize: 12, color: "#999", marginBottom: 4 }}>{t("chat.statsPerTurn")}</div>
          {turns.map((x, i) => {
            const d = x.duration_ms ?? null;
            const o = x.output ?? 0;
            const turnTps = d !== null && d > 0 ? formatTokensPerSecond(o / (d / 1000)) : "—";
            return (
              <div key={i} style={{ ...rowStyle, color: "#666" }}>
                <span>T{x.turn ?? "?"}</span>
                <span>{formatDuration(d ?? -1)} · {formatCompact(o)} · {turnTps} · {formatHitRate(x.hitRate)}</span>
              </div>
            );
          })}
        </StatsDialog>
      )}

      {openPill === "usage" && (
        <StatsDialog
          open
          title={t("chat.statsUsageTitle")}
          icon={<DatabaseIcon />}
          anchorRect={anchorRect}
          onClose={onClose}
        >
          <div style={{ fontSize: 12, color: "#666", marginBottom: 6 }}>
            {t("chat.statsExactTotal", { total: formatExactTokens(total) })}
          </div>
          <div style={rowStyle}>
            <span>{t("chat.statsInputRow")}</span>
            <span>{formatExactTokens(view.totals.uncachedInput)}</span>
          </div>
          <div style={rowStyle}>
            <span>{t("chat.statsCacheReadRow")}</span>
            <span>{formatExactTokens(view.totals.cacheRead)}</span>
          </div>
          {(view.totals.cacheWrite ?? 0) !== 0 && (
            <div style={rowStyle}>
              <span>{t("chat.statsCacheWriteRow")}</span>
              <span>{formatExactTokens(view.totals.cacheWrite)}</span>
            </div>
          )}
          <div style={rowStyle}>
            <span>{t("chat.statsOutputRow")}</span>
            <span>{formatExactTokens(output)}</span>
          </div>
        </StatsDialog>
      )}
    </div>
  );
}
