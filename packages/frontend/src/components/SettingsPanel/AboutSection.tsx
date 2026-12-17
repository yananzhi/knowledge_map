import { useRef } from "react";
import { formatBuildTime } from "./settings-helpers.js";

/** Three clicks within this window on the "关于" title opens the debug
 *  dashboard (wired by SettingsPanel via onActivate). Tunably small so a
 *  casual double-click (selecting text) does not trigger it. */
const TRIPLE_CLICK_WINDOW_MS = 600;

/**
 * "About" block - displays build version / git commit / build time, with
 * click-to-copy on the commit hash. Extracted from SettingsPanel.tsx as a
 * pure presentation component: only buildInfo, buildInfoError, and the i18n
 * `t` function are needed.
 *
 * Loading and error states are surfaced by the parent (buildInfoError -> show
 * "version unavailable", buildInfo === null -> show "loading").
 *
 * Hidden shortcut: triple-clicking the "关于" title within
 * TRIPLE_CLICK_WINDOW_MS fires `onActivate` (used to open the debug dashboard).
 * The click-counting lives here because it is purely UI state; the side effect
 * (fetching the token + window.open) is owned by the parent, keeping this
 * component side-effect free.
 */
export function AboutSection({
  buildInfo,
  buildInfoError,
  t,
  onActivate,
  hint,
}: {
  buildInfo: { version: string; commit: string; buildTime: string } | null;
  buildInfoError: boolean;
  t: (key: string, options?: any) => string;
  /** Fired when the "关于" title is triple-clicked (3 clicks within
   *  TRIPLE_CLICK_WINDOW_MS). Optional - when omitted the title is inert. */
  onActivate?: () => void;
  /** Optional transient hint rendered under the title (e.g. a debug-dashboard
   *  open-failure message). Lifecycle is owned by the parent. */
  hint?: string | null;
}) {
  const clicksRef = useRef<number[]>([]);

  const handleTitleClick = () => {
    if (!onActivate) return;
    const now = Date.now();
    // Drop clicks outside the window, then count this one.
    clicksRef.current = clicksRef.current.filter((ts) => now - ts <= TRIPLE_CLICK_WINDOW_MS);
    clicksRef.current.push(now);
    if (clicksRef.current.length >= 3) {
      clicksRef.current = [];
      onActivate();
    }
  };

  return (
    <div style={{ marginTop: 24, paddingTop: 16, borderTop: "1px solid #e0e0e0" }}>
      <div
        onClick={onActivate ? handleTitleClick : undefined}
        style={{
          fontSize: 14,
          fontWeight: 600,
          marginBottom: 8,
          color: "#333",
          // Avoid text-selection flicker when rapidly triple-clicking.
          userSelect: onActivate ? "none" : undefined,
        }}
      >
        {t("settings.about")}
      </div>
      {hint ? (
        <div style={{ fontSize: 12, color: "#c0392b", marginBottom: 8, lineHeight: 1.6 }}>{hint}</div>
      ) : null}
      {buildInfoError ? (
        <div style={{ fontSize: 12, color: "#999" }}>{t("settings.versionUnavailable")}</div>
      ) : buildInfo === null ? (
        <div style={{ fontSize: 12, color: "#999" }}>{t("common.loading")}</div>
      ) : (
        <div style={{ fontSize: 12, color: "#999", lineHeight: 1.8, wordBreak: "break-all" }}>
          <div>{t("settings.version", { version: buildInfo.version })}</div>
          <div>
            {t("settings.commit")}{" "}
            <code
              title={t("settings.commitCopy")}
              onClick={() => { navigator.clipboard?.writeText(buildInfo.commit).catch(() => {}); }}
              style={{ cursor: "pointer", fontFamily: "monospace" }}
            >
              {buildInfo.commit.slice(0, 12)}
            </code>
          </div>
          <div>{t("settings.buildTime", { time: formatBuildTime(buildInfo.buildTime) })}</div>
        </div>
      )}
    </div>
  );
}
