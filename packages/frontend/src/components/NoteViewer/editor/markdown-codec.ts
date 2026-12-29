import remarkCjkFriendly from "remark-cjk-friendly/parseOnly";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import { unified } from "unified";

export type ProtectedMarkdownReason = "html" | "math" | "extension";

export interface InlineMathSpan {
  /** Offset relative to the slice markdown. */
  readonly start: number;
  /** Offset relative to the slice markdown (exclusive, includes delimiters). */
  readonly end: number;
  readonly formula: string;
}

export interface MarkdownSourceSlice {
  readonly id: string;
  readonly start: number;
  readonly end: number;
  readonly markdown: string;
  readonly nodeType: string;
  readonly protectedReason?: ProtectedMarkdownReason;
  readonly mathFormula?: string;
  readonly inlineMathFormulas?: readonly string[];
  /** Inline-math source spans; used to shield formulas from BlockNote's Markdown parser. */
  readonly inlineMathSpans?: readonly InlineMathSpan[];
}

export interface MarkdownSourceDocument {
  readonly source: string;
  readonly slices: readonly MarkdownSourceSlice[];
}

export interface MarkdownSliceReplacement {
  readonly sliceId: string;
  readonly markdown: string;
}

interface MarkdownPosition {
  readonly start: { readonly offset?: number };
  readonly end: { readonly offset?: number };
}

interface MarkdownAstNode {
  readonly type: string;
  readonly position?: MarkdownPosition;
  readonly children?: readonly MarkdownAstNode[];
  readonly value?: string;
}

const markdownParser = unified().use(remarkParse).use(remarkGfm).use(remarkMath).use(remarkCjkFriendly);
const supportedTopLevelTypes = new Set([
  "blockquote",
  "code",
  "definition",
  "heading",
  "list",
  "math",
  "paragraph",
  "table",
  "thematicBreak",
]);
const protectedNodeReasons: Readonly<Record<string, ProtectedMarkdownReason>> = {
  html: "html",
  footnoteDefinition: "extension",
  footnoteReference: "extension",
  mdxFlowExpression: "extension",
  mdxJsxFlowElement: "extension",
  mdxJsxTextElement: "extension",
  mdxTextExpression: "extension",
  textDirective: "extension",
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isAstNode(value: unknown): value is MarkdownAstNode {
  if (!isObject(value) || typeof value.type !== "string") {
    return false;
  }

  if ("position" in value && value.position !== undefined) {
    if (!isObject(value.position) || !isObject(value.position.start) || !isObject(value.position.end)) {
      return false;
    }
    if (
      ("offset" in value.position.start && value.position.start.offset !== undefined && typeof value.position.start.offset !== "number") ||
      ("offset" in value.position.end && value.position.end.offset !== undefined && typeof value.position.end.offset !== "number")
    ) {
      return false;
    }
  }

  if ("value" in value && value.value !== undefined && typeof value.value !== "string") {
    return false;
  }

  if ("children" in value && value.children !== undefined) {
    return Array.isArray(value.children) && value.children.every(isAstNode);
  }

  return true;
}

function hasNodeType(node: MarkdownAstNode, types: Readonly<Record<string, ProtectedMarkdownReason>>): ProtectedMarkdownReason | undefined {
  const ownReason = types[node.type];
  if (ownReason) {
    return ownReason;
  }

  for (const child of node.children ?? []) {
    const childReason = hasNodeType(child, types);
    if (childReason) {
      return childReason;
    }
  }

  return undefined;
}

function inlineMathFormulas(node: MarkdownAstNode): string[] {
  const formulas = node.type === "inlineMath" && typeof node.value === "string" ? [node.value] : [];
  for (const child of node.children ?? []) {
    formulas.push(...inlineMathFormulas(child));
  }
  return formulas;
}

function inlineMathSpans(node: MarkdownAstNode, sliceStart: number): InlineMathSpan[] {
  const spans: InlineMathSpan[] = [];
  const visit = (current: MarkdownAstNode): void => {
    if (current.type === "inlineMath" && typeof current.value === "string") {
      const start = current.position?.start.offset;
      const end = current.position?.end.offset;
      if (typeof start === "number" && typeof end === "number" && start >= sliceStart && end > start) {
        spans.push({ start: start - sliceStart, end: end - sliceStart, formula: current.value });
        return;
      }
    }
    for (const child of current.children ?? []) visit(child);
  };
  visit(node);
  return spans;
}

function protectedReasonFor(node: MarkdownAstNode, markdown: string): ProtectedMarkdownReason | undefined {
  const syntaxReason = hasNodeType(node, protectedNodeReasons);
  if (syntaxReason) {
    return syntaxReason;
  }

  if (!supportedTopLevelTypes.has(node.type) || /^\s*:{3,}[A-Za-z][\w-]*/m.test(markdown)) {
    return "extension";
  }

  return undefined;
}

/**
 * remark-math 把单行 `$$...$$` 解析成 paragraph > inlineMath，而多行
 * `$$\n...\n$$` 才是 math 节点。两者都应作为独立公式块展示，且不能在
 * 行内公式转换时残留 `$$...$$` 外侧的孤立 `$`。
 */
function singleLineDisplayMath(node: MarkdownAstNode, markdown: string): string | null {
  if (node.type !== "paragraph") return null;
  const trimmed = markdown.trim();
  if (!trimmed.startsWith("$$") || !trimmed.endsWith("$$") || trimmed.length <= 4) return null;
  if (node.children?.length !== 1) return null;
  const child = node.children[0];
  if (!child || child.type !== "inlineMath" || typeof child.value !== "string") return null;
  return child.value;
}

export function parseMarkdownSource(source: string): MarkdownSourceDocument {
  const parsed: unknown = markdownParser.parse(source);
  if (!isAstNode(parsed) || parsed.type !== "root" || !parsed.children) {
    throw new Error("Markdown parser returned an invalid source tree");
  }

  const slices: MarkdownSourceSlice[] = [];
  let previousEnd = 0;

  for (const [index, node] of parsed.children.entries()) {
    const rawStart = node.position?.start.offset;
    const end = node.position?.end.offset;
    // remark can report a Setext heading starting at an earlier definition
    // (e.g. "[foo]: /url\nbar\n==="); clamp so source slices stay disjoint.
    const start = rawStart === undefined ? undefined : Math.max(rawStart, previousEnd);
    if (start === undefined || end === undefined || end < start || end > source.length) {
      throw new Error(`Markdown source positions are invalid at block ${index}`);
    }

    const markdown = source.slice(start, end);
    const displayMath = singleLineDisplayMath(node, markdown);
    const nodeType = displayMath !== null ? "math" : node.type;
    const protectedReason = displayMath !== null ? undefined : protectedReasonFor(node, markdown);
    const formulas = displayMath !== null ? [] : inlineMathFormulas(node);
    const spans = displayMath !== null ? [] : inlineMathSpans(node, start);
    slices.push({
      id: `source-${index}`,
      start,
      end,
      markdown,
      nodeType,
      ...(protectedReason ? { protectedReason } : {}),
      ...(displayMath !== null
        ? { mathFormula: displayMath }
        : node.type === "math" && typeof node.value === "string"
          ? { mathFormula: node.value }
          : {}),
      ...(formulas.length > 0 ? { inlineMathFormulas: formulas } : {}),
      ...(spans.length > 0 ? { inlineMathSpans: spans } : {}),
    });
    previousEnd = end;
  }

  return { source, slices };
}

export function applyMarkdownSliceReplacements(
  document: MarkdownSourceDocument,
  replacements: readonly MarkdownSliceReplacement[],
): string {
  const byId = new Map<string, MarkdownSliceReplacement>();
  for (const replacement of replacements) {
    if (byId.has(replacement.sliceId)) {
      throw new Error(`Markdown slice was replaced more than once: ${replacement.sliceId}`);
    }
    byId.set(replacement.sliceId, replacement);
  }

  const slicesById = new Map(document.slices.map((slice) => [slice.id, slice]));
  for (const replacement of replacements) {
    if (!slicesById.has(replacement.sliceId)) {
      throw new Error(`Markdown slice does not belong to this document: ${replacement.sliceId}`);
    }
  }

  const ordered = [...replacements].sort((left, right) => {
    const leftSlice = slicesById.get(left.sliceId);
    const rightSlice = slicesById.get(right.sliceId);
    if (!leftSlice || !rightSlice) {
      return 0;
    }
    return rightSlice.start - leftSlice.start;
  });

  let result = document.source;
  for (const replacement of ordered) {
    const slice = slicesById.get(replacement.sliceId);
    if (!slice) {
      throw new Error(`Markdown slice does not belong to this document: ${replacement.sliceId}`);
    }
    result = `${result.slice(0, slice.start)}${replacement.markdown}${result.slice(slice.end)}`;
  }

  return result;
}