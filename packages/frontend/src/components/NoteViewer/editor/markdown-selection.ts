import remarkCjkFriendly from "remark-cjk-friendly/parseOnly";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import { unified } from "unified";

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkMath).use(remarkCjkFriendly);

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

interface TextSegment {
  readonly plainStart: number;
  readonly length: number;
  readonly sourceStart: number;
}

interface MarkdownLeaf {
  readonly text: string;
  readonly segments: readonly TextSegment[];
  readonly mappable: boolean;
}

interface LeafBuilder {
  text: string;
  segments: TextSegment[];
  mappable: boolean;
}

export interface EditorSelectionBlock {
  readonly text: string;
  /** False for blocks whose source shape (tables, embedded media, ...) this mapper does not map. */
  readonly mappable: boolean;
}

export interface EditorSelectionSpan {
  readonly startBlock: number;
  readonly startOffset: number;
  readonly endBlock: number;
  readonly endOffset: number;
}

export type MarkdownSelectionMapping =
  | { readonly status: "mapped"; readonly from: number; readonly to: number; readonly text: string }
  | { readonly status: "blocked"; readonly reason: string };

const COMBINING_MARK = /\p{M}/u;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isMarkdownAstNode(value: unknown): value is MarkdownAstNode {
  if (!isObject(value) || typeof value.type !== "string") return false;
  if (value.position !== undefined) {
    if (!isObject(value.position) || !isObject(value.position.start) || !isObject(value.position.end)) return false;
    if (
      (typeof value.position.start.offset !== "number" && value.position.start.offset !== undefined)
      || (typeof value.position.end.offset !== "number" && value.position.end.offset !== undefined)
    ) {
      return false;
    }
  }
  if (value.children !== undefined && (!Array.isArray(value.children) || !value.children.every(isMarkdownAstNode))) {
    return false;
  }
  return value.value === undefined || typeof value.value === "string";
}

function appendContiguous(builder: LeafBuilder, value: string, sourceStart: number): void {
  if (value.length === 0) return;
  builder.segments.push({
    plainStart: builder.text.length,
    length: value.length,
    sourceStart,
  });
  builder.text += value;
}

function appendUnmappable(builder: LeafBuilder, value: string): void {
  builder.text += value;
  builder.mappable = false;
}

function appendInlineChildren(builder: LeafBuilder, children: readonly MarkdownAstNode[], source: string): void {
  for (const child of children) appendInlineNode(builder, child, source);
}

function appendInlineNode(builder: LeafBuilder, node: MarkdownAstNode, source: string): void {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  switch (node.type) {
    case "text": {
      const value = node.value ?? "";
      if (value.length === 0) return;
      if (start === undefined || end === undefined || source.slice(start, end) !== value) {
        appendUnmappable(builder, value);
        return;
      }
      appendContiguous(builder, value, start);
      return;
    }
    case "inlineCode": {
      const value = node.value ?? "";
      if (value.length === 0) return;
      if (start === undefined || end === undefined) {
        appendUnmappable(builder, value);
        return;
      }
      const slice = source.slice(start, end);
      const found = slice.indexOf(value);
      if (found < 0 || slice.slice(found, found + value.length) !== value) {
        appendUnmappable(builder, value);
        return;
      }
      appendContiguous(builder, value, start + found);
      return;
    }
    case "break": {
      if (start === undefined || end === undefined || end <= start) {
        appendUnmappable(builder, "\n");
        return;
      }
      const slice = source.slice(start, end);
      const newline = slice.lastIndexOf("\n");
      appendContiguous(builder, "\n", start + (newline >= 0 ? newline : slice.length - 1));
      return;
    }
    case "emphasis":
    case "strong":
    case "delete":
    case "link":
    case "linkReference": {
      appendInlineChildren(builder, node.children ?? [], source);
      return;
    }
    case "image":
    case "imageReference":
    case "inlineMath":
      // These are atom nodes in the editor; BlockNote text extraction omits them.
      return;
    default: {
      const value = node.value;
      if (value !== undefined && start !== undefined && end !== undefined && source.slice(start, end) === value) {
        appendContiguous(builder, value, start);
      } else {
        builder.mappable = false;
      }
    }
  }
}

function finalizeLeaf(builder: LeafBuilder): MarkdownLeaf {
  let covered = 0;
  let mappable = builder.mappable;
  for (const segment of builder.segments) {
    if (segment.plainStart !== covered) {
      mappable = false;
      break;
    }
    covered += segment.length;
  }
  if (covered !== builder.text.length) mappable = false;
  return { text: builder.text, segments: builder.segments, mappable };
}

function buildInlineLeaf(node: MarkdownAstNode, source: string): MarkdownLeaf {
  const builder: LeafBuilder = { text: "", segments: [], mappable: true };
  appendInlineChildren(builder, node.children ?? [], source);
  return finalizeLeaf(builder);
}

function buildCodeLeaf(node: MarkdownAstNode, source: string): MarkdownLeaf {
  const value = node.value ?? "";
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  const builder: LeafBuilder = { text: "", segments: [], mappable: true };
  if (value.length === 0) return finalizeLeaf(builder);
  if (start === undefined || end === undefined) {
    appendUnmappable(builder, value);
    return finalizeLeaf(builder);
  }
  const slice = source.slice(start, end);
  const found = slice.indexOf(value);
  if (found < 0 || slice.slice(found, found + value.length) !== value) {
    appendUnmappable(builder, value);
    return finalizeLeaf(builder);
  }
  appendContiguous(builder, value, start + found);
  return finalizeLeaf(builder);
}

function collectMarkdownLeaves(source: string): MarkdownLeaf[] {
  const parsed: unknown = parser.parse(source);
  if (!isMarkdownAstNode(parsed) || parsed.type !== "root" || !parsed.children) return [];
  const leaves: MarkdownLeaf[] = [];

  const visitBlocks = (nodes: readonly MarkdownAstNode[]): void => {
    for (const node of nodes) visitBlock(node);
  };
  const visitBlock = (node: MarkdownAstNode): void => {
    switch (node.type) {
      case "paragraph":
      case "heading":
        leaves.push(buildInlineLeaf(node, source));
        return;
      case "code":
        leaves.push(buildCodeLeaf(node, source));
        return;
      case "list":
      case "listItem":
        visitBlocks(node.children ?? []);
        return;
      case "blockquote":
        visitBlocks(node.children ?? []);
        return;
      default:
        // Tables, math, HTML, definitions, thematic breaks, and extension nodes
        // are intentionally not selected through this text mapper.
        return;
    }
  };

  visitBlocks(parsed.children);
  return leaves;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function isCombiningAt(text: string, index: number): boolean {
  if (index < 0 || index >= text.length) return false;
  const codePoint = text.codePointAt(index);
  if (codePoint === undefined) return false;
  return COMBINING_MARK.test(String.fromCodePoint(codePoint));
}

function normalizeStart(text: string, start: number): number {
  let index = start;
  while (index > 0) {
    if (index < text.length) {
      const code = text.charCodeAt(index);
      const previous = text.charCodeAt(index - 1);
      if (isLowSurrogate(code) && isHighSurrogate(previous)) {
        index -= 1;
        continue;
      }
      if (isCombiningAt(text, index)) {
        index -= 1;
        continue;
      }
    }
    break;
  }
  return index;
}

function normalizeEnd(text: string, end: number): number {
  let index = end;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    const previous = index > 0 ? text.charCodeAt(index - 1) : -1;
    if (isLowSurrogate(code) && isHighSurrogate(previous)) {
      index += 1;
      continue;
    }
    if (isCombiningAt(text, index)) {
      index += 1;
      continue;
    }
    break;
  }
  return index;
}

function sourceStartAt(leaf: MarkdownLeaf, offset: number): number | null {
  if (offset < 0 || offset > leaf.text.length) return null;
  for (const segment of leaf.segments) {
    if (offset < segment.plainStart + segment.length) {
      return segment.sourceStart + (offset - segment.plainStart);
    }
  }
  const last = leaf.segments.at(-1);
  return last ? last.sourceStart + last.length : null;
}

function sourceEndAt(leaf: MarkdownLeaf, offset: number): number | null {
  if (offset <= 0) return sourceStartAt(leaf, 0);
  if (offset > leaf.text.length) return null;
  for (const segment of leaf.segments) {
    if (offset <= segment.plainStart + segment.length) {
      return segment.sourceStart + (offset - segment.plainStart);
    }
  }
  return null;
}

function isSafeUtf16Boundary(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return true;
  const before = text.charCodeAt(index - 1);
  const after = text.charCodeAt(index);
  return !(isHighSurrogate(before) && isLowSurrogate(after));
}

/**
 * Map a text selection expressed in editor-block coordinates to the matching
 * UTF-16 range of the current Markdown. Blocks whose visible text cannot be
 * aligned to a parsed Markdown leaf are rejected instead of guessing.
 */
export function mapVisibleSelectionToMarkdown(
  markdown: string,
  blocks: readonly EditorSelectionBlock[],
  span: EditorSelectionSpan,
): MarkdownSelectionMapping {
  const { startBlock, startOffset, endBlock, endOffset } = span;
  if (startBlock < 0 || endBlock < 0 || startBlock >= blocks.length || endBlock >= blocks.length) {
    return { status: "blocked", reason: "selection blocks are out of range" };
  }
  if (startBlock > endBlock || (startBlock === endBlock && startOffset >= endOffset)) {
    return { status: "blocked", reason: "selection is empty or reversed" };
  }
  const startEditorBlock = blocks[startBlock];
  const endEditorBlock = blocks[endBlock];
  if (!startEditorBlock.mappable || !endEditorBlock.mappable) {
    return { status: "blocked", reason: "selection starts or ends in a block that cannot be mapped to Markdown" };
  }
  if (
    startOffset < 0 || startOffset > startEditorBlock.text.length
    || endOffset < 0 || endOffset > endEditorBlock.text.length
  ) {
    return { status: "blocked", reason: "selection offset is out of range" };
  }

  const leaves = collectMarkdownLeaves(markdown).filter((leaf) => leaf.text.length > 0);
  const editorBlocks = blocks
    .map((block, index) => ({ block, index }))
    .filter(({ block }) => block.mappable && block.text.length > 0);
  const n = editorBlocks.length;
  const m = leaves.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = editorBlocks[i].block.text === leaves[j].text
        ? dp[i + 1][j + 1] + 1
        : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const mapped = new Map<number, MarkdownLeaf>();
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (editorBlocks[i].block.text === leaves[j].text) {
      mapped.set(editorBlocks[i].index, leaves[j]);
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i += 1;
    } else {
      j += 1;
    }
  }

  const startLeaf = mapped.get(startBlock);
  const endLeaf = mapped.get(endBlock);
  if (!startLeaf || !endLeaf) {
    return { status: "blocked", reason: "selection block could not be aligned to the current Markdown" };
  }

  let adjustedStart = normalizeStart(startLeaf.text, startOffset);
  let adjustedEnd = normalizeEnd(endLeaf.text, endOffset);
  if (startBlock === endBlock) {
    adjustedStart = normalizeStart(startLeaf.text, startOffset);
    adjustedEnd = normalizeEnd(startLeaf.text, endOffset);
    if (adjustedStart >= adjustedEnd) {
      return { status: "blocked", reason: "selection is empty after grapheme expansion" };
    }
  }
  if (startLeaf.mappable === false || endLeaf.mappable === false) {
    return { status: "blocked", reason: "selection block contains inline syntax that cannot be mapped safely" };
  }
  const from = sourceStartAt(startLeaf, adjustedStart);
  const to = endOffset === 0 && startBlock !== endBlock
    ? sourceStartAt(endLeaf, 0)
    : sourceEndAt(endLeaf, adjustedEnd);
  if (from === null || to === null || from > to || from < 0 || to > markdown.length) {
    return { status: "blocked", reason: "mapped Markdown range is invalid" };
  }
  if (!isSafeUtf16Boundary(markdown, from) || !isSafeUtf16Boundary(markdown, to)) {
    return { status: "blocked", reason: "mapped Markdown range would split a surrogate pair" };
  }
  return { status: "mapped", from, to, text: markdown.slice(from, to) };
}
