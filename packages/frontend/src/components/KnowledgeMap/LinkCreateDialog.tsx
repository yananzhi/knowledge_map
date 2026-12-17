import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { isLinkNode } from "@knowledge-world/shared";
import { apiCreateLink } from "../../services/api/index.js";
import type { MapNodeEntry } from "./tree-utils.js";

interface LinkCreateDialogProps {
  userId: string;
  parentId: string;
  parentLabel: string;
  nodes: Record<string, MapNodeEntry>;
  onClose: () => void;
  onCreated: (linkId: string) => void;
}

/** V15：为真节点添加前置引用。搜已存在真节点 → 建 link；可选别名（默认目标名）。 */
export function LinkCreateDialog({ userId, parentId, parentLabel, nodes, onClose, onCreated }: LinkCreateDialogProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [targetId, setTargetId] = useState<string | null>(null);
  const [alias, setAlias] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const candidates = useMemo(() => {
    const q = query.trim();
    return Object.values(nodes)
      .filter((n) => !isLinkNode(n) && n.id !== parentId)
      .filter((n) => q === "" || n.label.includes(q) || n.id.includes(q))
      .slice(0, 30);
  }, [nodes, parentId, query]);

  const selected = targetId ? nodes[targetId] : undefined;

  const confirm = async () => {
    if (!targetId || creating) return;
    setCreating(true);
    setError(null);
    try {
      const res = await apiCreateLink(userId, parentId, {
        targetId,
        label: alias.trim() || selected?.label || targetId,
      });
      onCreated(res.link_id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setCreating(false);
    }
  };

  return (
    <div
      data-testid="link-create-dialog"
      style={{
        position: "fixed", inset: 0, zIndex: 1000,
        background: "rgba(0,0,0,0.35)", display: "flex",
        alignItems: "center", justifyContent: "center",
      }}
      onClick={onClose}
    >
      <div
        style={{ background: "#fff", borderRadius: 8, padding: 20, minWidth: 320, maxWidth: "90vw", maxHeight: "80vh", overflow: "auto" }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ fontSize: 16, fontWeight: 600, marginBottom: 12 }}>
          {t("map.linkDialogTitle", { parent: parentLabel })}
        </div>
        <div style={{ fontSize: 13, color: "#555", marginBottom: 4 }}>{t("map.linkDialogTargetLabel")}</div>
        <input
          data-testid="link-dialog-search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("map.linkDialogTargetPlaceholder")}
          style={{ width: "100%", padding: "8px", border: "1px solid #ddd", borderRadius: 4, marginBottom: 8, boxSizing: "border-box" }}
        />
        <div style={{ maxHeight: 200, overflow: "auto", border: "1px solid #eee", borderRadius: 4, marginBottom: 12 }}>
          {candidates.length === 0 && (
            <div style={{ padding: 12, color: "#999", fontSize: 13 }}>{t("map.linkDialogNoMatch")}</div>
          )}
          {candidates.map((n) => (
            <div
              key={n.id}
              data-testid={`link-dialog-option-${n.id}`}
              onClick={() => setTargetId(n.id)}
              style={{
                padding: "8px 12px", cursor: "pointer", fontSize: 13,
                background: targetId === n.id ? "#e8f0fe" : undefined,
              }}
            >
              {n.label} <span style={{ color: "#999" }}>({n.id})</span>
            </div>
          ))}
        </div>
        <div style={{ fontSize: 13, color: "#555", marginBottom: 4 }}>{t("map.linkDialogAliasLabel")}</div>
        <input
          data-testid="link-dialog-alias"
          value={alias}
          onChange={(e) => setAlias(e.target.value)}
          placeholder={selected?.label ?? ""}
          style={{ width: "100%", padding: "8px", border: "1px solid #ddd", borderRadius: 4, marginBottom: 12, boxSizing: "border-box" }}
        />
        {error && <div style={{ color: "#d32f2f", fontSize: 13, marginBottom: 12 }}>{error}</div>}
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
          <button onClick={onClose} style={{ padding: "8px 16px", border: "1px solid #ddd", borderRadius: 4, background: "#fff", cursor: "pointer" }}>
            {t("common.cancel")}
          </button>
          <button
            data-testid="link-dialog-confirm"
            onClick={confirm}
            disabled={!targetId || creating}
            style={{
              padding: "8px 16px", border: "none", borderRadius: 4,
              background: !targetId || creating ? "#ccc" : "#4a90d9", color: "#fff",
              cursor: !targetId || creating ? "not-allowed" : "pointer",
            }}
          >
            {t("map.linkDialogConfirm")}
          </button>
        </div>
      </div>
    </div>
  );
}
