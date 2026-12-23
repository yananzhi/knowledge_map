import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import type { Definition, PhrasingContent, Root, RootContent } from "mdast";
import type {} from "mdast-util-math";
import type { NoteInlineContent, NotePartialBlock } from "./note-editor-schema.js";

const markdownParser = unified().use(remarkParse).use(remarkGfm).use(remarkMath);

interface InlineStyleState {
  readonly bold?: true;
  readonly italic?: true;
  readonly strike?: true;
  readonly code?: true;
}

interface ConvertContext {
  readonly source: string;
  readonly definitions: ReadonlyMap<string, Definition>;
}

function normalizeLabel(value: string): string {
  return value.replace(/\s+/g, " ").trim().toLowerCase().toUpperCase();
}

function isHexDigit(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

// Mirrors micromark's normalizeUri (used by remark-rehype): percent-encode
// unsafe characters while preserving already valid %XX sequences.
function normalizeUri(value: string): string {
  const result: string[] = [];
  let start = 0;
  let skip = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    let replace = "";
    if (code === 37 && isHexDigit(value.charCodeAt(index + 1)) && isHexDigit(value.charCodeAt(index + 2))) {
      skip = 2;
    } else if (code < 128) {
      if (!/[!#$&-;=?-Z_a-z~]/.test(String.fromCharCode(code))) {
        replace = String.fromCharCode(code);
      }
    } else if (code > 55_295 && code < 57_344) {
      const next = value.charCodeAt(index + 1);
      if (code < 56_320 && next > 56_319 && next < 57_344) {
        replace = String.fromCharCode(code, next);
        skip = 1;
      } else {
        replace = "\uFFFD";
      }
    } else {
      replace = String.fromCharCode(code);
    }
    if (replace) {
      result.push(value.slice(start, index), encodeURIComponent(replace));
      start = index + skip + 1;
      replace = "";
    }
    if (skip) {
      index += skip;
      skip = 0;
    }
  }
  return result.join("") + value.slice(start);
}

function codePointToString(code: number): string {
  if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
    return "\uFFFD";
  }
  return String.fromCodePoint(code);
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&#[xX]([0-9a-fA-F]+);?/g, (_match, hex: string) => codePointToString(Number.parseInt(hex, 16)))
    .replace(/&#([0-9]+);?/g, (_match, decimal: string) => codePointToString(Number.parseInt(decimal, 10)))
    .replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (match, name: string) => {
      if (name === "amp") return "&";
      if (name === "lt") return "<";
      if (name === "gt") return ">";
      if (name === "quot") return "\"";
      if (name === "apos") return "'";
      if (name === "nbsp") return "\u00a0";
      return match;
    });
}

function isSafeMarkdownUrl(url: string): boolean {
  const compact = url.replace(/[\u0000-\u0020\u007f]+/g, "").toLowerCase();
  if (compact.startsWith("data:")) {
    return /^data:image\/(gif|png|jpeg|webp);/.test(compact);
  }
  return !/^(javascript|vbscript|file):/.test(compact);
}

function decodedSourceForNode(node: { readonly position?: { readonly start: { readonly offset?: number }; readonly end: { readonly offset?: number } } }, source: string): string {
  return decodeHtmlEntities(sourceForNode(node, source));
}

function makeBlock(partial: Record<string, unknown>): NotePartialBlock {
  return {
    id: typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `markdown-${Math.random().toString(36).slice(2)}`,
    ...partial,
  } as unknown as NotePartialBlock;
}

function stylesObject(styles: InlineStyleState): Record<string, boolean> {
  const result: Record<string, boolean> = {};
  if (styles.bold) result.bold = true;
  if (styles.italic) result.italic = true;
  if (styles.strike) result.strike = true;
  if (styles.code) result.code = true;
  return result;
}

function sourceForNode(node: { readonly position?: { readonly start: { readonly offset?: number }; readonly end: { readonly offset?: number } } }, source: string): string {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (typeof start === "number" && typeof end === "number" && start >= 0 && end <= source.length) {
    return source.slice(start, end);
  }
  return "";
}

function appendText(target: NoteInlineContent[], text: string, styles: InlineStyleState): void {
  if (text.length === 0) return;
  const styleRecord = stylesObject(styles);
  const last = target[target.length - 1] as { type?: string; text?: string; styles?: Record<string, boolean> } | undefined;
  if (last?.type === "text" && last.text !== undefined && last.styles !== undefined) {
    const same = JSON.stringify(last.styles) === JSON.stringify(styleRecord);
    if (same) {
      (last as { text: string }).text += text;
      return;
    }
  }
  target.push({ type: "text", text, styles: styleRecord } as unknown as NoteInlineContent);
}

function appendHardBreak(target: NoteInlineContent[], styles: InlineStyleState): void {
  appendText(target, "\n", styles);
}

function inlineImageItem(image: { readonly url: string; readonly alt: string; readonly title: string | null }, href?: string): NoteInlineContent {
  return {
    type: "inlineImage",
    props: {
      url: normalizeUri(image.url),
      alt: image.alt,
      title: image.title ?? "",
      href: href ? normalizeUri(href) : "",
    },
    content: undefined,
  } as unknown as NoteInlineContent;
}

function convertInlineMath(node: { readonly value: string }): NoteInlineContent {
  return {
    type: "inlineMath",
    props: { formula: node.value },
    content: undefined,
  } as unknown as NoteInlineContent;
}

interface ReferenceImageResult {
  readonly image: { readonly url: string; readonly alt: string; readonly title: string | null };
}

function resolveReferenceImage(
  node: { readonly identifier?: string | null; readonly label?: string | null; readonly alt?: string | null },
  context: ConvertContext,
): ReferenceImageResult | null {
  const key = normalizeLabel(node.identifier ?? node.label ?? "");
  const definition = context.definitions.get(key);
  if (!definition) return null;
  return {
    image: {
      url: definition.url,
      alt: node.alt ?? "",
      title: definition.title ?? null,
    },
  };
}

function appendLinkedContent(
  result: NoteInlineContent[],
  children: readonly PhrasingContent[],
  href: string,
  styles: InlineStyleState,
  context: ConvertContext,
): void {
  let buffer: PhrasingContent[] = [];
  const flush = (): void => {
    if (buffer.length === 0) return;
    const content = convertInlineNodes(buffer, context, styles);
    buffer = [];
    if (content.length > 0) {
      result.push({ type: "link", href, content } as unknown as NoteInlineContent);
    }
  };

  for (const child of children) {
    if (child.type === "image") {
      flush();
      result.push(inlineImageItem({ url: child.url, alt: child.alt ?? "", title: child.title ?? null }, href));
      continue;
    }
    if (child.type === "imageReference") {
      flush();
      const resolved = resolveReferenceImage(child, context);
      if (resolved) {
        result.push(inlineImageItem(resolved.image, href));
      } else {
        const literal = sourceForNode(child, context.source);
        const linkContent = convertInlineNodes([{ type: "text", value: literal } as PhrasingContent], context, styles);
        result.push({ type: "link", href, content: linkContent } as unknown as NoteInlineContent);
      }
      continue;
    }
    buffer.push(child);
  }
  flush();
}

function convertInlineNodes(
  nodes: readonly PhrasingContent[],
  context: ConvertContext,
  styles: InlineStyleState,
): NoteInlineContent[] {
  const result: NoteInlineContent[] = [];

  for (const node of nodes) {
    switch (node.type) {
      case "text": {
        appendText(result, node.value.replace(/\r?\n/g, " "), styles);
        break;
      }
      case "emphasis": {
        result.push(...convertInlineNodes(node.children, context, { ...styles, italic: true }));
        break;
      }
      case "strong": {
        result.push(...convertInlineNodes(node.children, context, { ...styles, bold: true }));
        break;
      }
      case "delete": {
        result.push(...convertInlineNodes(node.children, context, { ...styles, strike: true }));
        break;
      }
      case "inlineCode": {
        // CommonMark normalizes line endings in code spans to spaces.
        appendText(result, node.value.replace(/\r?\n/g, " "), { ...styles, code: true });
        break;
      }
      case "break": {
        appendHardBreak(result, styles);
        break;
      }
      case "link": {
        const href = normalizeUri(node.url);
        if (!isSafeMarkdownUrl(node.url) || !isSafeMarkdownUrl(href)) {
          appendText(result, decodedSourceForNode(node, context.source), styles);
          break;
        }
        appendLinkedContent(result, node.children, href, styles, context);
        break;
      }
      case "linkReference": {
        const definition = context.definitions.get(normalizeLabel(node.identifier ?? node.label ?? ""));
        if (!definition) {
          appendText(result, sourceForNode(node, context.source), styles);
          break;
        }
        const href = normalizeUri(definition.url);
        if (!isSafeMarkdownUrl(href)) {
          appendText(result, decodedSourceForNode(node, context.source), styles);
          break;
        }
        appendLinkedContent(result, node.children, href, styles, context);
        break;
      }
      case "image": {
        if (!isSafeMarkdownUrl(node.url) || !isSafeMarkdownUrl(normalizeUri(node.url))) {
          appendText(result, decodedSourceForNode(node, context.source), styles);
          break;
        }
        result.push(inlineImageItem({ url: node.url, alt: node.alt ?? "", title: node.title ?? null }));
        break;
      }
      case "imageReference": {
        const resolved = resolveReferenceImage(node, context);
        if (resolved && isSafeMarkdownUrl(resolved.image.url) && isSafeMarkdownUrl(normalizeUri(resolved.image.url))) {
          result.push(inlineImageItem(resolved.image));
        } else {
          appendText(result, decodedSourceForNode(node, context.source), styles);
        }
        break;
      }
      case "inlineMath": {
        result.push(convertInlineMath(node));
        break;
      }
      case "html": {
        const literal = sourceForNode(node, context.source);
        appendText(result, literal, styles);
        break;
      }
      default: {
        if ("value" in node && typeof node.value === "string") {
          appendText(result, node.value, styles);
        } else if ("children" in node && Array.isArray(node.children)) {
          result.push(...convertInlineNodes(node.children as PhrasingContent[], context, styles));
        }
      }
    }
  }

  return result;
}

function inlineContentOf(children: readonly PhrasingContent[], context: ConvertContext): NoteInlineContent[] {
  return convertInlineNodes(children, context, {});
}

function mediaBlockFromImage(image: { readonly url: string; readonly alt: string }, _title: string | null): NotePartialBlock {
  return makeBlock({
    type: "image",
    props: {
      url: normalizeUri(image.url),
      name: image.alt,
    },
  });
}

function paragraphBlock(children: readonly PhrasingContent[], context: ConvertContext, sliceSource: string): NotePartialBlock[] {
  const trimmedSlice = sliceSource.trim();
  if (
    children.length === 1
    && trimmedSlice.startsWith("$$")
    && trimmedSlice.endsWith("$$")
    && trimmedSlice.length > 4
  ) {
    const only = children[0];
    if (only?.type === "inlineMath") {
      return [makeBlock({ type: "math", props: { formula: only.value } })];
    }
  }

  if (children.length === 1) {
    const only = children[0];
    if (only?.type === "image" && isSafeMarkdownUrl(only.url) && isSafeMarkdownUrl(normalizeUri(only.url))) {
      return [mediaBlockFromImage({ url: only.url, alt: only.alt ?? "" }, only.title ?? null)];
    }
    if (only?.type === "imageReference") {
      const resolved = resolveReferenceImage(only, context);
      if (
        resolved
        && isSafeMarkdownUrl(resolved.image.url)
        && isSafeMarkdownUrl(normalizeUri(resolved.image.url))
      ) {
        return [mediaBlockFromImage({ url: resolved.image.url, alt: resolved.image.alt }, resolved.image.title)];
      }
    }
  }

  return [makeBlock({
    type: "paragraph",
    content: inlineContentOf(children, context),
  })];
}

function flattenBlockToInline(node: RootContent, context: ConvertContext): NoteInlineContent[] {
  switch (node.type) {
    case "paragraph":
    case "heading":
      return inlineContentOf(node.children, context);
    case "code":
      return [{ type: "text", text: node.value, styles: { code: true } } as unknown as NoteInlineContent];
    case "math":
      return [convertInlineMath({ value: node.value })];
    case "blockquote":
      return flattenChildrenToInline(node.children, context);
    case "list": {
      const parts: NoteInlineContent[] = [];
      node.children.forEach((item, index) => {
        if (index > 0) appendHardBreak(parts, {});
        const prefix = node.ordered ? `${(typeof node.start === "number" ? node.start : 1) + index}. ` : "• ";
        appendText(parts, prefix, {});
        parts.push(...flattenChildrenToInline(item.children, context));
      });
      return parts;
    }
    case "table": {
      const parts: NoteInlineContent[] = [];
      node.children.forEach((row, rowIndex) => {
        if (rowIndex > 0) appendHardBreak(parts, {});
        row.children.forEach((cell, cellIndex) => {
          if (cellIndex > 0) appendText(parts, " | ", {});
          parts.push(...inlineContentOf(cell.children, context));
        });
      });
      return parts;
    }
    case "html":
      return [textFromSource(node, context)];
    case "thematicBreak":
      return [{ type: "text", text: "---", styles: {} } as unknown as NoteInlineContent];
    default:
      if ("children" in node && Array.isArray(node.children)) {
        return flattenChildrenToInline(node.children as RootContent[], context);
      }
      if ("value" in node && typeof node.value === "string") {
        return [{ type: "text", text: node.value, styles: {} } as unknown as NoteInlineContent];
      }
      return [];
  }
}

function textFromSource(node: RootContent, context: ConvertContext): NoteInlineContent {
  return {
    type: "text",
    text: sourceForNode(node, context.source),
    styles: {},
  } as unknown as NoteInlineContent;
}

function flattenChildrenToInline(children: readonly RootContent[], context: ConvertContext): NoteInlineContent[] {
  const result: NoteInlineContent[] = [];
  children.forEach((child, index) => {
    if (index > 0) appendHardBreak(result, {});
    result.push(...flattenBlockToInline(child, context));
  });
  return result;
}

function listItemsToBlocks(node: RootContent & { readonly type: "list" }, context: ConvertContext): NotePartialBlock[] {
  const blocks: NotePartialBlock[] = [];
  node.children.forEach((item, index) => {
    const isTask = typeof item.checked === "boolean";
    const type = isTask ? "checkListItem" : node.ordered ? "numberedListItem" : "bulletListItem";
    const contentChildren = item.children;
    let inlineContent: NoteInlineContent[] = [];
    let remaining = contentChildren;
    const first = contentChildren[0];
    if (first?.type === "paragraph") {
      inlineContent = inlineContentOf(first.children, context);
      remaining = contentChildren.slice(1);
    }
    const childBlocks = remaining.flatMap((child) => nodeToBlocks(child, context));
    const props: Record<string, unknown> = {};
    if (isTask) props.checked = item.checked === true;
    if (node.ordered && index === 0 && typeof node.start === "number" && node.start !== 1) {
      props.start = node.start;
    }
    blocks.push(makeBlock({
      type,
      props,
      content: inlineContent,
      children: childBlocks,
    }));
  });
  return blocks;
}

function tableToBlock(node: RootContent & { readonly type: "table" }, context: ConvertContext): NotePartialBlock {
  const headerRow = node.children[0];
  const columnCount = headerRow?.children.length ?? 0;
  const headerCells = headerRow?.children ?? [];
  const headerIsEmpty = headerCells.length > 0
    && headerCells.every((cell) => inlineContentOf(cell.children, context).length === 0);
  const hasBodyRows = node.children.length > 1;
  const headerRows = headerIsEmpty && hasBodyRows ? 0 : 1;
  const rowsSource = headerIsEmpty && hasBodyRows ? node.children.slice(1) : node.children;
  const rows = rowsSource.map((row) => ({
    cells: Array.from({ length: columnCount }, (_, cellIndex) => {
      const cell = row.children[cellIndex];
      const align = node.align?.[cellIndex] ?? null;
      const textAlignment = align === "center" || align === "right" ? align : "left";
      return {
        type: "tableCell" as const,
        content: cell ? inlineContentOf(cell.children, context) : [],
        props: {
          colspan: 1,
          rowspan: 1,
          backgroundColor: "default",
          textColor: "default",
          textAlignment,
        },
      };
    }),
  }));
  return makeBlock({
    type: "table",
    props: {},
    content: {
      type: "tableContent",
      columnWidths: Array.from({ length: columnCount }, () => null),
      headerRows,
      rows,
    },
  });
}

function blockquoteToBlock(node: RootContent & { readonly type: "blockquote" }, context: ConvertContext): NotePartialBlock[] {
  const first = node.children[0];
  if (node.children.length === 1 && first?.type === "paragraph") {
    return [makeBlock({
      type: "quote",
      props: {},
      content: inlineContentOf(first.children, context),
    })];
  }
  if (node.children.length === 0) {
    return [makeBlock({ type: "quote", props: {}, content: [] })];
  }
  return [makeBlock({
    type: "richQuote",
    props: {},
    children: node.children.flatMap((child) => nodeToBlocks(child, context)),
  })];
}

function nodeToBlocks(node: RootContent, context: ConvertContext): NotePartialBlock[] {
  switch (node.type) {
    case "paragraph":
      return paragraphBlock(node.children, context, sourceForNode(node, context.source));
    case "heading":
      return [makeBlock({
        type: "heading",
        props: { level: node.depth },
        content: inlineContentOf(node.children, context),
      })];
    case "thematicBreak":
      return [makeBlock({ type: "divider", props: {} })];
    case "code": {
      // mdast already decodes entities / backslash escapes in the info string.
      const language = (node.lang ?? "").trim().split(/\s+/)[0] ?? "";
      return [makeBlock({
        type: "codeBlock",
        props: { language },
        content: [{ type: "text", text: node.value, styles: {} }],
      })];
    }
    case "blockquote":
      return blockquoteToBlock(node, context);
    case "list":
      return listItemsToBlocks(node, context);
    case "table":
      return [tableToBlock(node, context)];
    case "math":
      return [makeBlock({ type: "math", props: { formula: node.value } })];
    case "definition": {
      if (isSafeMarkdownUrl(node.url) && isSafeMarkdownUrl(normalizeUri(node.url))) return [];
      const literal = decodedSourceForNode(node, context.source);
      return [makeBlock({
        type: "paragraph",
        content: [{ type: "text", text: literal, styles: {} }],
      })];
    }
    case "html":
      return [];
    default:
      if ("children" in node && Array.isArray(node.children)) {
        return (node.children as RootContent[]).flatMap((child) => nodeToBlocks(child, context));
      }
      return [];
  }
}

function collectDefinitions(root: Root): Map<string, Definition> {
  const definitions = new Map<string, Definition>();
  const visit = (node: RootContent): void => {
    if (node.type === "definition") {
      // Reject unsafe destinations like markdown-it's validateLink does.
      if (!isSafeMarkdownUrl(node.url) || !isSafeMarkdownUrl(normalizeUri(node.url))) return;
      const key = normalizeLabel(node.identifier || node.label || "");
      // CommonMark: the first definition for a label wins.
      if (!definitions.has(key)) definitions.set(key, node);
    }
    if ("children" in node && Array.isArray(node.children)) {
      for (const child of node.children) visit(child as RootContent);
    }
  };
  for (const child of root.children) visit(child);
  return definitions;
}

/**
 * Converts a full Markdown document into BlockNote blocks grouped per
 * top-level mdast node. The array index matches `parseMarkdownSource(source).slices`
 * index, because both iterate the same mdast root children. Parsing the whole
 * document at once is required: reference-style links only become
 * `linkReference` nodes when their definition is visible to the parser.
 */
export function convertMarkdownDocumentToBlocks(markdown: string): readonly (readonly NotePartialBlock[])[] {
  const root = markdownParser.parse(markdown) as Root;
  const definitions = collectDefinitions(root);
  const context: ConvertContext = { source: markdown, definitions };
  return root.children.map((child) => nodeToBlocks(child, context));
}
