/**
 * 计划→地图跳转的目标解析。
 *
 * 概念节点本身经常没有页面（页在 `-intro` 子节点上，如 线段 → 线段介绍），
 * 直接按概念 id 开页会无反应。这里做 BFS 下探找可开页：自己优先，其次
 * `-intro` 后代，再次任意有页后代；找不到则返回 null（调用方只高亮）。
 */

export interface GotoNodeInfo {
  label?: string;
  children?: string[];
  has_html?: boolean;
  html_file?: string;
}

export type GotoNodes = Record<string, GotoNodeInfo>;

export interface GotoTarget {
  id: string;
  label: string;
  htmlFile: string;
}

export function resolveOpenableNode(nodes: GotoNodes, startId: string): GotoTarget | null {
  const start = nodes[startId];
  if (!start) return null;
  if (start.has_html && start.html_file) {
    return { id: startId, label: start.label ?? startId, htmlFile: start.html_file };
  }
  const found: GotoTarget[] = [];
  const visited = new Set<string>([startId]);
  const queue: string[] = [...(start.children ?? [])];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const n = nodes[id];
    if (!n) continue;
    if (n.has_html && n.html_file) {
      found.push({ id, label: n.label ?? id, htmlFile: n.html_file });
    }
    queue.push(...(n.children ?? []));
  }
  return found.find((f) => f.id.endsWith("-intro")) ?? found[0] ?? null;
}
