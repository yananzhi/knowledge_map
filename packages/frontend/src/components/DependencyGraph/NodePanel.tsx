import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { DepEdge, DepNode } from "../../services/api/dependency-graph.js";
import { DEP_NODE_ID_PATTERN } from "./types.js";

export interface NodePanelProps {
  nodes: DepNode[];
  edges: DepEdge[];
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  onAddNode: (draft: { id: string; name: string; type: DepNode["type"] }) => string | null;
  onUpdateNode: (id: string, patch: Partial<DepNode>) => void;
  onDeleteNode: (id: string) => void;
  onAddEdge: (from: string, to: string, type: DepEdge["type"]) => string | null;
  onDeleteEdge: (index: number) => void;
}

const inputStyle: React.CSSProperties = {
  width: "100%", boxSizing: "border-box", padding: "4px 8px",
  fontSize: 13, border: "1px solid #ccc", borderRadius: 4,
};

const labelStyle: React.CSSProperties = { fontSize: 12, color: "#666", display: "block", margin: "8px 0 2px" };

export function NodePanel(props: NodePanelProps) {
  const { t } = useTranslation();
  const { nodes, edges, selectedId, onSelect, onAddNode, onUpdateNode, onDeleteNode, onAddEdge, onDeleteEdge } = props;
  const selected = nodes.find((n) => n.id === selectedId) ?? null;
  const [draftId, setDraftId] = useState("");
  const [draftName, setDraftName] = useState("");
  const [draftType, setDraftType] = useState<DepNode["type"]>("concept");
  const [draftError, setDraftError] = useState<string | null>(null);
  const [edgeFrom, setEdgeFrom] = useState("");
  const [edgeTo, setEdgeTo] = useState("");
  const [edgeType, setEdgeType] = useState<DepEdge["type"]>("required");
  const [edgeError, setEdgeError] = useState<string | null>(null);

  const handleCreate = () => {
    const id = draftId.trim();
    if (!DEP_NODE_ID_PATTERN.test(id)) { setDraftError(t("dependencyGraph.errBadId")); return; }
    if (nodes.some((n) => n.id === id)) { setDraftError(t("dependencyGraph.errDuplicateId", { id })); return; }
    const err = onAddNode({ id, name: draftName.trim() || id, type: draftType });
    if (err) { setDraftError(err); return; }
    setDraftError(null); setDraftId(""); setDraftName("");
  };

  const handleCreateEdge = () => {
    if (!edgeFrom || !edgeTo) { setEdgeError(t("dependencyGraph.errDangling")); return; }
    const err = onAddEdge(edgeFrom, edgeTo, edgeType);
    if (err) { setEdgeError(err); return; }
    setEdgeError(null);
  };

  return (
    <div style={{ width: 280, flexShrink: 0, borderLeft: "1px solid #e0e0e0", padding: 12, overflowY: "auto", background: "#fafafa" }}>
      <div style={{ fontSize: 13, fontWeight: 600 }}>{t("dependencyGraph.addNode")}</div>
      <label style={labelStyle}>{t("dependencyGraph.nodeId")}</label>
      <input data-testid="dep-new-id" style={inputStyle} value={draftId} onChange={(e) => setDraftId(e.target.value)} placeholder={t("dependencyGraph.nodeIdHint")} />
      <label style={labelStyle}>{t("dependencyGraph.nodeName")}</label>
      <input data-testid="dep-new-name" style={inputStyle} value={draftName} onChange={(e) => setDraftName(e.target.value)} />
      <label style={labelStyle}>{t("dependencyGraph.nodeType")}</label>
      <select data-testid="dep-new-type" style={inputStyle} value={draftType} onChange={(e) => setDraftType(e.target.value as DepNode["type"])}>
        <option value="concept">{t("dependencyGraph.concept")}</option>
        <option value="skill">{t("dependencyGraph.skill")}</option>
      </select>
      {draftError && <div style={{ color: "#d32f2f", fontSize: 12, marginTop: 4 }}>{draftError}</div>}
      <button data-testid="dep-create-node" onClick={handleCreate} style={{ marginTop: 8, padding: "6px 12px", fontSize: 13 }}>{t("dependencyGraph.create")}</button>

      <div style={{ fontSize: 13, fontWeight: 600, marginTop: 16 }}>{t("dependencyGraph.editNode")}</div>
      {!selected ? (
        <div style={{ fontSize: 12, color: "#999", marginTop: 4 }}>{t("dependencyGraph.noSelection")}</div>
      ) : (
        <div>
          <label style={labelStyle}>{t("dependencyGraph.nodeId")}: {selected.id}</label>
          <label style={labelStyle}>{t("dependencyGraph.nodeName")}</label>
          <input data-testid="dep-edit-name" style={inputStyle} value={selected.name} onChange={(e) => onUpdateNode(selected.id, { name: e.target.value })} />
          <label style={labelStyle}>{t("dependencyGraph.nodeType")}</label>
          <select data-testid="dep-edit-type" style={inputStyle} value={selected.type} onChange={(e) => onUpdateNode(selected.id, { type: e.target.value as DepNode["type"] })}>
            <option value="concept">{t("dependencyGraph.concept")}</option>
            <option value="skill">{t("dependencyGraph.skill")}</option>
          </select>
          <label style={labelStyle}>{t("dependencyGraph.domain")}</label>
          <input style={inputStyle} value={selected.domain ?? ""} onChange={(e) => onUpdateNode(selected.id, { domain: e.target.value || undefined })} />
          <label style={labelStyle}>{t("dependencyGraph.level")}</label>
          <input style={inputStyle} value={selected.level ?? ""} onChange={(e) => onUpdateNode(selected.id, { level: e.target.value || undefined })} />
          <label style={labelStyle}>{t("dependencyGraph.description")}</label>
          <textarea data-testid="dep-edit-desc" style={{ ...inputStyle, minHeight: 60 }} value={selected.description ?? ""} onChange={(e) => onUpdateNode(selected.id, { description: e.target.value || undefined })} />
          <button data-testid="dep-delete-node" onClick={() => { onDeleteNode(selected.id); onSelect(null); }} style={{ marginTop: 8, padding: "6px 12px", fontSize: 13, color: "#d32f2f" }}>{t("dependencyGraph.deleteNode")}</button>
        </div>
      )}

      <div style={{ fontSize: 13, fontWeight: 600, marginTop: 16 }}>{t("dependencyGraph.addEdge")}</div>
      <div style={{ fontSize: 12, color: "#999", marginTop: 2 }}>{t("dependencyGraph.edgeHint")}</div>
      <label style={labelStyle}>{t("dependencyGraph.from")}</label>
      <select data-testid="dep-edge-from" style={inputStyle} value={edgeFrom} onChange={(e) => setEdgeFrom(e.target.value)}>
        <option value="">{t("dependencyGraph.noSelection")}</option>
        {nodes.map((n) => <option key={n.id} value={n.id}>{n.name} ({n.id})</option>)}
      </select>
      <label style={labelStyle}>{t("dependencyGraph.to")}</label>
      <select data-testid="dep-edge-to" style={inputStyle} value={edgeTo} onChange={(e) => setEdgeTo(e.target.value)}>
        <option value="">{t("dependencyGraph.noSelection")}</option>
        {nodes.map((n) => <option key={n.id} value={n.id}>{n.name} ({n.id})</option>)}
      </select>
      <label style={labelStyle}>{t("dependencyGraph.edgeType")}</label>
      <select data-testid="dep-edge-type" style={inputStyle} value={edgeType} onChange={(e) => setEdgeType(e.target.value as DepEdge["type"])}>
        <option value="required">{t("dependencyGraph.required")}</option>
        <option value="helpful">{t("dependencyGraph.helpful")}</option>
      </select>
      {edgeError && <div style={{ color: "#d32f2f", fontSize: 12, marginTop: 4 }}>{edgeError}</div>}
      <button data-testid="dep-create-edge" onClick={handleCreateEdge} style={{ marginTop: 8, padding: "6px 12px", fontSize: 13 }}>{t("dependencyGraph.createEdge")}</button>

      <div style={{ fontSize: 13, fontWeight: 600, marginTop: 16 }}>{t("dependencyGraph.edges")} ({edges.length})</div>
      {edges.length === 0 && <div style={{ fontSize: 12, color: "#999" }}>{t("dependencyGraph.noEdges")}</div>}
      {edges.map((e, i) => (
        <div key={`${e.from}->${e.to}:${i}`} style={{ fontSize: 12, padding: "4px 0", borderBottom: "1px solid #eee", display: "flex", justifyContent: "space-between", gap: 4 }}>
          <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{e.from} → {e.to} ({e.type})</span>
          <button onClick={() => onDeleteEdge(i)} aria-label={t("dependencyGraph.delete")} style={{ flexShrink: 0, border: "none", background: "transparent", cursor: "pointer", color: "#d32f2f" }}>×</button>
        </div>
      ))}
    </div>
  );
}
