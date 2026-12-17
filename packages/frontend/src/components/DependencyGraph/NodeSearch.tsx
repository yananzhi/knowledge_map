/**
 * NodeSearch.tsx — 依赖图节点搜索框。
 *
 * 行为：输入关键词 → 下拉列出匹配节点（名字或 id）→ 点选（或回车选中第一项）
 * 后回调 `onPick(id)`，由编辑器把它设为选中并请求画布"居中 + 闪两下"。
 *
 * 为什么单独一个组件：搜索有输入法/键盘导航（↑↓ Enter Esc）等交互细节，
 * 塞进 DependencyGraphEditor 会让那个本就很大的文件更难读。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { DepNode } from "../../services/api/dependency-graph.js";

export interface NodeSearchProps {
  nodes: readonly DepNode[];
  /** 选中某节点（编辑器负责选中 + 请求居中闪烁）。 */
  onPick: (id: string) => void;
}

/** 匹配上限：够用且不让下拉过长。 */
const MAX_RESULTS = 12;

export function NodeSearch({ nodes, onPick }: NodeSearchProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const boxRef = useRef<HTMLDivElement>(null);

  const results = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    return nodes
      .filter((n) => n.name.toLowerCase().includes(q) || n.id.toLowerCase().includes(q))
      .slice(0, MAX_RESULTS);
  }, [nodes, query]);

  // 点外面关闭（与 TabBar 右键菜单同款做法）
  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [open]);

  // 结果变化时把高亮项拉回第一项
  useEffect(() => { setActive(0); }, [query]);

  const pick = (id: string) => {
    onPick(id);
    setOpen(false);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") { setOpen(false); return; }
    if (!open || results.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => (i + 1) % results.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => (i - 1 + results.length) % results.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const hit = results[active];
      if (hit) pick(hit.id);
    }
  };

  return (
    <div ref={boxRef} style={{ position: "relative" }}>
      <input
        data-testid="dep-search-input"
        value={query}
        onChange={(e) => { setQuery(e.target.value); setOpen(true); }}
        onFocus={() => setOpen(true)}
        onKeyDown={onKeyDown}
        placeholder={t("dependencyGraph.searchPlaceholder")}
        style={{ width: 180, padding: "5px 8px", fontSize: 13, border: "1px solid #ccc", borderRadius: 4 }}
      />
      {open && query.trim() !== "" && (
        <div
          data-testid="dep-search-results"
          style={{
            position: "absolute", top: "100%", left: 0, marginTop: 4, width: 320,
            maxHeight: 280, overflowY: "auto", background: "#fff",
            border: "1px solid #ddd", borderRadius: 6,
            boxShadow: "0 4px 12px rgba(0,0,0,0.15)", zIndex: 20,
          }}
        >
          {results.length === 0 && (
            <div data-testid="dep-search-empty" style={{ padding: "8px 12px", color: "#999", fontSize: 12 }}>
              {t("dependencyGraph.searchNoResult")}
            </div>
          )}
          {results.map((n, i) => (
            <button
              key={n.id}
              data-testid="dep-search-result"
              data-node-id={n.id}
              onMouseEnter={() => setActive(i)}
              onClick={() => pick(n.id)}
              style={{
                display: "block", width: "100%", textAlign: "left", padding: "6px 10px",
                fontSize: 13, border: "none", borderBottom: "1px solid #f5f5f5",
                background: i === active ? "#e3f2fd" : "transparent", cursor: "pointer",
              }}
            >
              <span style={{ color: n.type === "skill" ? "#2e7d32" : "#1565c0", marginRight: 6 }}>
                {n.type === "skill" ? t("dependencyGraph.typeSkill") : t("dependencyGraph.typeConcept")}
              </span>
              {n.name}
              <span style={{ color: "#bbb", fontSize: 11, marginLeft: 8 }}>{n.id}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
