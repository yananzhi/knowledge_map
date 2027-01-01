import { useState, useEffect, useCallback } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import {
  apiListCommits,
  apiRevertToCommit,
  apiPreviewCommit,
  type CommitInfo,
  type FullMapData,
} from "../../services/api/index.js";
import { getUserId } from "../../services/config.js";
import { useIsMobile } from "../../contexts/DeviceContext.js";
import { detectPlatform, getGitDownloadUrl, getGitInstallInstructions, type Platform } from "../../utils/platform.js";
import { alertDialog } from "../AppDialog/index.js";
import { PinButton } from "../Layout/PinButton.js";

const USER_ID = getUserId();
const PAGE_SIZE = 50;

interface HistoryPanelProps {
  open: boolean;
  onClose: () => void;
  onRevertComplete: () => void;
  onOpenPreviewTab: (data: FullMapData, commitInfo: CommitInfo) => void;
  /** Whether git is available on the system. null = not yet checked. */
  gitAvailable: boolean | null;
  pinned?: boolean;
  onPinnedChange?: (v: boolean) => void;
}

function formatTimestamp(isoStr: string, t: TFunction, locale: string): string {
  const now = Date.now();
  const then = new Date(isoStr).getTime();
  const diffSec = Math.floor((now - then) / 1000);
  if (diffSec < 60) return t("time.justNow");
  if (diffSec < 3600) return t("time.minutesAgo", { count: Math.floor(diffSec / 60) });
  if (diffSec < 86400) return t("time.hoursAgo", { count: Math.floor(diffSec / 3600) });
  // Beyond 1 day — show exact time
  const d = new Date(isoStr);
  const today = new Date(now);
  const isToday = d.toDateString() === today.toDateString();
  const yesterday = new Date(now - 86400000);
  const isYesterday = d.toDateString() === yesterday.toDateString();
  const timeStr = d.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
  if (isToday) return t("time.today", { time: timeStr });
  if (isYesterday) return t("time.yesterday", { time: timeStr });
  return d.toLocaleString(locale, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

function GitNotInstalledMessage() {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const platform = detectPlatform();
  const downloadUrl = getGitDownloadUrl(platform);
  const instructions = getGitInstallInstructions(platform);

  return (
    <div style={{
      padding: isMobile ? "32px 24px" : "32px 20px",
      display: "flex",
      flexDirection: "column",
      alignItems: "center",
      textAlign: "center",
      gap: 16,
    }}>
      {/* Icon */}
      <div style={{
        width: 56, height: 56, borderRadius: "50%",
        background: "#fff3e0", display: "flex",
        alignItems: "center", justifyContent: "center",
      }}>
        <svg width="28" height="28" viewBox="0 0 24 24" fill="none"
             stroke="#e65100" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <line x1="6" y1="3" x2="6" y2="15" />
          <circle cx="18" cy="6" r="3" />
          <circle cx="6" cy="18" r="3" />
          <path d="M18 9a9 9 0 0 1-9 9" />
        </svg>
      </div>

      {/* Title */}
      <div style={{ fontSize: 15, fontWeight: 600, color: "#333" }}>
        {t("history.gitRequiredTitle")}
      </div>

      {/* Explanation */}
      <div style={{ fontSize: 13, color: "#666", lineHeight: 1.6 }}>
        {t("history.gitRequiredDesc")}
      </div>

      {/* Platform-specific instructions */}
      <div style={{
        fontSize: 12, color: "#888", lineHeight: 1.6,
        whiteSpace: "pre-line", textAlign: "left",
        background: "#f9f9f9", borderRadius: 6,
        padding: "10px 14px", width: "100%",
        boxSizing: "border-box" as const,
      }}>
        {instructions}
      </div>

      {/* Download button */}
      <a
        href={downloadUrl}
        target="_blank"
        rel="noopener noreferrer"
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 6,
          padding: "10px 20px",
          borderRadius: 6,
          background: "#1565c0",
          color: "#fff",
          textDecoration: "none",
          fontSize: 13,
          fontWeight: 600,
          cursor: "pointer",
          minHeight: 44, // Touch target
        }}
      >
        {t("history.downloadGit")}
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none"
             stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
          <polyline points="15 3 21 3 21 9" />
          <line x1="10" y1="14" x2="21" y2="3" />
        </svg>
      </a>
    </div>
  );
}

export function HistoryPanel({ open, onClose, onRevertComplete, onOpenPreviewTab, gitAvailable, pinned, onPinnedChange }: HistoryPanelProps) {
  const { t, i18n } = useTranslation();
  const isMobile = useIsMobile();
  // Version list state
  const [commits, setCommits] = useState<CommitInfo[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [nextOffset, setNextOffset] = useState(PAGE_SIZE);

  // Revert confirmation state
  const [confirmRevert, setConfirmRevert] = useState<CommitInfo | null>(null);
  const [reverting, setReverting] = useState(false);
  const [revertWarnings, setRevertWarnings] = useState<string[]>([]);

  // --- Data loading ---

  const loadCommits = useCallback(async (newOffset: number) => {
    // Skip loading if git is not available
    if (gitAvailable === false) {
      setLoading(false);
      return;
    }

    setLoading(true);
    try {
      const res = await apiListCommits(USER_ID, newOffset, PAGE_SIZE);
      if (newOffset === 0) {
        setCommits(res.commits);
      } else {
        setCommits((prev) => [...prev, ...res.commits]);
      }
      setTotal(res.total);
      setNextOffset(newOffset + PAGE_SIZE);
    } catch (err) {
      console.error("Failed to load commits:", err);
    } finally {
      setLoading(false);
    }
  }, [gitAvailable]);

  useEffect(() => {
    if (!open) return;
    setConfirmRevert(null);
    setRevertWarnings([]);
    loadCommits(0);
  }, [open, loadCommits]);

  // --- Preview (opens a full-width tab) ---

  const handlePreview = useCallback(async (commit: CommitInfo) => {
    try {
      const data = await apiPreviewCommit(USER_ID, commit.fullHash);
      onOpenPreviewTab(data, commit);
      onClose();
    } catch (err) {
      void alertDialog({
        title: t("appDialog.noticeTitle"),
        message: t("history.previewFailed", { error: err instanceof Error ? err.message : String(err) }),
        tone: "danger",
      });
    }
  }, [onOpenPreviewTab, onClose, t]);

  // --- Revert ---

  const handleRevert = useCallback(async () => {
    if (!confirmRevert) return;
    setReverting(true);
    try {
      const result = await apiRevertToCommit(USER_ID, confirmRevert.fullHash);
      if (result.success) {
        setConfirmRevert(null);
        if (result.warnings.length > 0) {
          setRevertWarnings(result.warnings);
        }
        onRevertComplete();
        loadCommits(0);
      }
    } catch (err) {
      void alertDialog({
        title: t("appDialog.noticeTitle"),
        message: t("layout.revertFailed", { error: err instanceof Error ? err.message : String(err) }),
        tone: "danger",
      });
    } finally {
      setReverting(false);
    }
  }, [confirmRevert, onRevertComplete, loadCommits, t]);

  // --- Main render ---

  return (
    <>
      {/* Backdrop overlay — hidden when pinned on desktop */}
      {open && !(pinned && !isMobile) && (
        <div
          onClick={onClose}
          style={
            isMobile
              ? {
                  position: "fixed",
                  inset: 0,
                  backgroundColor: "rgba(0,0,0,0.3)",
                  zIndex: 100,
                }
              : {
                  position: "fixed",
                  top: 32,
                  left: 48,
                  right: 0,
                  bottom: 0,
                  backgroundColor: "rgba(0,0,0,0.15)",
                  zIndex: 100,
                }
          }
        />
      )}

      {/* Slide-in panel */}
      <div
        style={{
          position: "fixed",
          top: isMobile ? undefined : pinned ? 0 : 32,
          left: isMobile ? undefined : 48,
          bottom: 0,
          width: isMobile ? "100%" : 380,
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
        {/* Header */}
        <div
          style={{
            padding: "12px 16px",
            borderBottom: "1px solid #e0e0e0",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexShrink: 0,
          }}
        >
          <span style={{ fontSize: 16, fontWeight: 600 }}>{t("history.title")}</span>
          <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
            {!isMobile && onPinnedChange && (
              <PinButton pinned={!!pinned} onToggle={() => onPinnedChange(!pinned)} />
            )}
            <button
              onClick={onClose}
              aria-label={t("common.close")}
              style={{
                border: "none",
                background: "transparent",
                fontSize: 20,
                cursor: "pointer",
                color: "#999",
                lineHeight: 1,
              }}
            >
              ×
            </button>
          </div>
        </div>

        {/* Revert warnings banner */}
        {revertWarnings.length > 0 && (
          <div style={{
            padding: "8px 12px",
            background: "#fff8e1",
            borderBottom: "1px solid #ffe082",
            fontSize: 11,
            color: "#e65100",
            flexShrink: 0,
          }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
              <span style={{ fontWeight: 600 }}>⚠️ {t("layout.revertWarningsTitle")}</span>
              <button onClick={() => setRevertWarnings([])} aria-label={t("common.close")} style={{ border: "none", background: "transparent", cursor: "pointer", fontSize: 14, color: "#999", lineHeight: 1, padding: 0, minWidth: 44, minHeight: 44 }}>×</button>
            </div>
            {revertWarnings.map((w, i) => <div key={i} style={{ marginBottom: 2 }}>• {w}</div>)}
          </div>
        )}

        {/* Body — scrollable list or git-not-installed message */}
        <div style={{ flex: 1, minHeight: 0, overflow: "auto", position: "relative" }}>
          <div>
            {gitAvailable === false ? (
              <GitNotInstalledMessage />
            ) : loading && commits.length === 0 ? (
              <div style={{ padding: 24, textAlign: "center", color: "#999", fontSize: 13 }}>
                {t("common.loading")}
              </div>
            ) : commits.length === 0 ? (
              <div style={{ padding: 24, textAlign: "center", color: "#999", fontSize: 13 }}>
                {t("history.noHistory")}
              </div>
            ) : (
              commits.map((c) => (
                <div
                  key={c.hash}
                  style={{
                    padding: "10px 12px",
                    borderBottom: "1px solid #f0f0f0",
                    display: "flex",
                    flexDirection: "column",
                    gap: 4,
                  }}
                >
                  {/* Timestamp + HEAD marker */}
                  <div
                    style={{
                      fontSize: 11,
                      color: "#999",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                    }}
                  >
                    <span>{formatTimestamp(c.timestamp, t, i18n.language)}</span>
                    {c.isCurrentHead && (
                      <span style={{ color: "#4caf50", fontWeight: 600, fontSize: 11 }}>
                        {t("history.currentVersion")}
                      </span>
                    )}
                  </div>

                  {/* User-friendly message */}
                  <div style={{ fontSize: 13, color: "#333" }}>{c.userMessage}</div>

                  {/* Action buttons */}
                  <div style={{ display: "flex", gap: 6, marginTop: 2 }}>
                    <button
                      onClick={() => handlePreview(c)}
                      style={{
                        fontSize: 11,
                        padding: "3px 8px",
                        borderRadius: 4,
                        border: "1px solid #1565c0",
                        background: "#fff",
                        color: "#1565c0",
                        cursor: "pointer",
                      }}
                    >
                      {t("history.preview")}
                    </button>
                    {!c.isCurrentHead && (
                      <button
                        onClick={() => setConfirmRevert(c)}
                        style={{
                          fontSize: 11,
                          padding: "3px 8px",
                          borderRadius: 4,
                          border: "1px solid #e65100",
                          background: "#fff",
                          color: "#e65100",
                          cursor: "pointer",
                        }}
                      >
                        {t("history.revert")}
                      </button>
                    )}
                  </div>
                </div>
              ))
            )}

            {/* Load more button */}
            {gitAvailable !== false && commits.length > 0 && commits.length < total && (
              <div style={{ padding: "8px 12px", textAlign: "center" }}>
                <button
                  onClick={() => loadCommits(nextOffset)}
                  disabled={loading}
                  style={{
                    padding: "6px 16px",
                    border: "1px solid #ddd",
                    borderRadius: 14,
                    background: "#f8f8f8",
                    cursor: loading ? "not-allowed" : "pointer",
                    fontSize: 12,
                    color: "#666",
                  }}
                >
                  {loading ? t("common.loading") : t("history.loadMore")}
                </button>
              </div>
            )}
          </div>

          {/* Revert confirmation overlay */}
          {confirmRevert && (
            <div
              style={{
                position: "fixed",
                inset: 0,
                zIndex: 200,
                background: "rgba(255,255,255,0.95)",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                padding: 24,
              }}
            >
              <div style={{ fontSize: 16, fontWeight: 600, marginBottom: 12 }}>
                ⚠️ {t("layout.confirmRevert")}
              </div>
              <div
                style={{
                  fontSize: 14,
                  color: "#555",
                  textAlign: "center",
                  marginBottom: 8,
                }}
              >
                {t("layout.revertTo")}：{confirmRevert.userMessage}
              </div>
              <div style={{ fontSize: 13, color: "#777", marginBottom: 20 }}>
                {t("layout.revertNote")}
              </div>
              <div style={{ display: "flex", gap: 8 }}>
                <button
                  onClick={() => setConfirmRevert(null)}
                  style={{
                    padding: "8px 20px",
                    border: "1px solid #ddd",
                    borderRadius: 4,
                    background: "#fff",
                    cursor: "pointer",
                    fontSize: 14,
                  }}
                >
                  {t("common.cancel")}
                </button>
                <button
                  onClick={handleRevert}
                  disabled={reverting}
                  style={{
                    padding: "8px 20px",
                    border: "none",
                    borderRadius: 4,
                    background: reverting ? "#ccc" : "#e65100",
                    color: "#fff",
                    cursor: reverting ? "not-allowed" : "pointer",
                    fontSize: 14,
                    fontWeight: 600,
                  }}
                >
                  {reverting ? t("layout.reverting") : t("layout.confirmRevert")}
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Footer hint — only show when git is available */}
        {gitAvailable !== false && (
          <div
            style={{
              padding: "8px 16px",
              fontSize: 11,
              color: "#999",
              borderTop: "1px solid #f0f0f0",
              flexShrink: 0,
            }}
          >
            ℹ️ {t("history.revertHint")}
          </div>
        )}
      </div>
    </>
  );
}
