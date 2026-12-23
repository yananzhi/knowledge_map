import { TextSelection } from "@tiptap/pm/state";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { NoteSelection } from "@knowledge-world/shared";
import type { NoteBlock, NoteEditor, NoteInlineContent, NotePartialBlock } from "./note-editor-schema.js";
import {
  applyMarkdownSliceReplacements,
  parseMarkdownSource,
  type MarkdownSourceDocument,
  type MarkdownSourceSlice,
} from "./markdown-codec.js";
import {
  mapVisibleSelectionToMarkdown,
  type EditorSelectionBlock,
} from "./markdown-selection.js";

export interface NoteEditorSelection {
  readonly anchor: number;
  readonly head: number;
}

export interface NoteTextChange {
  readonly findText: string;
  readonly replaceText: string;
}

export type NoteMarkdownReadResult =
  | { readonly status: "ready"; readonly markdown: string; readonly changedSliceIds: readonly string[] }
  | { readonly status: "blocked"; readonly sourceMarkdown: string; readonly reason: string };

export type NoteMarkdownSelectionResult =
  | { readonly status: "empty" }
  | {
    readonly status: "ready";
    readonly selection: NoteSelection;
    readonly selectedText: string;
    readonly markdownText: string;
  }
  | { readonly status: "blocked"; readonly reason: string };

export type NoteTextChangeResult =
  | { readonly status: "applied"; readonly blockIds: readonly string[] }
  | { readonly status: "blocked"; readonly reason: string };

export interface NoteEditorAdapter {
  loadMarkdown(markdown: string): void;
  readMarkdown(): NoteMarkdownReadResult;
  readMarkdownSelection(): NoteMarkdownSelectionResult;
  setReadOnly(readOnly: boolean): void;
  getSelection(): NoteEditorSelection;
  restoreSelection(selection: NoteEditorSelection): boolean;
  toggleBold(): void;
  applyTextChanges(changes: readonly NoteTextChange[]): NoteTextChangeResult;
  undo(): boolean;
  redo(): boolean;
  subscribe(listener: (result: NoteMarkdownReadResult) => void): () => void;
  dispose(): void;
}

interface SourceGroup {
  readonly slice: MarkdownSourceSlice;
  readonly blockIds: readonly string[];
}

interface EditorSegment {
  readonly groupIndex: number;
  readonly blocks: NoteBlock[];
  hasNew: boolean;
}

function blockText(block: NoteBlock): string | undefined {
  if (!Array.isArray(block.content)) {
    return undefined;
  }

  let text = "";
  for (const item of block.content) {
    if (item.type === "text") {
      text += item.text;
    } else if (item.type === "link") {
      text += item.content.map((part) => part.text).join("");
    } else {
      return undefined;
    }
  }

  return text;
}

function isPlainTextBlock(block: NoteBlock): boolean {
  if (block.type !== "paragraph" && block.type !== "heading") {
    return false;
  }
  if (!Array.isArray(block.content)) {
    return false;
  }

  return block.content.every((item) => item.type === "text" && Object.keys(item.styles).length === 0);
}

function fingerprint(block: NoteBlock): string {
  return JSON.stringify(block);
}

function requireBlockId(block: NotePartialBlock): string {
  if (!block.id) {
    throw new Error("BlockNote produced a source block without an ID");
  }
  return block.id;
}

function protectedBlock(block: NoteBlock, slice: MarkdownSourceSlice): NotePartialBlock {
  return {
    id: block.id,
    type: "protectedMarkdown",
    props: {
      markdown: slice.markdown,
      reason: slice.protectedReason ?? "extension",
    },
  };
}

interface ProtectedInlineMath {
  readonly markdown: string;
  readonly formulas: ReadonlyMap<string, string>;
}

/**
 * BlockNote's Markdown parser treats `_`, `*`, etc. inside `$...$` as Markdown
 * emphasis, splitting text nodes and even dropping characters (e.g. `g_{00}`
 * becomes italic `g{00}`). Replace each inline-math span with a plain token
 * before parsing, then restore inlineMath nodes from the token afterwards.
 */
function protectInlineMath(slice: MarkdownSourceSlice): ProtectedInlineMath {
  const spans = slice.inlineMathSpans ?? [];
  if (spans.length === 0) return { markdown: slice.markdown, formulas: new Map() };
  let markdown = slice.markdown;
  const formulas = new Map<string, string>();
  for (let index = spans.length - 1; index >= 0; index -= 1) {
    const span = spans[index];
    if (!span) continue;
    const token = `KWINLINEMATHSPAN${index}TOKEN`;
    formulas.set(token, span.formula);
    markdown = `${markdown.slice(0, span.start)}${token}${markdown.slice(span.end)}`;
  }
  return { markdown, formulas };
}

function nextInlineMathToken(text: string, remaining: ReadonlySet<string>): { index: number; token: string } | null {
  let bestIndex = -1;
  let bestToken: string | null = null;
  for (const token of remaining) {
    const index = text.indexOf(token);
    if (index >= 0 && (bestIndex < 0 || index < bestIndex)) {
      bestIndex = index;
      bestToken = token;
    }
  }
  return bestToken === null ? null : { index: bestIndex, token: bestToken };
}

function convertInlineMathContent(
  content: readonly NoteInlineContent[],
  formulas: ReadonlyMap<string, string>,
  remaining: Set<string>,
): NoteInlineContent[] {
  const converted: NoteInlineContent[] = [];
  for (const item of content) {
    if (item.type !== "text" || item.styles.code || remaining.size === 0) {
      converted.push(item);
      continue;
    }

    let remainingText = item.text;
    while (remaining.size > 0) {
      const hit = nextInlineMathToken(remainingText, remaining);
      if (!hit) break;
      const before = remainingText.slice(0, hit.index);
      if (before) converted.push({ type: "text", text: before, styles: item.styles });
      const formula = formulas.get(hit.token);
      if (formula !== undefined) {
        converted.push({ type: "inlineMath", props: { formula }, content: undefined });
      }
      remaining.delete(hit.token);
      remainingText = remainingText.slice(hit.index + hit.token.length);
    }
    if (remainingText) converted.push({ type: "text", text: remainingText, styles: item.styles });
  }
  return converted;
}

interface NoteTableContentLike {
  readonly type: "tableContent";
  readonly rows: ReadonlyArray<{ readonly cells: readonly unknown[] }>;
}

function isTableContent(value: unknown): value is NoteTableContentLike {
  return typeof value === "object"
    && value !== null
    && (value as { type?: unknown }).type === "tableContent"
    && Array.isArray((value as { rows?: unknown }).rows);
}

function convertInlineMathTableContent(
  content: NoteTableContentLike,
  formulas: ReadonlyMap<string, string>,
  remaining: Set<string>,
): unknown {
  return {
    ...content,
    rows: content.rows.map((row) => ({
      ...row,
      cells: row.cells.map((cell) => {
        if (Array.isArray(cell)) {
          return convertInlineMathContent(cell as readonly NoteInlineContent[], formulas, remaining);
        }
        if (
          typeof cell === "object"
          && cell !== null
          && Array.isArray((cell as { content?: unknown }).content)
        ) {
          return {
            ...cell,
            content: convertInlineMathContent(
              (cell as { content: readonly NoteInlineContent[] }).content,
              formulas,
              remaining,
            ),
          };
        }
        return cell;
      }),
    })),
  };
}

function convertInlineMath(
  block: NoteBlock,
  formulas: ReadonlyMap<string, string>,
  remaining: Set<string>,
): NoteBlock {
  const content = (block as { content?: unknown }).content;
  let convertedContent = content;
  if (Array.isArray(content)) {
    convertedContent = convertInlineMathContent(
      content as readonly NoteInlineContent[],
      formulas,
      remaining,
    );
  } else if (isTableContent(content)) {
    convertedContent = convertInlineMathTableContent(content, formulas, remaining);
  }
  const withContent = convertedContent === content
    ? block
    : ({ ...block, content: convertedContent } as NoteBlock);
  return {
    ...withContent,
    children: block.children.map((child) => convertInlineMath(child, formulas, remaining)),
  } as NoteBlock;
}

const SELECTION_CONTENT_TYPES = new Set([
  "paragraph",
  "heading",
  "codeBlock",
  "bulletListItem",
  "numberedListItem",
  "checkListItem",
  "toggleListItem",
  "quote",
]);

interface EditorBlockRange {
  readonly blockIndex: number;
  readonly contentStart: number;
  readonly contentEnd: number;
  readonly mappable: boolean;
  readonly text: string;
}

function selectionLeafText(leaf: ProseMirrorNode): string {
  return leaf.type.name === "hardBreak" || leaf.type.name === "hard_break" ? "\n" : "";
}

function plainTextBetween(doc: ProseMirrorNode, from: number, to: number): string {
  const start = Math.max(0, Math.min(from, doc.content.size));
  const end = Math.max(start, Math.min(to, doc.content.size));
  return doc.textBetween(start, end, "", selectionLeafText);
}

/**
 * Flatten the editor document into block-content text ranges. Only text
 * blocks are mapped; table cells and other embedded structures are kept as
 * opaque entries so selection inside them is rejected rather than guessed.
 */
function collectEditorSelectionBlocks(doc: ProseMirrorNode): {
  blocks: EditorSelectionBlock[];
  ranges: EditorBlockRange[];
} {
  const blocks: EditorSelectionBlock[] = [];
  const ranges: EditorBlockRange[] = [];
  const rootGroup = doc.firstChild;
  if (!rootGroup || rootGroup.type.name !== "blockGroup") {
    return { blocks, ranges };
  }

  const visitGroup = (group: ProseMirrorNode, groupPos: number): void => {
    group.forEach((container, offset) => {
      if (container.type.name !== "blockContainer") return;
      const containerPos = groupPos + 1 + offset;
      const contentNodes: Array<{ node: ProseMirrorNode; pos: number }> = [];
      const nestedGroups: Array<{ node: ProseMirrorNode; pos: number }> = [];
      container.forEach((child, childOffset) => {
        const childPos = containerPos + 1 + childOffset;
        if (child.type.name === "blockGroup") {
          nestedGroups.push({ node: child, pos: childPos });
        } else {
          contentNodes.push({ node: child, pos: childPos });
        }
      });
      const content = contentNodes[0];
      if (content) {
        const contentStart = content.pos + 1;
        const contentEnd = contentStart + content.node.content.size;
        const mappable = SELECTION_CONTENT_TYPES.has(content.node.type.name);
        const text = mappable ? plainTextBetween(doc, contentStart, contentEnd) : "";
        blocks.push({ text, mappable });
        ranges.push({
          blockIndex: blocks.length - 1,
          contentStart,
          contentEnd,
          mappable,
          text,
        });
      }
      for (const nested of nestedGroups) visitGroup(nested.node, nested.pos);
    });
  };

  visitGroup(rootGroup, 0);
  return { blocks, ranges };
}

export class BlockNoteMarkdownAdapter implements NoteEditorAdapter {
  private sourceDocument: MarkdownSourceDocument | undefined;
  private sourceGroups: readonly SourceGroup[] = [];
  private baselineFingerprints = new Map<string, string>();

  constructor(private readonly editor: NoteEditor) {}

  loadMarkdown(markdown: string): void {
    const document = parseMarkdownSource(markdown);
    const groups: SourceGroup[] = [];
    const blocks: NotePartialBlock[] = [];

    for (const slice of document.slices) {
      const protectedMath = protectInlineMath(slice);
      const parsedBlocks = this.editor.tryParseMarkdownToBlocks(protectedMath.markdown);
      const placeholder = parsedBlocks[0] ?? this.editor.tryParseMarkdownToBlocks(" ")[0];
      if (!placeholder) {
        throw new Error(`BlockNote could not create an editor placeholder for ${slice.id}`);
      }

      let groupSlice = slice;
      let blocksForSlice: NotePartialBlock[];
      if (slice.protectedReason || slice.nodeType === "definition") {
        groupSlice = { ...slice, protectedReason: slice.protectedReason ?? "extension" };
        blocksForSlice = [protectedBlock(placeholder, groupSlice)];
      } else if (slice.nodeType === "math") {
        blocksForSlice = [{
          id: placeholder.id,
          type: "math",
          props: { formula: slice.mathFormula ?? slice.markdown.replace(/^\$\$|\$\$$/g, "").trim() },
        }];
      } else if (parsedBlocks.length === 0) {
        groupSlice = { ...slice, protectedReason: "extension" };
        blocksForSlice = [protectedBlock(placeholder, groupSlice)];
      } else if (protectedMath.formulas.size > 0) {
        const remaining = new Set(protectedMath.formulas.keys());
        const convertedBlocks = parsedBlocks.map((block) => convertInlineMath(block, protectedMath.formulas, remaining));
        if (remaining.size > 0) {
          groupSlice = { ...slice, protectedReason: "math" };
          blocksForSlice = [protectedBlock(placeholder, groupSlice)];
        } else {
          blocksForSlice = convertedBlocks;
        }
      } else {
        blocksForSlice = parsedBlocks;
      }

      groups.push({ slice: groupSlice, blockIds: blocksForSlice.map(requireBlockId) });
      blocks.push(...blocksForSlice);
    }

    if (document.slices.length === 0) {
      const emptySlice: MarkdownSourceSlice = {
        id: "source-empty",
        start: 0,
        end: 0,
        markdown: "",
        nodeType: "paragraph",
      };
      groups.push({ slice: emptySlice, blockIds: this.editor.document.map((block) => block.id) });
    } else {
      const existingIds = this.editor.document.map((block) => block.id);
      if (existingIds.length > 0) {
        // Opening a document is not an edit. Undo must stop at the loaded state.
        this.editor.transact((tr) => {
          tr.setMeta("addToHistory", false);
          this.editor.replaceBlocks(existingIds, blocks);
        });
      } else if (blocks.length > 0) {
        throw new Error("BlockNote editor has no insertion point for the Markdown source");
      }
    }

    this.sourceDocument = document;
    this.sourceGroups = groups;
    this.baselineFingerprints = new Map(this.editor.document.map((block) => [block.id, fingerprint(block)]));
  }

  readMarkdown(): NoteMarkdownReadResult {
    const sourceDocument = this.sourceDocument;
    if (!sourceDocument) {
      return { status: "blocked", sourceMarkdown: "", reason: "Markdown has not been loaded" };
    }

    const currentBlocks = this.editor.document;
    const groupIndexByBlockId = new Map<string, number>();
    for (const [groupIndex, group] of this.sourceGroups.entries()) {
      for (const blockId of group.blockIds) {
        if (groupIndexByBlockId.has(blockId)) {
          return { status: "blocked", sourceMarkdown: sourceDocument.source, reason: "Editor block mapping is ambiguous" };
        }
        groupIndexByBlockId.set(blockId, groupIndex);
      }
    }

    // Walk the editor document once, grouping blocks into segments that belong
    // to one source slice. New blocks (and blocks moved away from a group that
    // was already emitted) are carried by the segment they currently sit in.
    const segments: EditorSegment[] = [];
    const leadingNew: NoteBlock[] = [];
    const seenGroups = new Set<number>();
    let currentSegment: EditorSegment | undefined;
    let currentGroupIndex = -1;
    for (const block of currentBlocks) {
      const mappedGroupIndex = groupIndexByBlockId.get(block.id);
      if (mappedGroupIndex === undefined) {
        if (currentSegment) {
          currentSegment.blocks.push(block);
          currentSegment.hasNew = true;
        } else {
          leadingNew.push(block);
        }
        continue;
      }
      if (currentSegment && currentSegment.groupIndex === mappedGroupIndex) {
        currentSegment.blocks.push(block);
        continue;
      }
      if (seenGroups.has(mappedGroupIndex)) {
        // The block belongs to a group that already emitted a segment. It was
        // moved; keep it at its current position as new content instead of
        // silently returning it to its old source position.
        if (currentSegment) {
          currentSegment.blocks.push(block);
          currentSegment.hasNew = true;
        } else {
          leadingNew.push(block);
        }
        continue;
      }
      if (mappedGroupIndex < currentGroupIndex) {
        return {
          status: "blocked",
          sourceMarkdown: sourceDocument.source,
          reason: "Blocks were moved across source ranges in a way that cannot be located safely",
        };
      }
      currentSegment = { groupIndex: mappedGroupIndex, blocks: [block], hasNew: false };
      segments.push(currentSegment);
      seenGroups.add(mappedGroupIndex);
      currentGroupIndex = mappedGroupIndex;
    }

    if (sourceDocument.slices.length === 0) {
      const blocks = [...leadingNew, ...segments.flatMap((segment) => segment.blocks)];
      return {
        status: "ready",
        markdown: blocks.length > 0 ? this.editor.blocksToMarkdownLossy(blocks) : "",
        changedSliceIds: [],
      };
    }

    const firstSegmentGroupIndex = segments.at(0)?.groupIndex;
    const leadingTargetIndex = firstSegmentGroupIndex ?? 0;
    const replacements: Array<{ sliceId: string; markdown: string }> = [];

    for (const [groupIndex, group] of this.sourceGroups.entries()) {
      const slice = group.slice;
      const segment = segments.find((candidate) => candidate.groupIndex === groupIndex);
      const leading = groupIndex === leadingTargetIndex ? leadingNew : [];
      if (!segment) {
        if (slice.protectedReason) {
          return {
            status: "blocked",
            sourceMarkdown: sourceDocument.source,
            reason: `A protected Markdown block was removed: ${slice.id}`,
          };
        }
        const markdown = leading.length > 0 ? this.editor.blocksToMarkdownLossy(leading) : "";
        if (markdown !== slice.markdown) replacements.push({ sliceId: slice.id, markdown });
        continue;
      }

      const originalIds = group.blockIds;
      const mappedBlocks = segment.blocks.filter((block) => groupIndexByBlockId.get(block.id) === groupIndex);
      const mappedIndices = segment.blocks
        .map((block, index) => (groupIndexByBlockId.get(block.id) === groupIndex ? index : -1))
        .filter((index) => index >= 0);
      const firstMappedIndex = mappedIndices[0] ?? -1;
      const lastMappedIndex = mappedIndices.at(-1) ?? -1;
      const newBefore = firstMappedIndex >= 0 ? segment.blocks.slice(0, firstMappedIndex) : [];
      const newAfter = lastMappedIndex >= 0 ? segment.blocks.slice(lastMappedIndex + 1) : [];
      const interleavedNew = firstMappedIndex >= 0
        && segment.blocks
          .slice(firstMappedIndex, lastMappedIndex + 1)
          .some((block) => groupIndexByBlockId.get(block.id) !== groupIndex);
      const originalsUnchanged = mappedBlocks.length === originalIds.length
        && mappedBlocks.every((block, index) => (
          block.id === originalIds[index]
          && fingerprint(block) === this.baselineFingerprints.get(block.id)
        ));

      if (slice.protectedReason) {
        if (!originalsUnchanged || interleavedNew) {
          return {
            status: "blocked",
            sourceMarkdown: sourceDocument.source,
            reason: `This Markdown block is protected (${slice.protectedReason})`,
          };
        }
        const beforeBlocks = [...leading, ...newBefore];
        const afterBlocks = newAfter;
        const parts = [
          beforeBlocks.length > 0 ? this.editor.blocksToMarkdownLossy(beforeBlocks) : "",
          slice.markdown,
          afterBlocks.length > 0 ? this.editor.blocksToMarkdownLossy(afterBlocks) : "",
        ].filter((part) => part.length > 0);
        const markdown = parts.join("\n\n");
        if (markdown !== slice.markdown) replacements.push({ sliceId: slice.id, markdown });
        continue;
      }

      if (originalsUnchanged && !interleavedNew) {
        const beforeBlocks = [...leading, ...newBefore];
        const afterBlocks = newAfter;
        const parts = [
          beforeBlocks.length > 0 ? this.editor.blocksToMarkdownLossy(beforeBlocks) : "",
          slice.markdown,
          afterBlocks.length > 0 ? this.editor.blocksToMarkdownLossy(afterBlocks) : "",
        ].filter((part) => part.length > 0);
        const markdown = parts.join("\n\n");
        if (markdown !== slice.markdown) replacements.push({ sliceId: slice.id, markdown });
        continue;
      }

      replacements.push({
        sliceId: slice.id,
        markdown: this.editor.blocksToMarkdownLossy([...leading, ...segment.blocks]),
      });
    }

    try {
      return {
        status: "ready",
        markdown: applyMarkdownSliceReplacements(sourceDocument, replacements),
        changedSliceIds: replacements
          .filter((replacement) => sourceDocument.slices.some((slice) => slice.id === replacement.sliceId && slice.markdown !== replacement.markdown))
          .map((replacement) => replacement.sliceId),
      };
    } catch (error) {
      return {
        status: "blocked",
        sourceMarkdown: sourceDocument.source,
        reason: error instanceof Error ? error.message : "Markdown source could not be reconstructed",
      };
    }
  }

  readMarkdownSelection(): NoteMarkdownSelectionResult {
    const state = this.editor.prosemirrorState;
    const selection = state.selection;
    if (selection.empty || selection.from === selection.to) {
      return { status: "empty" };
    }
    const selectedText = plainTextBetween(state.doc, selection.from, selection.to);
    if (selectedText.length === 0) {
      return { status: "empty" };
    }
    const markdown = this.readMarkdown();
    if (markdown.status !== "ready") {
      return { status: "blocked", reason: markdown.reason };
    }

    const { blocks, ranges } = collectEditorSelectionBlocks(state.doc);
    if (ranges.length === 0) {
      return { status: "blocked", reason: "editor has no text blocks" };
    }
    const first = ranges[0];
    const last = ranges[ranges.length - 1];
    const locate = (pos: number, preferFollowing: boolean): number => {
      const exact = ranges.findIndex((range) => pos >= range.contentStart && pos <= range.contentEnd);
      if (exact >= 0) return exact;
      if (pos < first.contentStart) return 0;
      if (pos > last.contentEnd) return ranges.length - 1;
      if (preferFollowing) {
        const next = ranges.findIndex((range) => range.contentStart >= pos);
        if (next >= 0) return next;
        return ranges.length - 1;
      }
      for (let index = ranges.length - 1; index >= 0; index -= 1) {
        if (ranges[index].contentEnd <= pos) return index;
      }
      return 0;
    };

    const startIndex = locate(selection.from, false);
    const endIndex = locate(selection.to, true);
    if (startIndex > endIndex) {
      return { status: "blocked", reason: "selection endpoints are not in document order" };
    }
    const startRange = ranges[startIndex];
    const startPos = Math.max(startRange.contentStart, Math.min(selection.from, startRange.contentEnd));
    const startOffset = plainTextBetween(state.doc, startRange.contentStart, startPos).length;
    let endRange = ranges[endIndex];
    const endPos = Math.max(endRange.contentStart, Math.min(selection.to, endRange.contentEnd));
    let endOffset = plainTextBetween(state.doc, endRange.contentStart, endPos).length;
    if (endOffset === 0 && endIndex > startIndex) {
      const previous = ranges[endIndex - 1];
      if (previous.mappable) {
        endRange = previous;
        endOffset = previous.text.length;
      }
    }
    if (!startRange.mappable || !endRange.mappable) {
      return { status: "blocked", reason: "selection is inside a block that cannot be mapped to Markdown" };
    }

    const mapped = mapVisibleSelectionToMarkdown(markdown.markdown, blocks, {
      startBlock: startRange.blockIndex,
      startOffset,
      endBlock: endRange.blockIndex,
      endOffset,
    });
    if (mapped.status === "blocked") return mapped;
    return {
      status: "ready",
      selection: { from: mapped.from, to: mapped.to },
      selectedText,
      markdownText: mapped.text,
    };
  }

  setReadOnly(readOnly: boolean): void {
    this.editor.isEditable = !readOnly;
  }

  getSelection(): NoteEditorSelection {
    const selection = this.editor.prosemirrorState.selection;
    return { anchor: selection.anchor, head: selection.head };
  }

  restoreSelection(selection: NoteEditorSelection): boolean {
    const state = this.editor.prosemirrorState;
    const maximumPosition = state.doc.content.size;
    if (
      selection.anchor < 0 ||
      selection.head < 0 ||
      selection.anchor > maximumPosition ||
      selection.head > maximumPosition
    ) {
      return false;
    }

    try {
      const textSelection = TextSelection.create(state.doc, selection.anchor, selection.head);
      this.editor.prosemirrorView.dispatch(state.tr.setSelection(textSelection).scrollIntoView());
      return true;
    } catch {
      return false;
    }
  }

  toggleBold(): void {
    if (this.editor.getActiveStyles().bold) {
      this.editor.removeStyles({ bold: true });
    } else {
      this.editor.addStyles({ bold: true });
    }
  }

  applyTextChanges(changes: readonly NoteTextChange[]): NoteTextChangeResult {
    const updatedBlocks: string[] = [];
    const seenBlocks = new Set<string>();

    for (const change of changes) {
      if (change.findText.length === 0) {
        return { status: "blocked", reason: "A text change must include a non-empty source phrase" };
      }

      let match: NoteBlock | undefined;
      let matchCount = 0;
      for (const block of this.editor.document) {
        const group = this.sourceGroups.find((candidate) => candidate.blockIds.includes(block.id));
        if (group?.slice.protectedReason) {
          continue;
        }
        const text = blockText(block);
        if (!text) {
          continue;
        }
        let offset = text.indexOf(change.findText);
        while (offset >= 0) {
          matchCount += 1;
          match = block;
          offset = text.indexOf(change.findText, offset + change.findText.length);
        }
      }

      if (matchCount !== 1 || !match) {
        return { status: "blocked", reason: `Expected one editable match, found ${matchCount}` };
      }
      if (!isPlainTextBlock(match) || seenBlocks.has(match.id)) {
        return { status: "blocked", reason: "The target block contains formatting or another pending change" };
      }

      const text = blockText(match);
      if (text === undefined) {
        return { status: "blocked", reason: "The target block is not plain text" };
      }
      const nextText = text.replace(change.findText, change.replaceText);
      const content: NonNullable<NotePartialBlock["content"]> = [
        { type: "text", text: nextText, styles: {} },
      ];
      this.editor.updateBlock(match.id, { content });
      seenBlocks.add(match.id);
      updatedBlocks.push(match.id);
    }

    return { status: "applied", blockIds: updatedBlocks };
  }

  undo(): boolean {
    return this.editor.undo();
  }

  redo(): boolean {
    return this.editor.redo();
  }

  subscribe(listener: (result: NoteMarkdownReadResult) => void): () => void {
    return this.editor.onChange(() => listener(this.readMarkdown()));
  }

  dispose(): void {
    this.sourceDocument = undefined;
    this.sourceGroups = [];
    this.baselineFingerprints.clear();
  }
}
