import { useCallback, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  apiSaveDependencyGraph,
  apiSaveDependencyGraphFile,
  type DependencyGraph,
  type DepGraphRootId,
} from "../../services/api/dependency-graph.js";
import { getUserId } from "../../services/config.js";
import { alertDialog, unsavedDialog } from "../AppDialog/index.js";
import { isCrossSubjectEdge, isSubjectNodeId, type ExternalNode } from "./cross-subject.js";
import { hasCycle } from "./graph-layout.js";
import { DEP_NODE_ID_PATTERN } from "./types.js";

export const DEFAULT_FILE = "graph.yaml";

interface GraphDraftOptions {
  readonly active: boolean;
  readonly switching: boolean;
  readonly graph: DependencyGraph | null;
  readonly nodeIndex: Map<string, ExternalNode>;
  readonly root: DepGraphRootId;
  readonly path: string;
}

// 画布上的跨学科虚拟节点与连线不得写回文件。
function graphForSave(graph: DependencyGraph, nodeIndex: Map<string, ExternalNode>): DependencyGraph {
  const localIds = new Set(graph.nodes.map((n) => n.id));
  const external = new Map<string, ExternalNode>();
  for (const [id, n] of nodeIndex) if (!localIds.has(id)) external.set(id, n);
  const edges = graph.edges.filter((edge) =>
    !isCrossSubjectEdge(edge, localIds, external) && !isSubjectNodeId(edge.from) && !isSubjectNodeId(edge.to)
  );
  return { ...graph, edges };
}

/** 关闭标签和替换当前文件共用一套保存判定。放弃只授权本次离开，本身不清空草稿。 */
export function useGraphDraft({ active, switching, graph, nodeIndex, root, path }: GraphDraftOptions) {
  const { t } = useTranslation();
  const [baseline, setBaseline] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedInfo, setSavedInfo] = useState<string | null>(null);
  const dirty = graph !== null && JSON.stringify(graph) !== baseline;
  const confirming = useRef(false);
  const latest = useRef({ graph, active });
  latest.current = { graph, active };

  const errors = useMemo(() => {
    if (!graph) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const n of graph.nodes) {
      if (!DEP_NODE_ID_PATTERN.test(n.id)) out.push(t("dependencyGraph.errBadId", { id: n.id }));
      if (seen.has(n.id)) out.push(t("dependencyGraph.errDuplicateId", { id: n.id }));
      seen.add(n.id);
      if (!n.name.trim()) out.push(t("dependencyGraph.errEmptyName", { id: n.id }));
    }
    for (const e of graph.edges) {
      // 跨学科边的一端在**别的文件**里（如物理引用数学）⇒ 不算悬空。
      // 没有这一条，物理图的每一条跨学科边都会被误报"指向不存在节点"，
      // 进而让保存按钮**永久禁用**（实测踩过）。
      const fromKnown = seen.has(e.from) || nodeIndex.has(e.from);
      const toKnown = seen.has(e.to) || nodeIndex.has(e.to);
      if (!fromKnown || !toKnown) out.push(t("dependencyGraph.errDangling", { from: e.from, to: e.to }));
      if (e.from === e.to) out.push(t("dependencyGraph.errSelfLoop", { id: e.from }));
    }
    if (hasCycle(graph.nodes, graph.edges)) out.push(t("dependencyGraph.errCycle"));
    return out;
  }, [graph, nodeIndex, t]);

  const resetDraft = useCallback((savedGraph: DependencyGraph | null) => {
    setBaseline(savedGraph ? JSON.stringify(savedGraph) : "");
    setSaveError(null);
    setSavedInfo(null);
  }, []);

  const handleSave = useCallback(async (): Promise<boolean> => {
    if (!graph || saving || switching) return false;
    if (errors.length > 0) {
      if (!latest.current.active) void alertDialog(t("dependencyGraph.saveFailed", { error: errors[0] }));
      return false;
    }
    setSaving(true);
    setSaveError(null);
    try {
      const sanitized = graphForSave(graph, nodeIndex);
      const res = root === "data" && path === DEFAULT_FILE
        ? await apiSaveDependencyGraph(getUserId(), sanitized)
        : await apiSaveDependencyGraphFile(getUserId(), path, sanitized, root);
      if (!res.ok) throw new Error(t("settings.unknownError"));
      setBaseline(JSON.stringify(graph));
      setSavedInfo(res.commit_hash
        ? t("dependencyGraph.savedWithHash", { hash: res.commit_hash.slice(0, 8) })
        : t("dependencyGraph.savedAt", { time: new Date().toLocaleString() }));
      // 只保存了发请求时的快照；期间又有输入就不能继续关页或换文件。
      return latest.current.graph === graph;
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      setSaveError(error);
      if (!latest.current.active) void alertDialog(t("dependencyGraph.saveFailed", { error }));
      return false;
    } finally {
      setSaving(false);
    }
  }, [graph, nodeIndex, errors, saving, switching, path, root, t]);

  const requestClose = useCallback(async (): Promise<boolean> => {
    if (saving || confirming.current || (switching && graph)) return false;
    if (!dirty) return true;
    confirming.current = true;
    try {
      const choice = await unsavedDialog({
        message: t("dependencyGraph.discardUnsaved", { path }),
        tone: "warning",
      });
      if (choice === "cancel" || graph !== latest.current.graph) return false;
      if (choice === "discard") return true;
      return await handleSave();
    } finally {
      confirming.current = false;
    }
  }, [dirty, graph, handleSave, path, saving, switching, t]);

  return { resetDraft, errors, dirty, saving, saveError, savedInfo, handleSave, requestClose };
}
