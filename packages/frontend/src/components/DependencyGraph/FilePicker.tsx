import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  apiListDependencyGraphRoots,
  apiBrowseDependencyGraphRoot,
  type DepGraphRootId,
  type DepGraphRootInfo,
} from "../../services/api/dependency-graph.js";
import { joinDisplayPath, parentDir, baseName, breadcrumb } from "./file-path.js";

export interface FilePickerProps {
  userId: string;
  currentRoot: DepGraphRootId;
  currentPath: string;
  onPick: (root: DepGraphRootId, relPath: string) => void;
  onClose: () => void;
}

/**
 * 目录树文件选择器：先选根（数据目录 / 项目根），再逐级进目录，
 * 底部实时显示将要打开的绝对路径——避免"只给一堆文件名不知道点哪个"。
 */
export function FilePicker({ userId, currentRoot, currentPath, onPick, onClose }: FilePickerProps) {
  const { t } = useTranslation();
  const [roots, setRoots] = useState<DepGraphRootInfo[]>([]);
  const [rootId, setRootId] = useState<DepGraphRootId>(currentRoot);
  const [dir, setDir] = useState("");
  const [dirs, setDirs] = useState<string[]>([]);
  const [files, setFiles] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let cancelled = false;
    apiListDependencyGraphRoots(userId)
      .then((rs) => { if (!cancelled) setRoots(rs); })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => { cancelled = true; };
  }, [userId]);

  const browse = useCallback(async (rid: DepGraphRootId, d: string) => {
    setLoading(true); setError(null);
    try {
      const res = await apiBrowseDependencyGraphRoot(userId, rid, d);
      setDirs(res.dirs);
      setFiles(res.files);
      setDir(res.dir);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setDirs([]); setFiles([]);
    } finally {
      setLoading(false);
    }
  }, [userId]);

  useEffect(() => { void browse(rootId, ""); }, [browse, rootId]);

  const rootInfo = roots.find((r) => r.id === rootId);
  const rootPath = rootInfo?.path ?? "";
  const crumbs = breadcrumb(rootInfo?.label ?? t("dependencyGraph.rootData"), dir);

  return (
    <div
      data-testid="dep-file-picker"
      style={{ position: "absolute", top: 34, left: 0, background: "#fff", border: "1px solid #ddd", borderRadius: 6, boxShadow: "0 4px 12px rgba(0,0,0,0.15)", padding: 12, width: 520, zIndex: 10 }}
      onClick={(e) => e.stopPropagation()}
    >
      {/* 根切换 */}
      <div style={{ display: "flex", gap: 6, marginBottom: 8 }}>
        {roots.map((r) => (
          <button
            key={r.id}
            data-testid={`dep-root-${r.id}`}
            onClick={() => { setRootId(r.id); setDir(""); }}
            title={r.path}
            style={{ padding: "4px 10px", fontSize: 12, borderRadius: 4, border: "1px solid " + (r.id === rootId ? "#4a90d9" : "#ddd"), background: r.id === rootId ? "#e3f2fd" : "#fff", cursor: "pointer" }}
          >
            {r.label}
          </button>
        ))}
      </div>

      {/* 面包屑 */}
      <div data-testid="dep-breadcrumb" style={{ fontSize: 12, color: "#666", marginBottom: 6, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
        {crumbs.map((c, i) => (
          <span key={c.rel}>
            {i > 0 && " / "}
            <button
              onClick={() => void browse(rootId, c.rel)}
              style={{ border: "none", background: "transparent", color: "#4a90d9", cursor: "pointer", fontSize: 12, padding: 0 }}
            >
              {c.label}
            </button>
          </span>
        ))}
      </div>

      {/* 目录 + 文件列表 */}
      <div data-testid="dep-file-list" style={{ maxHeight: 260, overflowY: "auto", border: "1px solid #eee", borderRadius: 4 }}>
        {dir && (
          <button
            data-testid="dep-dir-up"
            onClick={() => void browse(rootId, parentDir(dir))}
            style={{ display: "block", width: "100%", textAlign: "left", padding: "6px 10px", fontSize: 13, border: "none", borderBottom: "1px solid #f5f5f5", background: "transparent", cursor: "pointer" }}
          >
            ⬆ ..
          </button>
        )}
        {dirs.map((d) => (
          <button
            key={d}
            data-testid="dep-dir"
            data-path={d}
            onClick={() => void browse(rootId, d)}
            style={{ display: "block", width: "100%", textAlign: "left", padding: "6px 10px", fontSize: 13, border: "none", borderBottom: "1px solid #f5f5f5", background: "transparent", cursor: "pointer" }}
          >
            📁 {baseName(d)}
          </button>
        ))}
        {files.map((f) => {
          const isCurrent = rootId === currentRoot && f === currentPath;
          return (
            <button
              key={f}
              data-testid="dep-file"
              data-path={f}
              title={joinDisplayPath(rootPath, f)}
              onClick={() => onPick(rootId, f)}
              style={{ display: "block", width: "100%", textAlign: "left", padding: "6px 10px", fontSize: 13, border: "none", borderBottom: "1px solid #f5f5f5", background: isCurrent ? "#e3f2fd" : "transparent", cursor: "pointer" }}
            >
              {isCurrent ? "● " : "○ "}{baseName(f)}
              <span style={{ color: "#bbb", fontSize: 11, marginLeft: 8 }}>{joinDisplayPath(rootPath, f)}</span>
            </button>
          );
        })}
        {!loading && dirs.length === 0 && files.length === 0 && (
          <div style={{ padding: "10px 12px", color: "#999", fontSize: 12 }}>{t("dependencyGraph.noYamlHere")}</div>
        )}
      </div>

      {/* 当前将打开的绝对路径 */}
      <div style={{ marginTop: 8, fontSize: 12, color: "#333", wordBreak: "break-all" }} data-testid="dep-picker-abs">
        {t("dependencyGraph.willOpen")} {joinDisplayPath(rootPath, dir ? `${dir}/` : "")}
      </div>
      {error && <div style={{ marginTop: 6, fontSize: 12, color: "#d32f2f" }}>{error}</div>}
      <div style={{ marginTop: 8, textAlign: "right" }}>
        <button onClick={onClose} style={{ padding: "4px 10px", fontSize: 12 }}>{t("common.close")}</button>
      </div>
    </div>
  );
}
