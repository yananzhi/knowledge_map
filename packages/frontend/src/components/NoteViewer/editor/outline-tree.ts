/**
 * 笔记编辑器大纲的纯数据模型（树构建 / 虚拟占位 / 折叠状态 / 焦点定位）。
 * 所有状态仅由「折叠 key 集合」表示；key 是节点在大纲树中的结构路径（如 "0"、"0.1"），
 * 与标题块随机 ID 无关，因此标题改名、正文编辑导致的位置变化不会丢状态。
 */

export interface OutlineHeadingInput {
  /** 标题块 id（仅用于本次会话内定位节点；持久化使用结构路径 key） */
  readonly id: string;
  /** 标题块在 ProseMirror 文档中的起始位置 */
  readonly pos: number;
  /** 标题块 nodeSize（用于判断光标是否位于标题块内） */
  readonly nodeSize: number;
  readonly level: number;
  readonly text: string;
}

export interface OutlineNode {
  /** 结构路径 key，如顶层第 1 个为 "0"，其第 2 个子节点为 "0.1" */
  key: string;
  readonly kind: "heading" | "virtual";
  readonly level: number;
  readonly text: string;
  /** 真实标题的 ProseMirror 起始位置；虚拟占位为 null */
  readonly pos: number | null;
  readonly nodeSize: number;
  /** 真实标题的块 id；虚拟占位为 null */
  readonly sourceId: string | null;
  readonly children: OutlineNode[];
}

export interface OutlineRow {
  readonly node: OutlineNode;
  readonly depth: number;
}

export interface OutlineLocateResult {
  readonly collapsedKeys: ReadonlySet<string>;
  readonly targetKey: string;
  readonly targetPos: number;
}

function makeHeadingNode(heading: OutlineHeadingInput): OutlineNode {
  return {
    key: "",
    kind: "heading",
    level: heading.level,
    text: heading.text,
    pos: heading.pos,
    nodeSize: heading.nodeSize,
    sourceId: heading.id,
    children: [],
  };
}

function makeVirtualNode(level: number): OutlineNode {
  return {
    key: "",
    kind: "virtual",
    level,
    text: "",
    pos: null,
    nodeSize: 0,
    sourceId: null,
    children: [],
  };
}

function assignKeys(nodes: readonly OutlineNode[], prefix = ""): void {
  nodes.forEach((node, index) => {
    node.key = prefix ? `${prefix}.${index}` : String(index);
    assignKeys(node.children, node.key);
  });
}

/** 构建大纲树：按绝对级别挂父子关系；文档开头缺上级时补齐虚拟占位。 */
export function buildOutlineTree(headings: readonly OutlineHeadingInput[]): OutlineNode[] {
  const roots: OutlineNode[] = [];
  const stack: OutlineNode[] = [];
  for (const heading of headings) {
    const node = makeHeadingNode(heading);
    while (stack.length > 0 && stack[stack.length - 1]!.level >= node.level) stack.pop();
    if (stack.length > 0) stack[stack.length - 1]!.children.push(node);
    else roots.push(node);
    stack.push(node);
  }

  const firstH1Index = roots.findIndex((node) => node.level === 1);
  const leading = firstH1Index === -1 ? roots : roots.slice(0, firstH1Index);
  if (leading.length === 0) {
    assignKeys(roots);
    return roots;
  }

  const maxLeadingLevel = Math.max(...leading.map((node) => node.level));
  if (maxLeadingLevel <= 1) {
    assignKeys(roots);
    return roots;
  }

  const chain: OutlineNode[] = [];
  for (let level = 1; level < maxLeadingLevel; level += 1) {
    chain.push(makeVirtualNode(level));
  }
  for (let index = 0; index < chain.length - 1; index += 1) {
    chain[index]!.children.push(chain[index + 1]!);
  }
  const byLevel = new Map(chain.map((node) => [node.level, node]));
  for (const node of leading) {
    const parent = byLevel.get(node.level - 1);
    if (parent) parent.children.push(node);
    else roots.push(node);
  }

  const wrapped = [chain[0]!, ...roots.slice(leading.length)];
  assignKeys(wrapped);
  return wrapped;
}

/** 按当前折叠集合展开为可见的扁平行（前序）。 */
export function flattenVisible(
  roots: readonly OutlineNode[],
  collapsedKeys: ReadonlySet<string>,
): OutlineRow[] {
  const rows: OutlineRow[] = [];
  const walk = (nodes: readonly OutlineNode[], depth: number): void => {
    for (const node of nodes) {
      rows.push({ node, depth });
      if (!collapsedKeys.has(node.key) && node.children.length > 0) {
        walk(node.children, depth + 1);
      }
    }
  };
  walk(roots, 0);
  return rows;
}

export function collectSubtreeKeys(node: OutlineNode): string[] {
  const keys: string[] = [];
  const walk = (current: OutlineNode): void => {
    keys.push(current.key);
    for (const child of current.children) walk(child);
  };
  walk(node);
  return keys;
}

/** 点击折叠箭头：展开态 → 折叠；折叠态 → 展开一层（只恢复该条自身）。 */
export function applyToggleCollapse(
  node: OutlineNode,
  collapsedKeys: ReadonlySet<string>,
): Set<string> {
  const next = new Set(collapsedKeys);
  if (next.has(node.key)) next.delete(node.key);
  else next.add(node.key);
  return next;
}

/** 只展开下一级：只取消该条自身的折叠，子级原有状态不变。 */
export function applyExpandNext(
  node: OutlineNode,
  collapsedKeys: ReadonlySet<string>,
): Set<string> {
  const next = new Set(collapsedKeys);
  next.delete(node.key);
  return next;
}

/** 全部展开该条：递归清除该条及所有后代的折叠状态。 */
export function applyExpandSubtree(
  node: OutlineNode,
  collapsedKeys: ReadonlySet<string>,
): Set<string> {
  const next = new Set(collapsedKeys);
  for (const key of collectSubtreeKeys(node)) next.delete(key);
  return next;
}

/**
 * 收缩至绝对级别 N：
 * - 级别 >= N 的节点折叠；
 * - 级别 < N 但直接子级跳级超过 N 的节点也折叠（保证 >N 的后代隐藏）。
 */
export function applyCollapseToLevel(
  roots: readonly OutlineNode[],
  level: number,
): Set<string> {
  const next = new Set<string>();
  const visit = (node: OutlineNode): void => {
    if (node.level >= level || node.children.some((child) => child.level > level)) {
      next.add(node.key);
    }
    for (const child of node.children) visit(child);
  };
  for (const root of roots) visit(root);
  return next;
}

interface NodeWithAncestors {
  readonly node: OutlineNode;
  readonly ancestors: readonly string[];
}

function findBySourceId(
  nodes: readonly OutlineNode[],
  sourceId: string,
  ancestors: readonly string[] = [],
): NodeWithAncestors | null {
  for (const node of nodes) {
    if (node.sourceId === sourceId) return { node, ancestors };
    const found = findBySourceId(node.children, sourceId, [...ancestors, node.key]);
    if (found) return found;
  }
  return null;
}

/**
 * 原点定位：根据焦点位置求新的折叠集合。
 * - 焦点在标题块上：只展开祖先链，不展开目标标题的子级；
 * - 焦点在正文：展开所属标题的祖先链，并把所属标题子树递归展开到最深；
 * - 焦点在第一条标题之前：返回 null（无动作）；
 * - 其他分支保持现状（不折叠、不主动展开）。
 */
export function locateFocusState(
  roots: readonly OutlineNode[],
  headings: readonly OutlineHeadingInput[],
  focusPos: number,
  collapsedKeys: ReadonlySet<string>,
): OutlineLocateResult | null {
  const insideHeading = headings.find(
    (heading) => focusPos > heading.pos && focusPos < heading.pos + heading.nodeSize,
  );
  let targetHeading: OutlineHeadingInput | undefined;
  let mode: "heading" | "body";
  if (insideHeading) {
    targetHeading = insideHeading;
    mode = "heading";
  } else {
    for (const heading of headings) {
      if (heading.pos < focusPos) targetHeading = heading;
    }
    if (!targetHeading) return null;
    mode = "body";
  }

  const found = findBySourceId(roots, targetHeading.id);
  if (!found) return null;
  const next = new Set(collapsedKeys);
  for (const key of found.ancestors) next.delete(key);
  if (mode === "body") {
    for (const key of collectSubtreeKeys(found.node)) next.delete(key);
  }
  return { collapsedKeys: next, targetKey: found.node.key, targetPos: targetHeading.pos };
}