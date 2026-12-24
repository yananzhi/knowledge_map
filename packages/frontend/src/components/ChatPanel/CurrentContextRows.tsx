import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ChatContextCandidate, ChatContextSnapshot, ChatContextType } from "../../services/chat/current-context-store.js";
import { candidateKey } from "../../services/chat/current-context-store.js";
import "./CurrentContextRows.css";

const TYPES: readonly ChatContextType[] = ["note", "page", "exam"];

export interface CurrentContextRowsProps {
  snapshot: ChatContextSnapshot;
  onSelect: (type: ChatContextType, key: string | null) => void;
  onClear: (type: ChatContextType) => void;
}

function formatRecentTime(openedAt: number, now: number): string {
  const diffMs = Math.max(0, now - openedAt);
  const minutes = Math.floor(diffMs / 60000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days === 1) return "昨天";
  if (days < 7) return `${days} 天前`;
  return `${Math.floor(days / 7)} 周前`;
}

function NoteIcon() {
  return (
    <svg className="kw-ctx-ic" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6 3h8l5 5v13H6z M14 3v5h5 M9 12h6 M9 16h4" />
    </svg>
  );
}

function BookIcon() {
  return (
    <svg className="kw-ctx-ic" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 6c-2-1.6-4.8-2-8-2v13c3.2 0 6 .4 8 2 2-1.6 4.8-2 8-2V4c-3.2 0-6 .4-8 2z M12 6v13" />
    </svg>
  );
}

function ExamIcon() {
  return (
    <svg className="kw-ctx-ic" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 4H6v17h12V4h-2 M9 3h6v3H9z M9 11l2 2 4-4 M9 17h6" />
    </svg>
  );
}

function TypeIcon({ type }: { type: ChatContextType }) {
  if (type === "note") return <NoteIcon />;
  if (type === "page") return <BookIcon />;
  return <ExamIcon />;
}

function ChevronIcon() {
  return (
    <svg className="kw-ctx-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

function XIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6 6l12 12M18 6 6 18" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m4 12 5 5L20 6" />
    </svg>
  );
}

/** 输入区底部三行：当前笔记 / 当前学习页面 / 当前考试（可同时存在、可切换、可清空显示为空）。 */
export function CurrentContextRows({ snapshot, onSelect, onClear }: CurrentContextRowsProps) {
  const { t } = useTranslation();
  const [openType, setOpenType] = useState<ChatContextType | null>(null);
  const triggerRefs = useRef<Record<ChatContextType, HTMLButtonElement | null>>({ note: null, page: null, exam: null });
  const now = Date.now();

  useEffect(() => {
    if (!openType) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      const previous = openType;
      setOpenType(null);
      triggerRefs.current[previous]?.focus();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [openType]);

  const labelFor = (type: ChatContextType): string => t(`chat.currentContext.${type}`);
  const selectedKeyFor = (type: ChatContextType): string | null => {
    const item = snapshot[type];
    return item ? candidateKey(item) : null;
  };

  return (
    <div className="kw-ctx-bar" role="group" aria-label={t("chat.currentContext.bar")}>
      {TYPES.map((type) => {
        const item: ChatContextCandidate | null = snapshot[type];
        const label = labelFor(type);
        const isOpen = openType === type;
        const recent = snapshot.recent[type] as ChatContextCandidate[];
        const selectedKey = selectedKeyFor(type);
        const mainTitle = item
          ? t("chat.currentContext.switchTitle", { label, title: item.title })
          : t("chat.currentContext.selectTitle", { label });
        return (
          <div
            key={type}
            className={`kw-ctx-row${isOpen ? " is-open" : ""}${item ? "" : " is-empty"}`}
            data-testid={`current-context-row-${type}`}
          >
            <button
              type="button"
              className="kw-ctx-main"
              data-testid={`current-context-trigger-${type}`}
              ref={(el) => { triggerRefs.current[type] = el; }}
              aria-haspopup="listbox"
              aria-expanded={isOpen}
              title={mainTitle}
              onClick={() => setOpenType((prev) => (prev === type ? null : type))}
            >
              <span className="kw-ctx-icon"><TypeIcon type={type} /></span>
              <span className="kw-ctx-label">{label}：</span>
              <span className={`kw-ctx-value${item ? "" : " empty"}`}>{item ? item.title : t("chat.currentContext.empty")}</span>
              <ChevronIcon />
            </button>
            {item && (
              <button
                type="button"
                className="kw-ctx-clear"
                data-testid={`current-context-clear-${type}`}
                aria-label={t("chat.currentContext.clearAria", { label })}
                title={t("chat.currentContext.clearAria", { label })}
                onClick={() => {
                  onClear(type);
                  setOpenType((prev) => (prev === type ? null : prev));
                }}
              >
                <XIcon />
              </button>
            )}

            {isOpen && (
              <>
                <div className="kw-ctx-menu-backdrop" data-testid="current-context-backdrop" onClick={() => setOpenType(null)} />
                <div
                  className="kw-ctx-menu"
                  data-testid={`current-context-menu-${type}`}
                  role="listbox"
                  aria-label={t("chat.currentContext.selectTitle", { label })}
                >
                  <div className="kw-ctx-menu-heading"><TypeIcon type={type} /><span>{label}</span></div>
                  <div className="kw-ctx-menu-hint">{t("chat.currentContext.menuHint")}</div>
                  {recent.map((candidate) => {
                    const key = candidateKey(candidate);
                    const selected = key === selectedKey;
                    return (
                      <button
                        key={key}
                        type="button"
                        className={`kw-ctx-option${selected ? " selected" : ""}`}
                        data-testid={`current-context-option-${type}-${candidate.kind === "note" ? candidate.noteUid : candidate.htmlFile}`}
                        role="option"
                        aria-selected={selected}
                        onClick={() => {
                          onSelect(type, key);
                          setOpenType(null);
                        }}
                      >
                        <TypeIcon type={type} />
                        <span className="kw-ctx-option-label">{candidate.title}</span>
                        <span className="kw-ctx-option-time">{formatRecentTime(candidate.openedAt, now)}</span>
                        <span className="kw-ctx-option-check"><CheckIcon /></span>
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    className={`kw-ctx-option kw-ctx-option-none${selectedKey === null ? " selected" : ""}`}
                    data-testid={`current-context-option-${type}-none`}
                    role="option"
                    aria-selected={selectedKey === null}
                    onClick={() => {
                      onSelect(type, null);
                      setOpenType(null);
                    }}
                  >
                    <XIcon />
                    <span className="kw-ctx-option-label">{t("chat.currentContext.noneOption")}</span>
                    <span className="kw-ctx-option-check"><CheckIcon /></span>
                  </button>
                </div>
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}
