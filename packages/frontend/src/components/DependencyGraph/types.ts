import type { DepEdge, DepNode } from "../../services/api/dependency-graph.js";

export type { DepEdge, DepNode };
export type { DependencyGraph, DependencyGraphSaveResult } from "../../services/api/dependency-graph.js";

/** UI 选择态：当前选中的节点 id（null = 未选中）。 */
export type SelectedDepNodeId = string | null;

/** 新增边表单的草稿态（from/to 为节点 id 下拉值）。 */
export interface DepEdgeDraft {
  from: string;
  to: string;
  type: DepEdge["type"];
}

/** 新增节点表单的草稿态。 */
export interface DepNodeDraft {
  id: string;
  name: string;
  type: DepNode["type"];
}

export const DEP_NODE_ID_PATTERN = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/i;
