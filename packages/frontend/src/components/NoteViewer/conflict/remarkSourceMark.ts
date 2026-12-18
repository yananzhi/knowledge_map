import type { NoteDiffAnnotation, NoteDiffMarkKind } from "../../../services/notes/note-conflict-diff.js";

export interface RemarkSourceMarkOptions {
  readonly annotations?: readonly NoteDiffAnnotation[];
  readonly activeGroupId?: string | null;
}

interface MarkdownPoint {
  readonly line?: number;
}

interface MarkdownPosition {
  readonly start?: MarkdownPoint;
  readonly end?: MarkdownPoint;
}

interface MarkdownNode {
  readonly type: string;
  readonly position?: MarkdownPosition;
  readonly children?: readonly MarkdownNode[];
  readonly data?: {
    readonly hProperties?: Record<string, unknown>;
  };
}

const BLOCK_MARK_TYPES = new Set([
  "heading",
  "paragraph",
  "code",
  "math",
  "table",
  "thematicBreak",
  "html",
]);

const UNMARKED_TYPES = new Set([
  "definition",
  "footnoteDefinition",
]);

const KIND_CLASS: Readonly<Record<NoteDiffMarkKind, string>> = {
  "conflict": "note-diff-conflict",
  "local-only": "note-diff-local",
  "remote-only": "note-diff-remote",
};

const KIND_PRIORITY: Readonly<Record<NoteDiffMarkKind, number>> = {
  "conflict": 3,
  "local-only": 2,
  "remote-only": 1,
};

function lineRange(node: MarkdownNode): { readonly start: number; readonly end: number } | null {
  const start = node.position?.start?.line;
  const end = node.position?.end?.line;
  if (typeof start !== "number" || typeof end !== "number") return null;
  return { start, end };
}

function hittingAnnotations(
  start: number,
  end: number,
  annotations: readonly NoteDiffAnnotation[],
): NoteDiffAnnotation[] {
  return annotations.filter((annotation) => (
    annotation.startLine <= annotation.endLine
    && annotation.startLine <= end
    && start <= annotation.endLine
  ));
}

function applyMark(
  node: MarkdownNode,
  hits: readonly NoteDiffAnnotation[],
  activeGroupId: string | null,
): void {
  if (hits.length === 0 || !node.position) return;
  const range = lineRange(node);
  if (!range) return;
  const ids = [...new Set(hits.map((hit) => hit.groupId))];
  const topKind = hits.reduce<NoteDiffMarkKind>((best, hit) => (
    KIND_PRIORITY[hit.kind] > KIND_PRIORITY[best] ? hit.kind : best
  ), hits[0]!.kind);
  const classNames = ["note-diff-block", KIND_CLASS[topKind]];
  if (activeGroupId && ids.includes(activeGroupId)) classNames.push("note-diff-active");
  const hProperties = node.data?.hProperties ?? {};
  hProperties["data-md-start"] = String(range.start);
  hProperties["data-md-end"] = String(range.end);
  hProperties["data-mark-ids"] = ids.join(" ");
  hProperties.className = classNames;
  if (!node.data) {
    (node as { data?: { hProperties?: Record<string, unknown> } }).data = { hProperties };
  } else if (!node.data.hProperties) {
    (node as { data: { hProperties?: Record<string, unknown> } }).data.hProperties = hProperties;
  }
}

function walkNode(
  node: MarkdownNode,
  annotations: readonly NoteDiffAnnotation[],
  activeGroupId: string | null,
): void {
  if (UNMARKED_TYPES.has(node.type)) return;
  const range = lineRange(node);
  if (!range) return;
  if (BLOCK_MARK_TYPES.has(node.type)) {
    applyMark(node, hittingAnnotations(range.start, range.end, annotations), activeGroupId);
    return;
  }
  if (node.type === "blockquote") {
    for (const child of node.children ?? []) {
      walkNode(child, annotations, activeGroupId);
    }
    return;
  }
  if (node.type === "list") {
    for (const item of node.children ?? []) {
      if (item.type === "listItem") {
        const itemRange = lineRange(item);
        if (itemRange) {
          applyMark(item, hittingAnnotations(itemRange.start, itemRange.end, annotations), activeGroupId);
        }
      }
    }
  }
}

/**
 * remark plugin that annotates block-level mdast nodes with the line-range
 * diff groups that touch them. Attributes are written into `data.hProperties`
 * so ReactMarkdown outputs `data-md-*`, `data-mark-ids` and `class` directly
 * during the single render pass — no post-render text matching.
 */
interface HastNode {
  readonly type: string;
  readonly tagName?: string;
  readonly properties?: Record<string, unknown>;
  readonly children?: HastNode[];
}

/**
 * rehype-katex replaces the whole `<pre>` that wraps a display-math `<code>`,
 * dropping any properties attached to it. Wrap marked math `<pre>` blocks in a
 * plain `<div>` first so the diff marks survive KaTeX rendering.
 */
export function rehypeWrapMathMarks() {
  return (tree: HastNode): void => {
    const children = tree.children;
    if (!children) return;
    for (let index = 0; index < children.length; index += 1) {
      const node = children[index];
      if (
        !node
        || node.type !== "element"
        || node.tagName !== "pre"
        || !node.properties
        || !("data-mark-ids" in node.properties)
      ) {
        continue;
      }
      const rawClass = node.properties.className;
      const classNames = Array.isArray(rawClass)
        ? rawClass.filter((item): item is string => typeof item === "string")
        : typeof rawClass === "string" ? [rawClass] : [];
      children[index] = {
        type: "element",
        tagName: "div",
        properties: {
          ...node.properties,
          className: [...classNames, "note-diff-math-wrap"],
        },
        children: [node],
      };
    }
  };
}

export function remarkSourceMark(options: RemarkSourceMarkOptions = {}) {
  const annotations = options.annotations ?? [];
  const activeGroupId = options.activeGroupId ?? null;
  return (tree: MarkdownNode): void => {
    if (annotations.length === 0) return;
    for (const child of tree.children ?? []) {
      walkNode(child, annotations, activeGroupId);
    }
  };
}
