import { useState, useEffect, useCallback, useRef, type MouseEvent as ReactMouseEvent } from "react";
import { useTranslation } from "react-i18next";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkCjkFriendly from "remark-cjk-friendly/parseOnly";
import rehypeKatex from "rehype-katex";
import "katex/dist/katex.min.css";
import { apiGetWrongbook, type WrongBookFileWithCorrectCount, type WrongBookEntryWithCorrectCount } from "../../services/api/index.js";
import { getUserId } from "../../services/config.js";
import type { SelectionContext } from "@knowledge-world/shared";
import { useIsMobile } from "../../contexts/DeviceContext.js";
import { extractDomSelection } from "../../services/selection/dom-selection.js";
import { buildWrongbookSelectionContext } from "../../services/selection/context-builders.js";
import { openSelectionAsk } from "../../services/selection/selection-ask-store.js";
import { getRangeAnchorRect } from "../SelectionMenu/selection-menu-position.js";

// Inline LaTeX-aware markdown renderer for wrongbook fields.
// Uses the same remarkMath + rehypeKatex stack as ChatPanel/MessageContent
// so that $...$ and $$...$$ are rendered as KaTeX instead of raw text.
// The <p> override collapses the default block wrapping into an inline span
// so the surrounding WrongbookViewer layout (flex / line-height) stays intact.
function LatexInline({ text }: { text: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm, remarkMath, remarkCjkFriendly]}
      rehypePlugins={[rehypeKatex]}
      components={{
        p: ({ children }) => <span>{children}</span>,
      }}
    >
      {text}
    </ReactMarkdown>
  );
}

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

interface WrongbookViewerProps {
  nodeId: string;
  onNavigateBack?: () => void;
}

// ---------------------------------------------------------------------------
// Relative time formatting
// ---------------------------------------------------------------------------

function formatRelativeTime(isoDate: string, t: (key: string, options?: Record<string, unknown>) => string): string {
  const now = Date.now();
  const then = new Date(isoDate).getTime();
  const diffMs = now - then;

  if (diffMs < 0) return t("time.justNow");

  const minutes = Math.floor(diffMs / 60000);
  if (minutes < 1) return t("time.justNow");
  if (minutes < 60) return t("time.minutesAgo", { count: minutes });

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t("time.hoursAgo", { count: hours });

  const days = Math.floor(hours / 24);
  if (days < 30) return t("time.daysAgo", { count: days });

  const months = Math.floor(days / 30);
  if (months < 12) return t("wrongbook.monthsAgo", { count: months });

  const years = Math.floor(months / 12);
  return t("wrongbook.yearsAgo", { count: years });
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function WrongbookViewer({ nodeId, onNavigateBack }: WrongbookViewerProps) {
  const { t, i18n } = useTranslation();
  const userId = getUserId();
  const isMobile = useIsMobile();
  const containerRef = useRef<HTMLDivElement>(null);

  const [data, setData] = useState<WrongBookFileWithCorrectCount | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expandedEntries, setExpandedEntries] = useState<Set<string>>(new Set());
  const [activeCategory, setActiveCategory] = useState<string | null>(null);

  // Fetch wrongbook data
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    apiGetWrongbook(userId, nodeId)
      .then((result) => {
        if (!cancelled) {
          setData(result);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : t("wrongbook.loadFailed"));
          setLoading(false);
        }
      });

    return () => { cancelled = true; };
  }, [userId, nodeId]);

  // Toggle entry expand/collapse
  const toggleEntry = useCallback((entryId: string) => {
    setExpandedEntries((prev) => {
      const next = new Set(prev);
      if (next.has(entryId)) {
        next.delete(entryId);
      } else {
        next.add(entryId);
      }
      return next;
    });
  }, []);

  const buildSelectionContext = useCallback((): SelectionContext | null => {
    const root = containerRef.current;
    if (!root) return null;
    const extracted = extractDomSelection(root);
    if (!extracted) return null;
    const selection = window.getSelection();
    const anchorNode = selection?.anchorNode ?? null;
    const startEl = anchorNode
      ? (anchorNode.nodeType === Node.ELEMENT_NODE ? anchorNode as Element : anchorNode.parentElement)
      : null;
    const entryEl = startEl?.closest("[data-wrongbook-entry-id]") ?? null;
    const recordEl = startEl?.closest("[data-wrongbook-record-index]") ?? null;
    const fieldEl = startEl?.closest("[data-wrongbook-field]") ?? null;
    const entryId = entryEl?.getAttribute("data-wrongbook-entry-id") ?? undefined;
    const concept = entryEl?.getAttribute("data-wrongbook-concept") ?? undefined;
    const questionRef = recordEl?.getAttribute("data-wrongbook-question-ref") ?? undefined;
    const recordIndexRaw = recordEl?.getAttribute("data-wrongbook-record-index");
    const questionIndex = recordIndexRaw !== null && recordIndexRaw !== undefined && recordIndexRaw !== ""
      ? Number(recordIndexRaw)
      : undefined;
    const fieldRaw = fieldEl?.getAttribute("data-wrongbook-field");
    const field = fieldRaw === "question" || fieldRaw === "answer" || fieldRaw === "explanation" ? fieldRaw : undefined;
    const headingPath = [concept, questionRef].filter((v): v is string => Boolean(v));
    const questionTitle = headingPath.length > 0 ? headingPath.join(" · ") : undefined;
    return buildWrongbookSelectionContext(extracted, {
      nodeId,
      ...(entryId ? { entryId } : {}),
      ...(questionIndex !== undefined && Number.isFinite(questionIndex) ? { questionIndex } : {}),
      ...(questionTitle ? { questionTitle } : {}),
      ...(field ? { field } : {}),
      ...(headingPath.length > 0 ? { headingPath } : {}),
    });
  }, [nodeId]);

  const handleWrongbookContextMenu = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    const context = buildSelectionContext();
    if (!context) return;
    event.preventDefault();
    const selection = window.getSelection();
    const range = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
    const anchorRect = getRangeAnchorRect(range);
    openSelectionAsk({
      context,
      anchor: { x: event.clientX, y: event.clientY, ...(anchorRect ? { rect: anchorRect } : {}) },
      mode: "menu",
    });
  }, [buildSelectionContext]);

  useEffect(() => {
    if (!isMobile) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        const context = buildSelectionContext();
        if (!context) return;
        const selection = window.getSelection();
        const rect = getRangeAnchorRect(selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null);
        openSelectionAsk({
          context,
          anchor: rect
            ? {
                x: rect.left + rect.width / 2,
                y: rect.bottom,
                rect,
              }
            : { x: 0, y: 0 },
          mode: "pill",
        });
      }, 300);
    };
    document.addEventListener("selectionchange", schedule);
    document.addEventListener("touchend", schedule);
    return () => {
      if (timer) clearTimeout(timer);
      document.removeEventListener("selectionchange", schedule);
      document.removeEventListener("touchend", schedule);
    };
  }, [isMobile, buildSelectionContext]);

  // Derive filtered entries
  const allEntries = data?.entries ?? [];
  const filteredEntries = activeCategory
    ? allEntries.filter((e) => e.concept_category === activeCategory)
    : allEntries;

  const activeEntries = filteredEntries.filter((e) => e.status === "active");
  const clearedEntries = filteredEntries.filter((e) => e.status === "cleared");

  // Derive categories
  const categories = [...new Set(allEntries.map((e) => e.concept_category))].sort();

  // Stats
  const totalActive = allEntries.filter((e) => e.status === "active").length;
  const totalCleared = allEntries.filter((e) => e.status === "cleared").length;
  const totalWrongRecords = allEntries.reduce((sum, e) => sum + e.wrong_records.length, 0);

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  if (loading) {
    return (
      <div style={containerStyle}>
        <div style={loadingStyle}>{t("common.loading")}</div>
      </div>
    );
  }

  if (error) {
    return (
      <div style={containerStyle}>
        <div style={errorStyle}>
          <div>⚠️ {t("wrongbook.loadFailedWithError", { error })}</div>
          <button onClick={() => window.location.reload()} style={retryButtonStyle}>{t("wrongbook.retry")}</button>
        </div>
      </div>
    );
  }

  if (!data || allEntries.length === 0) {
    return (
      <div style={containerStyle}>
        <div style={emptyStyle}>
          <div style={{ fontSize: 48, marginBottom: 16 }}>🎉</div>
          <div style={{ fontSize: 16, color: "#666" }}>{t("wrongbook.empty")}</div>
        </div>
      </div>
    );
  }

  return (
    <div style={containerStyle} ref={containerRef} onContextMenu={handleWrongbookContextMenu}>
      {/* Header */}
      <div style={headerStyle}>
        {onNavigateBack && (
          <button onClick={onNavigateBack} style={backButtonStyle} title={t("common.back")} aria-label={t("common.back")}>
            ←
          </button>
        )}
        <span style={{ fontSize: 18, fontWeight: 600, color: "#333" }}>
          📕 {t("wrongbook.title")}
        </span>
      </div>

      {/* Stats overview */}
      <div style={statsContainerStyle}>
        <div style={statBoxStyle}>
          <div style={statIconStyle}>⚠️</div>
          <div style={statNumberStyle}>{totalActive}</div>
          <div style={statLabelStyle}>{t("wrongbook.weakPoints")}</div>
        </div>
        <div style={statBoxStyle}>
          <div style={statIconStyle}>✅</div>
          <div style={statNumberStyle}>{totalCleared}</div>
          <div style={statLabelStyle}>{t("wrongbook.mastered")}</div>
        </div>
        <div style={statBoxStyle}>
          <div style={statIconStyle}>📝</div>
          <div style={statNumberStyle}>{totalWrongRecords}</div>
          <div style={statLabelStyle}>{t("wrongbook.totalWrong")}</div>
        </div>
      </div>

      {/* Category filters */}
      {categories.length > 1 && (
        <div style={filterContainerStyle}>
          <button
            onClick={() => setActiveCategory(null)}
            style={filterButtonStyle(activeCategory === null)}
          >
            {t("wrongbook.all")}
          </button>
          {categories.map((cat) => {
            const count = allEntries.filter((e) => e.concept_category === cat && e.status === "active").length;
            return (
              <button
                key={cat}
                onClick={() => setActiveCategory(cat === activeCategory ? null : cat)}
                style={filterButtonStyle(activeCategory === cat)}
              >
                {cat} ({count})
              </button>
            );
          })}
        </div>
      )}

      {/* Active (weak) concepts */}
      {activeEntries.length > 0 && (
        <div style={sectionStyle}>
          <div style={sectionHeaderStyle("active")}>⚠️ {t("wrongbook.weakConcepts")}</div>
          {activeEntries.map((entry) => (
            <EntryCard
              key={entry.entry_id}
              entry={entry}
              expanded={expandedEntries.has(entry.entry_id)}
              onToggle={() => toggleEntry(entry.entry_id)}
            />
          ))}
        </div>
      )}

      {/* Cleared (graduated) concepts */}
      {clearedEntries.length > 0 && (
        <div style={sectionStyle}>
          <div style={sectionHeaderStyle("cleared")}>✅ {t("wrongbook.masteredGraduated")}</div>
          {clearedEntries.map((entry) => (
            <EntryCard
              key={entry.entry_id}
              entry={entry}
              expanded={expandedEntries.has(entry.entry_id)}
              onToggle={() => toggleEntry(entry.entry_id)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// EntryCard sub-component
// ---------------------------------------------------------------------------

function EntryCard({
  entry,
  expanded,
  onToggle,
}: {
  entry: WrongBookEntryWithCorrectCount;
  expanded: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  const isCleared = entry.status === "cleared";

  return (
    <div
      style={entryContainerStyle}
      data-wrongbook-entry-id={entry.entry_id}
      data-wrongbook-concept={entry.concept}
    >
      {/* Collapsed header */}
      <div style={entryHeaderStyle} onClick={onToggle}>
        <span style={entryExpandIconStyle(expanded)}>
          {expanded ? "▾" : "▸"}
        </span>
        <span style={entryConceptStyle(isCleared)}>{entry.concept}</span>
        <span style={entryMetaStyle}>
          {isCleared
            ? t("wrongbook.correctCountGraduated", { count: entry.correct_count })
            : t("wrongbook.wrongCountTime", { count: entry.wrong_count, time: formatRelativeTime(entry.last_wrong_at, t) })
          }
        </span>
      </div>

      {/* Expanded content */}
      {expanded && (
        <div style={entryContentStyle}>
          {entry.wrong_records.map((record, idx) => (
            <div
              key={`${record.exam_node_id}-${record.question_ref}-${idx}`}
              style={recordStyle}
              data-wrongbook-record-index={idx}
              data-wrongbook-question-ref={record.question_ref}
            >
              {/* Question text (stem) — LaTeX-aware */}
              {record.question_text ? (
                <div style={questionTextStyle} data-wrongbook-field="question"><LatexInline text={`${record.question_ref}. ${record.question_text}`} /></div>
              ) : (
                <div style={questionTextStyle} data-wrongbook-field="question"><LatexInline text={record.question_ref + "."} /> <span style={questionUnavailableStyle}>({t("wrongbook.questionUnavailable")})</span></div>
              )}

              {/* Options with user/correct annotations */}
              {(record.options?.length ?? 0) > 0 && (
                <div style={optionsContainerStyle} data-wrongbook-field="question">
                  {record.options!.map((opt) => {
                    const isUserAnswer = isOptionSelected(opt, record.user_answer);
                    const isCorrectAnswer = isOptionSelected(opt, record.correct_answer);
                    return (
                      <div key={opt} style={optionItemStyle(isUserAnswer, isCorrectAnswer)}>
                        {isUserAnswer && !isCorrectAnswer && "❌ "}
                        {isCorrectAnswer && "✅ "}
                        {!isUserAnswer && !isCorrectAnswer && "   "}
                        <LatexInline text={opt} />
                        {isUserAnswer && !isCorrectAnswer && <span style={optionAnnotationStyle}> ← {t("wrongbook.yourAnswer")}</span>}
                        {isCorrectAnswer && <span style={optionAnnotationStyle}> ← {t("wrongbook.correctAnswer")}</span>}
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Answer summary line — LaTeX-aware */}
              <div style={recordHeaderStyle} data-wrongbook-field="answer">
                <span style={recordAnswerStyle}>
                  {t("wrongbook.youAnswered")} <span style={userAnswerStyle}><LatexInline text={formatAnswer(record.user_answer, t)} /></span>
                  {" → "}
                  {t("wrongbook.correct")} <span style={correctAnswerStyle}><LatexInline text={formatAnswer(record.correct_answer, t)} /></span>
                </span>
              </div>
              <div style={recordAnalysisStyle} data-wrongbook-field="explanation"><span>💡 </span><LatexInline text={record.analysis} /></div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

function formatAnswer(answer: string | string[], t: (key: string, options?: Record<string, unknown>) => string): string {
  if (Array.isArray(answer)) {
    return answer.length === 0 ? t("wrongbook.noAnswer") : answer.join(", ");
  }
  return answer === "" ? t("wrongbook.noAnswer") : answer;
}

/** Check if an option label (e.g. "A. 2/5") matches a given answer value (e.g. "A") */
function isOptionSelected(option: string, answer: string | string[]): boolean {
  const answers = Array.isArray(answer) ? answer : [answer];
  // Extract the option letter prefix (e.g. "A" from "A. 2/5")
  const letterMatch = option.match(/^([A-Za-z])[.)]\s*/);
  const letter = letterMatch ? letterMatch[1].toUpperCase() : null;
  return answers.some((a) => {
    const aUpper = a.toUpperCase();
    // Match by letter prefix
    if (letter && aUpper === letter) return true;
    // Match by full option text (for text/textarea where answer is the text itself)
    if (option.trim().toLowerCase() === a.trim().toLowerCase()) return true;
    return false;
  });
}

// ---------------------------------------------------------------------------
// Styles
// ---------------------------------------------------------------------------

const containerStyle: React.CSSProperties = {
  width: "100%",
  height: "100%",
  overflow: "auto",
  padding: "20px 24px",
  boxSizing: "border-box",
  fontFamily: "system-ui, -apple-system, sans-serif",
  backgroundColor: "#fff",
};

const headerStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  marginBottom: 20,
};

const backButtonStyle: React.CSSProperties = {
  border: "none",
  background: "transparent",
  cursor: "pointer",
  fontSize: 18,
  padding: "4px 8px",
  color: "#666",
};

const statsContainerStyle: React.CSSProperties = {
  display: "flex",
  gap: 12,
  marginBottom: 20,
};

const statBoxStyle: React.CSSProperties = {
  flex: 1,
  padding: "12px 16px",
  borderRadius: 8,
  backgroundColor: "#f5f5f5",
  textAlign: "center",
};

const statIconStyle: React.CSSProperties = {
  fontSize: 20,
  marginBottom: 4,
};

const statNumberStyle: React.CSSProperties = {
  fontSize: 24,
  fontWeight: 700,
  color: "#333",
};

const statLabelStyle: React.CSSProperties = {
  fontSize: 12,
  color: "#888",
  marginTop: 2,
};

const filterContainerStyle: React.CSSProperties = {
  display: "flex",
  gap: 8,
  marginBottom: 20,
  flexWrap: "wrap",
};

const filterButtonStyle = (active: boolean): React.CSSProperties => ({
  padding: "6px 14px",
  borderRadius: 16,
  border: `1px solid ${active ? "#4a90d9" : "#ddd"}`,
  backgroundColor: active ? "#4a90d9" : "#fff",
  color: active ? "#fff" : "#666",
  fontSize: 13,
  cursor: "pointer",
  fontWeight: active ? 500 : 400,
});

const sectionStyle: React.CSSProperties = {
  marginBottom: 20,
};

const sectionHeaderStyle = (status: "active" | "cleared"): React.CSSProperties => ({
  fontSize: 14,
  fontWeight: 600,
  color: status === "active" ? "#e65100" : "#2e7d32",
  marginBottom: 12,
  paddingBottom: 6,
  borderBottom: `1px solid ${status === "active" ? "#ffe0b2" : "#c8e6c9"}`,
});

const entryContainerStyle: React.CSSProperties = {
  marginBottom: 8,
  borderRadius: 6,
  border: "1px solid #eee",
  backgroundColor: "#fafafa",
};

const entryHeaderStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  padding: "10px 14px",
  cursor: "pointer",
  userSelect: "none",
};

const entryExpandIconStyle = (expanded: boolean): React.CSSProperties => ({
  fontSize: 12,
  color: "#999",
  transition: "transform 0.15s",
  transform: expanded ? "rotate(0deg)" : "rotate(0deg)",
});

const entryConceptStyle = (isCleared: boolean): React.CSSProperties => ({
  fontSize: 14,
  fontWeight: 500,
  color: isCleared ? "#2e7d32" : "#333",
  flex: 1,
});

const entryMetaStyle: React.CSSProperties = {
  fontSize: 12,
  color: "#999",
  whiteSpace: "nowrap",
};

const entryContentStyle: React.CSSProperties = {
  padding: "0 14px 12px 32px",
};

const recordStyle: React.CSSProperties = {
  marginBottom: 10,
  padding: "8px 12px",
  borderRadius: 4,
  backgroundColor: "#fff",
  borderLeft: "3px solid #ff9800",
};

const recordHeaderStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  marginBottom: 4,
  fontSize: 13,
};

const questionTextStyle: React.CSSProperties = {
  fontSize: 14,
  fontWeight: 500,
  color: "#333",
  marginBottom: 6,
  lineHeight: 1.5,
};

const questionUnavailableStyle: React.CSSProperties = {
  fontSize: 13,
  color: "#999",
  fontStyle: "italic",
};

const optionsContainerStyle: React.CSSProperties = {
  marginBottom: 8,
  paddingLeft: 12,
};

const optionItemStyle = (isUserAnswer: boolean, isCorrectAnswer: boolean): React.CSSProperties => ({
  fontSize: 13,
  lineHeight: 1.6,
  padding: "2px 0",
  color: isUserAnswer && !isCorrectAnswer ? "#e65100" : isCorrectAnswer ? "#2e7d32" : "#555",
  fontWeight: isUserAnswer || isCorrectAnswer ? 500 : 400,
});

const optionAnnotationStyle: React.CSSProperties = {
  fontSize: 11,
  color: "#999",
  marginLeft: 4,
};

const recordAnswerStyle: React.CSSProperties = {
  color: "#666",
  flex: 1,
};

const userAnswerStyle: React.CSSProperties = {
  color: "#e65100",
  fontWeight: 500,
};

const correctAnswerStyle: React.CSSProperties = {
  color: "#2e7d32",
  fontWeight: 500,
};

const recordAnalysisStyle: React.CSSProperties = {
  fontSize: 12,
  color: "#888",
  lineHeight: 1.5,
  paddingLeft: 36,
};

const loadingStyle: React.CSSProperties = {
  textAlign: "center",
  padding: 40,
  color: "#999",
  fontSize: 14,
};

const errorStyle: React.CSSProperties = {
  textAlign: "center",
  padding: 40,
  color: "#d32f2f",
  fontSize: 14,
};

const retryButtonStyle: React.CSSProperties = {
  marginTop: 12,
  padding: "8px 20px",
  border: "1px solid #ddd",
  borderRadius: 6,
  backgroundColor: "#fff",
  cursor: "pointer",
  fontSize: 13,
  color: "#333",
};

const emptyStyle: React.CSSProperties = {
  textAlign: "center",
  padding: "60px 20px",
};
