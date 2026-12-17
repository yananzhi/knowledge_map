import { useState, useRef, useEffect } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { SessionMeta } from "@knowledge-world/shared";

interface SessionListProps {
  sessions: SessionMeta[];
  activeSessionId: string | null;
  onSessionSelect: (id: string) => void;
  onSessionDelete: (id: string) => void;
  onNewSession: () => void;
  onSessionTitleUpdate: (id: string, title: string) => void;
  collapsed: boolean;
  onToggleCollapse: () => void;
  /**
   * Phase5（标题 ▾ 下拉 popover）：后台 batch 任务指示。
   * runningCount > 0 时 ▾ 按钮高亮 + badge；缺席（旧调用方）⇒ 不渲染该按钮。
   * terminalStatus：该会话最新 batch 已终态（completed/failed/interrupted）时透传，
   * 无在跑但有终态 ⇒ ▾ 可点 + 绿点（completed）/红点（失败系），点开看终态树；
   * 两者都无 ⇒ 置灰不可点。
   */
  batchRunningCount?: number;
  batchTerminalStatus?: string | null;
  batchPanelOpen?: boolean;
  onToggleBatchPanel?: () => void;
}

function relativeTime(t: TFunction, locale: string, isoStr: string): string {
  const now = Date.now();
  const then = new Date(isoStr).getTime();
  const diffSec = Math.floor((now - then) / 1000);
  if (diffSec < 60) return t("time.justNow");
  if (diffSec < 3600) return t("time.minutesAgo", { count: Math.floor(diffSec / 60) });
  if (diffSec < 86400) return t("time.hoursAgo", { count: Math.floor(diffSec / 3600) });
  if (diffSec < 604800) return t("time.daysAgo", { count: Math.floor(diffSec / 86400) });
  return new Date(isoStr).toLocaleDateString(locale);
}

function formatPlaceholderTitle(t: TFunction, locale: string, isoStr?: string): string {
  if (!isoStr) return t("chat.newSession");
  const d = new Date(isoStr);
  return d.toLocaleString(locale, { year: "numeric", month: "long", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function SessionList({
  sessions,
  activeSessionId,
  onSessionSelect,
  onSessionDelete,
  onNewSession,
  onSessionTitleUpdate,
  collapsed,
  onToggleCollapse,
  batchRunningCount,
  batchTerminalStatus,
  batchPanelOpen,
  onToggleBatchPanel,
}: SessionListProps) {
  const { t, i18n } = useTranslation();
  const nonArchived = sessions.filter((s) => !s.archived);

  // Inline editing state
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  // Focus input when entering edit mode
  useEffect(() => {
    if (editingSessionId && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [editingSessionId]);

  const startEditing = (sessionId: string, currentTitle: string | undefined) => {
    setEditingSessionId(sessionId);
    setEditTitle(currentTitle || "");
  };

  const saveEdit = () => {
    if (editingSessionId && editTitle.trim()) {
      onSessionTitleUpdate(editingSessionId, editTitle.trim());
    }
    setEditingSessionId(null);
    setEditTitle("");
  };

  const cancelEdit = () => {
    setEditingSessionId(null);
    setEditTitle("");
  };

  return (
    <div>
      {/* Header: always visible, replaces Layout's "AI助手" header */}
      <div
        style={{
          padding: "0 12px",
          height: 32,
          boxSizing: "border-box",
          borderBottom: "1px solid #e0e0e0",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          cursor: "pointer",
          userSelect: "none",
          fontSize: 14,
          fontWeight: 600,
          flexShrink: 0,
        }}
        onClick={onToggleCollapse}
      >
        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {activeSessionId
            ? (sessions.find((s) => s.id === activeSessionId)?.title || formatPlaceholderTitle(t, i18n.language, sessions.find((s) => s.id === activeSessionId)?.created_at))
            : t("chat.newSession")}
        </span>
        <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
          {/* Phase5：后台 batch 任务 ▾ 下拉（有 running 高亮 + badge；无在跑但有终态
              ⇒ 绿点 completed / 红点 failed·interrupted，可点开看终态树；都没有 ⇒ 置灰；缺席不渲染） */}
          {onToggleBatchPanel && (() => {
            const runningActive = (batchRunningCount ?? 0) > 0;
            const terminal = !runningActive ? (batchTerminalStatus ?? null) : null;
            const interactive = runningActive || terminal !== null;
            const dotColor = terminal === "completed" ? "#16a34a" : "#dc2626";
            return (
              <button
                onClick={(e) => { e.stopPropagation(); onToggleBatchPanel(); }}
                title={t("batch.panelTitle")}
                aria-label={t("batch.panelTitle")}
                aria-expanded={batchPanelOpen === true}
                data-testid="batch-panel-toggle"
                disabled={!interactive}
                style={{
                  minWidth: 22,
                  height: 22,
                  padding: "0 4px",
                  border: "none",
                  borderRadius: 4,
                  background: batchPanelOpen ? "#e6f0ff" : "transparent",
                  cursor: interactive ? "pointer" : "default",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  color: runningActive ? "#2563eb" : (terminal !== null ? dotColor : "#bbb"),
                  fontSize: 12,
                  lineHeight: "22px",
                  position: "relative",
                }}
              >
                ▾
                {runningActive && (
                  <span
                    data-testid="batch-panel-badge"
                    style={{
                      position: "absolute",
                      top: -4,
                      right: -4,
                      minWidth: 14,
                      height: 14,
                      borderRadius: 7,
                      background: "#2563eb",
                      color: "#fff",
                      fontSize: 10,
                      lineHeight: "14px",
                      textAlign: "center",
                      padding: "0 3px",
                      boxSizing: "border-box",
                    }}
                  >
                    {batchRunningCount}
                  </span>
                )}
                {terminal !== null && (
                  <span
                    data-testid="batch-panel-dot"
                    data-status={terminal}
                    style={{
                      position: "absolute",
                      top: -2,
                      right: -2,
                      width: 8,
                      height: 8,
                      borderRadius: 4,
                      background: dotColor,
                    }}
                  />
                )}
              </button>
            );
          })()}
          <button
            onClick={(e) => { e.stopPropagation(); onNewSession(); }}
            title={t("session.newSession")}
            aria-label={t("session.newSession")}
            style={{
              width: 22,
              height: 22,
              padding: 0,
              border: "none",
              borderRadius: 4,
              background: "transparent",
              cursor: "pointer",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: "#666",
              fontSize: 18,
              lineHeight: "22px",
            }}
          >
            +
          </button>
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="#666"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            style={{ transform: collapsed ? "none" : "rotate(180deg)", transition: "transform 0.2s" }}
          >
            <polyline points="6 9 12 15 18 9" />
          </svg>
        </div>
      </div>

      {/* Expanded session list */}
      {!collapsed && (
        <div
          style={{
            maxHeight: 240,
            overflowY: "auto",
            borderBottom: "1px solid #e0e0e0",
            padding: "4px 8px",
            flexShrink: 0,
          }}
        >
          {nonArchived.length === 0 && (
            <div style={{ color: "#999", fontSize: 13, textAlign: "center", padding: 12 }}>
              {t("session.noSessions")}
            </div>
          )}
          {nonArchived.map((s) => {
            const isActive = s.id === activeSessionId;
            const isEditing = editingSessionId === s.id;
            const isUserTitle = s.title_source === "user";
            return (
              <div
                key={s.id}
                onClick={() => { if (!isEditing) onSessionSelect(s.id); }}
                style={{
                  padding: "6px 10px",
                  borderRadius: 6,
                  borderLeft: isActive ? "3px solid #4a90d9" : "3px solid transparent",
                  marginBottom: 2,
                  backgroundColor: isActive ? "#f0f7ff" : "transparent",
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  cursor: isEditing ? "default" : "pointer",
                  fontSize: 13,
                }}
              >
                <div style={{ flex: 1, minWidth: 0 }}>
                  {isEditing ? (
                    <input
                      ref={inputRef}
                      value={editTitle}
                      onChange={(e) => setEditTitle(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          saveEdit();
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          cancelEdit();
                        }
                      }}
                      onBlur={saveEdit}
                      style={{
                        width: "100%",
                        padding: "2px 4px",
                        border: "1px solid #4a90d9",
                        borderRadius: 3,
                        fontSize: 13,
                        outline: "none",
                        boxSizing: "border-box",
                      }}
                    />
                  ) : (
                    <div
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        startEditing(s.id, s.title);
                      }}
                      style={{
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                        // User-set titles are bolder/darker to distinguish from LLM titles
                        fontWeight: isUserTitle ? 700 : (isActive ? 600 : 400),
                        color: isUserTitle ? "#1a1a1a" : undefined,
                      }}
                    >
                      {s.title || formatPlaceholderTitle(t, i18n.language, s.created_at)}
                    </div>
                  )}
                  <div style={{ fontSize: 11, color: "#999" }}>
                    {t("session.messageCount", { count: s.message_count })} · {relativeTime(t, i18n.language, s.updated_at)}
                  </div>
                </div>
                {/* Pencil icon: always visible for editing, hover highlights */}
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    if (isEditing) {
                      saveEdit();
                    } else {
                      startEditing(s.id, s.title);
                    }
                  }}
                  style={{
                    width: 20,
                    height: 20,
                    padding: 0,
                    border: "none",
                    background: "transparent",
                    cursor: "pointer",
                    color: isEditing ? "#4a90d9" : "#bbb",
                    fontSize: 12,
                    flexShrink: 0,
                    borderRadius: 3,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    transition: "color 0.15s",
                  }}
                  title={t("session.rename")}
                  aria-label={t("session.rename")}
                  onMouseEnter={(e) => { (e.currentTarget as HTMLButtonElement).style.color = "#666"; }}
                  onMouseLeave={(e) => {
                    (e.currentTarget as HTMLButtonElement).style.color = isEditing ? "#4a90d9" : "#bbb";
                  }}
                >
                  {/* Pencil/edit SVG icon */}
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M17 3a2.85 2.85 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
                    <path d="m15 5 4 4" />
                  </svg>
                </button>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    onSessionDelete(s.id);
                  }}
                  style={{
                    width: 20,
                    height: 20,
                    padding: 0,
                    border: "none",
                    background: "transparent",
                    cursor: "pointer",
                    color: isEditing ? "#4a90d9" : "#bbb",
                    fontSize: 12,
                    flexShrink: 0,
                    borderRadius: 3,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    transition: "color 0.15s",
                  }}
                  title={t("session.delete")}
                  aria-label={t("session.delete")}
                  onMouseEnter={(e) => { (e.currentTarget as HTMLButtonElement).style.color = "#d32f2f"; }}
                  onMouseLeave={(e) => {
                    (e.currentTarget as HTMLButtonElement).style.color = isEditing ? "#4a90d9" : "#bbb";
                  }}
                >
                  {/* Trash/delete SVG icon */}
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M3 6h18" />
                    <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
                    <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
                    <line x1="10" y1="11" x2="10" y2="17" />
                    <line x1="14" y1="11" x2="14" y2="17" />
                  </svg>
                </button>
              </div>
            );
          })}
          <button
            onClick={onNewSession}
            style={{
              width: "100%",
              padding: "8px 0",
              marginTop: 4,
              border: "1px dashed #ccc",
              borderRadius: 6,
              background: "transparent",
              cursor: "pointer",
              fontSize: 13,
              color: "#666",
            }}
          >
            + {t("chat.newSession")}
          </button>
        </div>
      )}
    </div>
  );
}
