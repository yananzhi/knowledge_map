import { resolveIdConflicts, sanitizeId } from "@knowledge-world/shared";

export interface TreeNodeRecord {
  readonly id: string;
  readonly raw: Record<string, unknown>;
}

export function parentOrRoot(value: unknown): unknown {
  return value === undefined || value === null || value === "" || value === "root" ? null : value;
}

function rootEntry(id: string, label: string) {
  return { id, label, ref: "nodes/" + id + "/node.json" };
}

/** The old reader visited each real node once, at its first depth-first placement. */
function firstParentByReadOrder(roots: unknown[], nodes: ReadonlyMap<string, TreeNodeRecord>): Map<string, string> {
  const parents = new Map<string, string>();
  const stack: { id: string; parent: string }[] = [];
  for (const entry of [...roots].reverse()) {
    if (entry && typeof entry === "object" && "id" in entry && typeof entry.id === "string") {
      stack.push({ id: entry.id, parent: "root" });
    }
  }
  for (let next = stack.pop(); next; next = stack.pop()) {
    if (parents.has(next.id)) continue;
    const node = nodes.get(next.id);
    if (!node) continue;
    parents.set(next.id, next.parent);
    if (!Array.isArray(node.raw.children)) continue;
    for (const child of [...node.raw.children].reverse()) {
      if (typeof child === "string") stack.push({ id: child, parent: next.id });
    }
  }
  return parents;
}

/** Convert old tree relationships in memory. The caller validates the entire candidate before writing. */
export function upgradeLegacyTree(
  roots: unknown[],
  nodes: Map<string, TreeNodeRecord>,
  reservedIds: Set<string>,
): ReadonlySet<string> {
  const originalNodes = [...nodes.values()];
  const firstParents = firstParentByReadOrder(roots, nodes);
  const newNodes = new Set<string>();
  const locations = new Map<string, { parent: string; replaceWith: (id: string, label: string) => void }[]>();

  function register(id: string, parent: string, replaceWith: (id: string, label: string) => void): void {
    const list = locations.get(id) ?? [];
    list.push({ parent, replaceWith });
    locations.set(id, list);
  }

  for (const [i, entry] of roots.entries()) {
    if (entry && typeof entry === "object" && "id" in entry && typeof entry.id === "string") {
      register(entry.id, "root", (id, label) => { roots[i] = { ...entry, ...rootEntry(id, label) }; });
    }
  }
  for (const node of originalNodes) {
    if (node.raw.children === undefined) node.raw.children = [];
    const children = node.raw.children;
    if (!Array.isArray(children)) continue;
    for (const [i, child] of children.entries()) {
      if (typeof child === "string") register(child, node.id, id => { children[i] = id; });
    }
  }

  function createNode(base: string, fields: Record<string, unknown>): string {
    const id = resolveIdConflicts([base], reservedIds).get(base);
    if (!id) throw new Error("Cannot allocate a node ID for " + base);
    reservedIds.add(id);
    newNodes.add(id);
    nodes.set(id, { id, raw: { children: [], ...fields, id } });
    return id;
  }

  const detached: TreeNodeRecord[] = [];
  for (const node of originalNodes) {
    if (typeof node.raw.label !== "string") continue;
    const placements = locations.get(node.id) ?? [];
    const parents = new Set(placements.map(p => p.parent));
    const declared = parentOrRoot(node.raw.parent);
    if (placements.length === 0 && declared === null) {
      if (node.raw.parent === "root") roots.push(rootEntry(node.id, node.raw.label));
      else detached.push(node);
      continue;
    }
    if (parents.size <= 1 || parents.size !== placements.length) continue;
    const primary = declared === null
      ? (parents.has("root") ? "root" : firstParents.get(node.id))
      : declared;
    if (typeof primary !== "string" || !parents.has(primary)) continue;
    const target = typeof node.raw.link_target === "string" && node.raw.link_target
      ? node.raw.link_target
      : node.id;
    for (const placement of placements) {
      if (placement.parent === primary) continue;
      const label = node.raw.label;
      const alias = createNode(sanitizeId(node.id) + "-link", {
        label,
        link_target: target,
        ...(placement.parent === "root" ? {} : { parent: placement.parent }),
      });
      placement.replaceWith(alias, label);
    }
  }
  if (detached.length > 0) {
    const label = "恢复的节点";
    const id = createNode("recovered-nodes", { label, children: detached.map(node => node.id) });
    for (const node of detached) node.raw.parent = id;
    roots.push(rootEntry(id, label));
  }
  return newNodes;
}
