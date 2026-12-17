import React from "react";
import { formatCompact, formatHitRate } from "../../utils/cache-stats-format.js";
import type { SessionCacheTurnStat } from "../../services/api/cache-stats.js";

/**
 * TurnStatsFooter — M7 T15 本轮三数（assistant 气泡底部）。
 * 仅挂末条 assistant 气泡（turns[] 末轮；历史气泡无可靠 linkage，不伪造）。
 * turn==null → 不渲染；hitRate null → "—"。
 */
export function TurnStatsFooter(props: {
  turn: SessionCacheTurnStat | null;
  t: (key: string) => string;
}): React.ReactElement | null {
  const { turn, t } = props;
  if (!turn) return null;
  return (
    <div
      data-testid="turn-stats-footer"
      style={{ marginTop: 4, fontSize: 11, color: "#aaa", lineHeight: 1.4 }}
    >
      {t("chat.cacheThisTurn")} {formatCompact(turn.input)} · {t("chat.cacheHit")}{" "}
      {formatHitRate(turn.hitRate)}
    </div>
  );
}
