/** Pure tree-traversal helpers for subtree collection and topological ordering.
 *
 *  Used by clone/delete operations that need to walk the node tree. Extracted
 *  from map-service as pure functions operating on a node map (no IO, no state).
 */
import type { KnowledgeNode } from "@knowledge-world/shared";

/** Collect a node and all its descendant IDs (BFS order). */
export function collectSubtreeIds(
  nodes: Record<string, KnowledgeNode>,
  rootId: string,
): string[] {
  const result: string[] = [rootId];
  const walk = (id: string) => {
    const node = nodes[id];
    if (!node) return;
    for (const childId of node.children) {
      result.push(childId);
      walk(childId);
    }
  };
  walk(rootId);
  return result;
}

/** Topological sort for cloning: parents before children (DFS order). */
export function topologicalSortForClone(
  nodes: Record<string, KnowledgeNode>,
  rootId: string,
): string[] {
  const result: string[] = [];
  const walk = (id: string) => {
    result.push(id);
    const node = nodes[id];
    if (!node) return;
    for (const childId of node.children) {
      if (nodes[childId]) walk(childId);
    }
  };
  walk(rootId);
  return result;
}
