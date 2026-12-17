import { useState, useEffect, useRef, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { useIsMobile } from "../../contexts/DeviceContext.js";
import { useStatusColors } from "../../contexts/ColorSchemeContext.js";
import type { KnowledgeNode } from "@knowledge-world/shared";
import type { ContentSearchMode, ContentSearchResult } from "../../services/api/index.js";

/** Node data shape returned by getNodesForSearch() */
type SearchableNode = KnowledgeNode & { has_html: boolean; has_note?: boolean; html_file?: string };

interface NodeSearchProps {
  open: boolean;
  onClose: () => void;
  getNodesForSearch: () => Record<string, SearchableNode>;
  onSelectNode: (nodeId: string) => void;
  /** 笔记标题命中：直接打开 / 只读打开。 */
  onOpenNote?: (nodeId: string, readOnly: boolean) => void;
  /** 内容全文检索回调；不传则只搜节点标题（向后兼容） */
  onSearchContent?: (q: string, mode: ContentSearchMode) => Promise<ContentSearchResult[]>;
  /**
   * 点击**正文命中**条目（`search.contentHits` 区）时回调，回传整条结果（含 `htmlFile`）。
   * 不传时回退为 `onSelectNode(r.nodeId)`（保持旧行为 ⇒ 向后兼容，既有测试不受影响）。
   * 见 plan/tmp/2026-09-19-content-search-open-file-design.md（BE-1）。
   */
  onSelectContent?: (r: ContentSearchResult) => void;
}

interface TitleResult {
  id: string;
  label: string;
  status: string;
  node_type: string;
  breadcrumb: string;
  has_note: boolean;
  score: number;
}

const MAX_RESULTS = 20;
const DEBOUNCE_MS = 150;
const HIT_OPEN = "{{hit}}";
const HIT_CLOSE = "{{/hit}}";

function searchNodes(
  nodes: Record<string, SearchableNode>,
  query: string,
  mode: ContentSearchMode,
): TitleResult[] {
  const q = query.toLowerCase();
  const candidates: TitleResult[] = [];

  // 按 mode 拆分查询词
  // - exact: 整串当作一个 needle
  // - all/any: 按空格拆词，all 需全命中，any 任一命中
  const needles = mode === "exact" ? [q] : q.split(/\s+/).filter(Boolean);

  for (const [id, node] of Object.entries(nodes)) {
    if (id === "root") continue;
    const label = node.label.toLowerCase();

    // 命中判断 + 打分（精确=3 / 前缀=2 / 子串=1），按 needle 中的最高分累计
    let totalScore = 0;
    if (mode === "all") {
      // 所有词都必须命中，否则整条丢弃
      let allHit = true;
      for (const needle of needles) {
        const s = scoreMatch(label, needle);
        if (s === 0) { allHit = false; break; }
        totalScore += s;
      }
      if (!allHit) continue;
    } else {
      // any / exact: 任一 needle 命中即可
      let best = 0;
      for (const needle of needles) {
        const s = scoreMatch(label, needle);
        if (s > best) best = s;
      }
      if (best === 0) continue;
      totalScore = best;
    }

    const breadcrumb = buildBreadcrumb(nodes, id);
    candidates.push({
      id,
      label: node.label,
      status: node.status,
      node_type: node.node_type,
      breadcrumb,
      has_note: node.has_note === true,
      score: totalScore,
    });
  }

  // Sort by score descending, then alphabetically by label
  candidates.sort((a, b) => a.score !== b.score ? b.score - a.score : a.label.localeCompare(b.label));
  return candidates.slice(0, MAX_RESULTS);
}

/** 单 needle 在 label 上的打分：精确=3 / 前缀=2 / 子串=1 / 不中=0 */
function scoreMatch(label: string, needle: string): number {
  if (label === needle) return 3;
  if (label.startsWith(needle)) return 2;
  if (label.includes(needle)) return 1;
  return 0;
}

function buildBreadcrumb(nodes: Record<string, SearchableNode>, nodeId: string): string {
  const parts: string[] = [];
  let currentId: string | undefined = nodeId;
  const visited = new Set<string>();

  while (currentId && !visited.has(currentId)) {
    visited.add(currentId);
    const node: SearchableNode | undefined = nodes[currentId];
    if (!node) break;
    parts.unshift(node.label);
    currentId = node.parent;
  }

  return parts.join(" > ");
}

/** Bold the matching substring within a label */
function HighlightedLabel({ label, query }: { label: string; query: string }): React.ReactElement {
  if (!query) return <span>{label}</span>;

  const lowerLabel = label.toLowerCase();
  const lowerQuery = query.toLowerCase();
  const idx = lowerLabel.indexOf(lowerQuery);
  if (idx === -1) return <span>{label}</span>;

  return (
    <span>
      {label.slice(0, idx)}
      <strong style={{ color: "#1a73e8" }}>{label.slice(idx, idx + query.length)}</strong>
      {label.slice(idx + query.length)}
    </span>
  );
}

/** Render a snippet string with {{hit}}...{{/hit}} markers as highlighted <mark>. */
function HighlightedSnippet({ snippet }: { snippet: string }): React.ReactElement {
  if (!snippet) return <span />;
  const parts: React.ReactNode[] = [];
  let rest = snippet;
  let key = 0;
  while (rest.length > 0) {
    const openIdx = rest.indexOf(HIT_OPEN);
    if (openIdx === -1) {
      parts.push(<span key={key++}>{rest}</span>);
      break;
    }
    if (openIdx > 0) parts.push(<span key={key++}>{rest.slice(0, openIdx)}</span>);
    const afterOpen = rest.slice(openIdx + HIT_OPEN.length);
    const closeIdx = afterOpen.indexOf(HIT_CLOSE);
    if (closeIdx === -1) {
      parts.push(<mark key={key++} style={{ background: "#fff3cd", padding: "0 2px" }}>{afterOpen}</mark>);
      break;
    }
    parts.push(<mark key={key++} style={{ background: "#fff3cd", padding: "0 2px" }}>{afterOpen.slice(0, closeIdx)}</mark>);
    rest = afterOpen.slice(closeIdx + HIT_CLOSE.length);
  }
  return <span>{parts}</span>;
}

/** 友好布尔 mode 切换按钮组（桌面/移动共用） */
function ModeToggle({ mode, onChange }: { mode: ContentSearchMode; onChange: (m: ContentSearchMode) => void }): React.ReactElement {
  const { t } = useTranslation();
  const MODE_OPTIONS: { value: ContentSearchMode; label: string; title: string }[] = [
    { value: "all", label: t("search.modeAll"), title: t("search.modeAllTitle") },
    { value: "any", label: t("search.modeAny"), title: t("search.modeAnyTitle") },
    { value: "exact", label: t("search.modeExact"), title: t("search.modeExactTitle") },
  ];
  return (
    <div style={{ display: "flex", gap: 4, padding: "4px 8px", flexShrink: 0 }}>
      {MODE_OPTIONS.map((opt) => {
        const active = mode === opt.value;
        return (
          <button
            key={opt.value}
            onClick={() => onChange(opt.value)}
            title={opt.title}
            style={{
              padding: "2px 8px",
              fontSize: 12,
              border: active ? "1px solid #1a73e8" : "1px solid #ddd",
              borderRadius: 4,
              background: active ? "#e8f0fe" : "#fff",
              color: active ? "#1a73e8" : "#666",
              cursor: "pointer",
            }}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

/** 搜索范围勾选框：节点名称 / 正文。至少保留一个（阻止式）。 */
function ScopeToggle({
  searchTitle,
  searchContent,
  onToggleTitle,
  onToggleContent,
}: {
  searchTitle: boolean;
  searchContent: boolean;
  onToggleTitle: (v: boolean) => void;
  onToggleContent: (v: boolean) => void;
}): React.ReactElement {
  const { t } = useTranslation();
  // 取消某项时，若另一项已取消 → 阻止（保持至少一个）
  const tryTitle = (v: boolean) => { if (!v && !searchContent) return; onToggleTitle(v); };
  const tryContent = (v: boolean) => { if (!v && !searchTitle) return; onToggleContent(v); };
  const checkboxStyle = {
    display: "flex", alignItems: "center", gap: 4, fontSize: 12, cursor: "pointer", userSelect: "none" as const,
  };
  const box = (checked: boolean) => ({
    width: 14, height: 14, borderRadius: 3, border: checked ? "1.5px solid #1a73e8" : "1.5px solid #bbb",
    background: checked ? "#1a73e8" : "#fff", display: "flex", alignItems: "center", justifyContent: "center",
    flexShrink: 0,
  });
  const check = (checked: boolean) => checked ? (
    <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12" /></svg>
  ) : null;
  return (
    <div style={{ display: "flex", gap: 16, padding: "4px 8px", flexShrink: 0, color: "#444" }}>
      <label style={checkboxStyle} title={t("search.scopeTitleTitle")}>
        <span style={box(searchTitle)}>{check(searchTitle)}</span>
        {t("search.scopeTitle")}
        <input type="checkbox" checked={searchTitle} onChange={(e) => tryTitle(e.target.checked)} style={{ display: "none" }} />
      </label>
      <label style={checkboxStyle} title={t("search.scopeContentTitle")}>
        <span style={box(searchContent)}>{check(searchContent)}</span>
        {t("search.scopeContent")}
        <input type="checkbox" checked={searchContent} onChange={(e) => tryContent(e.target.checked)} style={{ display: "none" }} />
      </label>
    </div>
  );
}

/** 正文命中结果列表（桌面/移动共用）。onSelect 回传**整条结果**（含 htmlFile），由上层决定打开哪一页。 */
function ContentResults({ results, onSelect }: { results: ContentSearchResult[]; onSelect: (r: ContentSearchResult) => void }): React.ReactElement | null {
  const { t } = useTranslation();
  if (results.length === 0) return null;
  return (
    <div>
      <div style={{
        borderTop: "2px solid #e8e8e8",
        padding: "10px 16px 4px",
        fontSize: 13,
        color: "#666",
        fontWeight: 700,
        marginTop: 4,
      }}>
        📄 {t("search.contentHits")}
      </div>
      {results.map((r) => (
        <div
          key={`${r.nodeId}|${r.htmlFile}`}
          onClick={() => onSelect(r)}
          style={{
            padding: "8px 16px",
            borderBottom: "1px solid #f0f0f0",
            cursor: "pointer",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#1a73e8" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
              <polyline points="14 2 14 8 20 8" />
            </svg>
            <strong style={{ fontSize: 13 }}>{r.title || r.nodeId}</strong>
          </div>
          <div style={{ fontSize: 12, color: "#999", marginTop: 1, paddingLeft: 20 }}>{r.breadcrumb}</div>
          <div style={{ fontSize: 13, color: "#444", marginTop: 4, paddingLeft: 20, lineHeight: 1.5 }}>
            <HighlightedSnippet snippet={r.snippet} />
          </div>
        </div>
      ))}
    </div>
  );
}

function NoteTitleActions({
  nodeId,
  onOpenNote,
}: {
  nodeId: string;
  onOpenNote?: (nodeId: string, readOnly: boolean) => void;
}): React.ReactElement | null {
  const { t } = useTranslation();
  if (!onOpenNote) return null;
  const buttonStyle = {
    padding: "2px 8px",
    border: "1px solid #c6d7e6",
    borderRadius: 4,
    backgroundColor: "#fff",
    color: "#45657f",
    fontSize: 12,
    cursor: "pointer",
  } as const;
  return (
    <div style={{ display: "flex", gap: 6, marginTop: 4, paddingLeft: 16 }}>
      <button
        type="button"
        data-testid={`note-search-open-${nodeId}`}
        onClick={(event) => {
          event.stopPropagation();
          onOpenNote(nodeId, false);
        }}
        style={buttonStyle}
      >
        {t("note.searchOpen")}
      </button>
      <button
        type="button"
        data-testid={`note-search-open-readonly-${nodeId}`}
        onClick={(event) => {
          event.stopPropagation();
          onOpenNote(nodeId, true);
        }}
        style={buttonStyle}
      >
        {t("note.openReadOnly")}
      </button>
    </div>
  );
}

export function NodeSearch({ open, onClose, getNodesForSearch, onSelectNode, onOpenNote, onSearchContent, onSelectContent }: NodeSearchProps): React.ReactElement | null {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const statusColors = useStatusColors();
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<ContentSearchMode>("all");
  const [searchTitle, setSearchTitle] = useState(true);
  const [searchContent, setSearchContent] = useState(true);
  const [results, setResults] = useState<TitleResult[]>([]);
  const [contentResults, setContentResults] = useState<ContentSearchResult[]>([]);
  const [highlightedIndex, setHighlightedIndex] = useState(-1);
  const inputRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const contentReqId = useRef(0);

  // Auto-focus input when opened
  useEffect(() => {
    if (open) {
      // Small delay to let the DOM render
      setTimeout(() => inputRef.current?.focus(), 50);
      setQuery("");
      setResults([]);
      setContentResults([]);
      setHighlightedIndex(-1);
    }
  }, [open]);

  // Debounced search
  const doSearch = useCallback((q: string, m: ContentSearchMode, scope: { title: boolean; content: boolean }) => {
    const nodes = getNodesForSearch();
    if (!q.trim()) {
      setResults([]);
      setContentResults([]);
      setHighlightedIndex(-1);
      return;
    }
    // 标题搜索
    setResults(scope.title ? searchNodes(nodes, q.trim(), m) : []);
    setHighlightedIndex(0);

    // 正文搜索：勾选了且提供了回调才跑；异步用递增 reqId 防旧请求覆盖新结果
    if (scope.content && onSearchContent) {
      const reqId = ++contentReqId.current;
      onSearchContent(q.trim(), m)
        .then((res) => {
          if (reqId === contentReqId.current) {
            setContentResults(res);
          }
        })
        .catch(() => {
          if (reqId === contentReqId.current) setContentResults([]);
        });
    } else {
      setContentResults([]);
    }
  }, [getNodesForSearch, onSearchContent]);

  const handleInputChange = useCallback((value: string) => {
    setQuery(value);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => doSearch(value, mode, { title: searchTitle, content: searchContent }), DEBOUNCE_MS);
  }, [doSearch, mode, searchTitle, searchContent]);

  // mode 切换时若已有 query，立即重搜
  const handleModeChange = useCallback((m: ContentSearchMode) => {
    setMode(m);
    if (query.trim() && debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => doSearch(query, m, { title: searchTitle, content: searchContent }), DEBOUNCE_MS);
  }, [query, doSearch, searchTitle, searchContent]);

  // 范围勾选切换时若已有 query，立即重搜
  const handleScopeChange = useCallback((next: { title: boolean; content: boolean }) => {
    setSearchTitle(next.title);
    setSearchContent(next.content);
    if (query.trim() && debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => doSearch(query, mode, next), DEBOUNCE_MS);
  }, [query, mode, doSearch]);

  // Keyboard navigation
  useEffect(() => {
    if (!open) return;

    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setHighlightedIndex((prev) => Math.min(prev + 1, results.length - 1));
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setHighlightedIndex((prev) => Math.max(prev - 1, 0));
        return;
      }
      if (e.key === "Enter" && highlightedIndex >= 0 && highlightedIndex < results.length) {
        e.preventDefault();
        onSelectNode(results[highlightedIndex].id);
        return;
      }
    };

    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [open, results, highlightedIndex, onSelectNode, onClose]);

  // Scroll highlighted item into view
  useEffect(() => {
    if (highlightedIndex < 0 || !resultsRef.current) return;
    const items = resultsRef.current.querySelectorAll("[data-search-item]");
    items[highlightedIndex]?.scrollIntoView({ block: "nearest" });
  }, [highlightedIndex]);

  if (!open) return null;

  const handleSelect = (nodeId: string) => {
    onSelectNode(nodeId);
  };

  /**
   * 正文命中：回传整条结果（含 htmlFile）；未注入 onSelectContent 时回退旧行为。
   * 两处 <ContentResults>（移动端/桌面端）共用本函数 ⇒ 双端天然一致。
   */
  const handleContentSelect = (r: ContentSearchResult) => {
    if (onSelectContent) onSelectContent(r);
    else onSelectNode(r.nodeId);
  };

  // ==================== MOBILE RENDERING ====================
  if (isMobile) {
    return (
      <div
        style={{
          position: "fixed",
          inset: 0,
          zIndex: 1100,
          background: "#fff",
          display: "flex",
          flexDirection: "column",
          height: "100dvh",
        }}
      >
        {/* Search header */}
        <div style={{
          display: "flex",
          alignItems: "center",
          height: 44,
          padding: "0 8px",
          borderBottom: "1px solid #e0e0e0",
          backgroundColor: "#f5f5f5",
          gap: 4,
          flexShrink: 0,
        }}>
          <button
            onClick={onClose}
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              width: 44,
              height: 44,
              border: "none",
              background: "transparent",
              cursor: "pointer",
              flexShrink: 0,
              WebkitTapHighlightColor: "transparent",
            }}
            title={t("search.close")}
            aria-label={t("search.close")}
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#666" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="15 18 9 12 15 6" />
            </svg>
          </button>
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => handleInputChange(e.target.value)}
            placeholder={t("search.placeholderMobile")}
            style={{
              flex: 1,
              height: 36,
              padding: "0 10px",
              border: "1px solid #ddd",
              borderRadius: 6,
              fontSize: 15,
              outline: "none",
              boxSizing: "border-box",
            }}
          />
        </div>
        <ScopeToggle
          searchTitle={searchTitle}
          searchContent={searchContent}
          onToggleTitle={(v) => handleScopeChange({ title: v, content: searchContent })}
          onToggleContent={(v) => handleScopeChange({ title: searchTitle, content: v })}
        />
        <ModeToggle mode={mode} onChange={handleModeChange} />

        {/* Results */}
        <div ref={resultsRef} style={{ flex: 1, overflowY: "auto", WebkitOverflowScrolling: "touch" }}>
          {query.trim() && results.length === 0 && contentResults.length === 0 && (
            <div style={{ padding: "32px 16px", textAlign: "center", color: "#999", fontSize: 14 }}>
              {t("search.noResults")}
            </div>
          )}
          {!query.trim() && (
            <div style={{ padding: "32px 16px", textAlign: "center", color: "#999", fontSize: 14 }}>
              {t("search.inputHint")}
            </div>
          )}
          {searchTitle && results.length > 0 && (
            <div style={{ padding: "10px 16px 4px", fontSize: 13, color: "#666", fontWeight: 700 }}>
              🏷️ {t("search.titleHits")}
            </div>
          )}
          {results.map((r, i) => (
            <div
              key={r.id}
              data-search-item
              onClick={() => handleSelect(r.id)}
              style={{
                padding: "12px 16px",
                borderBottom: "1px solid #f0f0f0",
                backgroundColor: i === highlightedIndex ? "#e8f0fe" : "transparent",
                cursor: "pointer",
                WebkitTapHighlightColor: "transparent",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: "50%",
                    backgroundColor: statusColors[r.status as keyof typeof statusColors] ?? "#ccc",
                    flexShrink: 0,
                  }}
                />
                <HighlightedLabel label={r.label} query={query.trim()} />
                {r.has_note && (
                  <span
                    data-testid="note-search-badge"
                    style={{
                      border: "1px solid #c7dcc8",
                      borderRadius: 10,
                      padding: "0 6px",
                      color: "#3f6544",
                      backgroundColor: "#f2f9f2",
                      fontSize: 11,
                    }}
                  >
                    {t("note.badge")}
                  </span>
                )}
              </div>
              <div style={{ fontSize: 12, color: "#999", marginTop: 2, paddingLeft: 16 }}>
                {r.breadcrumb}
              </div>
              {r.has_note && <NoteTitleActions nodeId={r.id} onOpenNote={onOpenNote} />}
            </div>
          ))}
          {searchContent && <ContentResults results={contentResults} onSelect={handleContentSelect} />}
        </div>
      </div>
    );
  }

  // ==================== DESKTOP RENDERING ====================
  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1000,
        display: "flex",
        alignItems: "flex-start",
        justifyContent: "center",
        paddingTop: "15vh",
        backgroundColor: "rgba(0,0,0,0.3)",
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        style={{
          width: 480,
          maxWidth: "90vw",
          maxHeight: 400,
          background: "#fff",
          borderRadius: 8,
          boxShadow: "0 4px 24px rgba(0,0,0,0.2)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Search input */}
        <div style={{
          display: "flex",
          alignItems: "center",
          padding: "8px 12px",
          borderBottom: "1px solid #e0e0e0",
          gap: 8,
        }}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#999" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="11" cy="11" r="8" />
            <line x1="21" y1="21" x2="16.65" y2="16.65" />
          </svg>
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => handleInputChange(e.target.value)}
            placeholder={t("search.placeholderDesktop")}
            style={{
              flex: 1,
              height: 32,
              padding: "0 8px",
              border: "1px solid #e0e0e0",
              borderRadius: 4,
              fontSize: 14,
              outline: "none",
              boxSizing: "border-box",
            }}
          />
        </div>
        <ScopeToggle
          searchTitle={searchTitle}
          searchContent={searchContent}
          onToggleTitle={(v) => handleScopeChange({ title: v, content: searchContent })}
          onToggleContent={(v) => handleScopeChange({ title: searchTitle, content: v })}
        />
        <ModeToggle mode={mode} onChange={handleModeChange} />

        {/* Results */}
        <div ref={resultsRef} style={{ flex: 1, overflowY: "auto" }}>
          {query.trim() && results.length === 0 && contentResults.length === 0 && (
            <div style={{ padding: "24px 16px", textAlign: "center", color: "#999", fontSize: 14 }}>
              {t("search.noResults")}
            </div>
          )}
          {!query.trim() && (
            <div style={{ padding: "24px 16px", textAlign: "center", color: "#999", fontSize: 14 }}>
              {t("search.inputHint")}
            </div>
          )}
          {searchTitle && results.length > 0 && (
            <div style={{ padding: "10px 16px 4px 28px", fontSize: 13, color: "#666", fontWeight: 700 }}>
              🏷️ {t("search.titleHits")}
            </div>
          )}
          {results.map((r, i) => (
            <div
              key={r.id}
              data-search-item
              onClick={() => handleSelect(r.id)}
              onMouseEnter={() => setHighlightedIndex(i)}
              style={{
                padding: "8px 16px 8px 28px",
                cursor: "pointer",
                backgroundColor: i === highlightedIndex ? "#e8f0fe" : "transparent",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: "50%",
                    backgroundColor: statusColors[r.status as keyof typeof statusColors] ?? "#ccc",
                    flexShrink: 0,
                  }}
                />
                <HighlightedLabel label={r.label} query={query.trim()} />
                {r.has_note && (
                  <span
                    data-testid="note-search-badge"
                    style={{
                      border: "1px solid #c7dcc8",
                      borderRadius: 10,
                      padding: "0 6px",
                      color: "#3f6544",
                      backgroundColor: "#f2f9f2",
                      fontSize: 11,
                    }}
                  >
                    {t("note.badge")}
                  </span>
                )}
              </div>
              <div style={{ fontSize: 12, color: "#999", marginTop: 2, paddingLeft: 16 }}>
                {r.breadcrumb}
              </div>
              {r.has_note && <NoteTitleActions nodeId={r.id} onOpenNote={onOpenNote} />}
            </div>
          ))}
          {searchContent && <ContentResults results={contentResults} onSelect={handleContentSelect} />}
        </div>

        {/* Footer hint */}
        <div style={{
          padding: "6px 12px",
          borderTop: "1px solid #f0f0f0",
          fontSize: 11,
          color: "#aaa",
          display: "flex",
          justifyContent: "space-between",
        }}>
          <span>{t("search.footerHint")}</span>
          <span>{results.length > 0 ? t("search.resultCount", { count: results.length }) : ""}</span>
        </div>
      </div>
    </div>
  );
}
