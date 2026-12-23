import {
  normalizeInlineTokens,
  textToken,
  type CanonicalBlock,
  type CanonicalInlineToken,
  type CanonicalListItem,
  type CanonicalTableCell,
  type CanonicalTableRow,
} from "./canonical-types.js";

interface BlockLike {
  readonly type?: unknown;
  readonly props?: unknown;
  readonly content?: unknown;
  readonly children?: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function stylesFrom(value: unknown): string[] {
  const record = asRecord(value);
  if (!record) return [];
  const styles: string[] = [];
  for (const key of ["bold", "italic", "underline", "strike", "code"] as const) {
    if (record[key] === true) styles.push(key);
  }
  return styles;
}

function canonicalizeInline(
  content: unknown,
  href?: string,
  title?: string,
): CanonicalInlineToken[] {
  if (!Array.isArray(content)) return [];
  const tokens: CanonicalInlineToken[] = [];

  for (const rawItem of content) {
    const item = asRecord(rawItem);
    if (!item) continue;
    const type = item.type;
    if (type === "text") {
      const styles = stylesFrom(item.styles);
      const text = asString(item.text);
      const segments = text.split("\n");
      segments.forEach((segment, index) => {
        if (index > 0) tokens.push({ kind: "break" });
        if (segment.length > 0) tokens.push(textToken(segment, styles, href, title));
      });
      continue;
    }
    if (type === "link") {
      const linkHref = asString(item.href);
      tokens.push(...canonicalizeInline(item.content, linkHref, title));
      continue;
    }
    if (type === "inlineMath") {
      const props = asRecord(item.props);
      tokens.push({ kind: "inlineMath", formula: asString(props?.formula) });
      continue;
    }
    if (type === "inlineImage") {
      const props = asRecord(item.props);
      const href = asString(props?.href);
      tokens.push({
        kind: "image",
        src: asString(props?.url),
        alt: asString(props?.alt),
        ...(href ? { href } : {}),
      });
      continue;
    }
    if (Array.isArray(item.content)) {
      tokens.push(...canonicalizeInline(item.content, href, title));
    }
  }

  return normalizeInlineTokens(tokens);
}

function plainTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const rawItem of content) {
    const item = asRecord(rawItem);
    if (!item) continue;
    if (typeof item.text === "string") text += item.text;
    else if (Array.isArray(item.content)) text += plainTextFromContent(item.content);
  }
  return text;
}

function isListType(type: unknown): "ordered" | "unordered" | null {
  if (type === "numberedListItem") return "ordered";
  if (type === "bulletListItem" || type === "checkListItem") return "unordered";
  return null;
}

function cellInline(cell: unknown): CanonicalInlineToken[] {
  if (Array.isArray(cell)) return canonicalizeInline(cell);
  const record = asRecord(cell);
  if (!record) return [];
  if (Array.isArray(record.content)) return canonicalizeInline(record.content);
  return [];
}

function canonicalizeTable(content: unknown): CanonicalBlock {
  const tableContent = asRecord(content);
  const rowsValue = tableContent?.rows;
  const headerRows = typeof tableContent?.headerRows === "number" ? tableContent.headerRows : 1;
  const rows: CanonicalTableRow[] = [];
  if (Array.isArray(rowsValue)) {
    rowsValue.forEach((rawRow, rowIndex) => {
      const row = asRecord(rawRow);
      const rawCells = Array.isArray(row?.cells) ? row.cells : [];
      const cells: CanonicalTableCell[] = rawCells.map((rawCell) => {
        const cellRecord = asRecord(rawCell);
        const props = asRecord(cellRecord?.props);
        const alignment = asString(props?.textAlignment, "left");
        return {
          header: rowIndex < headerRows,
          ...(alignment === "center" || alignment === "right" ? { align: alignment } : {}),
          inline: cellInline(rawCell),
        };
      });
      rows.push({ cells });
    });
  }
  return { kind: "table", rows };
}

function canonicalizeSingleBlock(block: BlockLike): CanonicalBlock[] {
  const type = asString(block.type);
  const props = asRecord(block.props) ?? {};

  if (type === "paragraph") {
    const inline = canonicalizeInline(block.content);
    return inline.length > 0 ? [{ kind: "paragraph", inline }] : [];
  }
  if (type === "heading") {
    const level = typeof props.level === "number" ? props.level : 1;
    return [{ kind: "heading", level, inline: canonicalizeInline(block.content) }];
  }
  if (type === "quote") {
    const inline = canonicalizeInline(block.content);
    return [{
      kind: "blockquote",
      children: inline.length > 0 ? [{ kind: "paragraph", inline }] : [],
    }];
  }
  if (type === "richQuote") {
    return [{
      kind: "blockquote",
      children: canonicalizeBlocks(Array.isArray(block.children) ? block.children : []),
    }];
  }
  if (type === "codeBlock") {
    const rawLanguage = asString(props.language);
    const language = rawLanguage === "" || rawLanguage === "text" ? undefined : rawLanguage;
    const text = plainTextFromContent(block.content).replace(/\r\n?/g, "\n");
    return [{
      kind: "code",
      ...(language ? { language } : {}),
      text,
    }];
  }
  if (type === "divider") {
    return [{ kind: "hr" }];
  }
  if (type === "table") {
    return [canonicalizeTable(block.content)];
  }
  if (type === "image") {
    return [{
      kind: "image",
      src: asString(props.url),
      alt: asString(props.name),
    }];
  }
  if (type === "math") {
    return [{ kind: "math", formula: asString(props.formula) }];
  }
  if (type === "protectedMarkdown") {
    return [{
      kind: "protectedMarkdown",
      reason: asString(props.reason),
      markdown: asString(props.markdown),
    }];
  }
  return [{ kind: "unknown", blockType: type }];
}

export function canonicalizeBlocks(blocks: readonly unknown[]): CanonicalBlock[] {
  const result: CanonicalBlock[] = [];
  let index = 0;

  while (index < blocks.length) {
    const block = asRecord(blocks[index]) as BlockLike | undefined;
    if (!block) {
      index += 1;
      continue;
    }
    const kind = isListType(block.type);
    if (kind) {
      const items: CanonicalListItem[] = [];
      let firstStart: number | undefined;
      while (index < blocks.length) {
        const candidate = asRecord(blocks[index]) as BlockLike | undefined;
        if (!candidate || isListType(candidate.type) !== kind) break;
        const props = asRecord(candidate.props) ?? {};
        if (items.length === 0 && kind === "ordered" && typeof props.start === "number") {
          firstStart = props.start;
        }
        const inline = canonicalizeInline(candidate.content);
        const children = canonicalizeBlocks(Array.isArray(candidate.children) ? candidate.children : []);
        const itemChildren: CanonicalBlock[] = inline.length > 0
          ? [{ kind: "paragraph", inline }, ...children]
          : children;
        items.push({
          ...(candidate.type === "checkListItem" ? { checked: props.checked === true } : {}),
          children: itemChildren,
        });
        index += 1;
      }
      result.push({
        kind: "list",
        ordered: kind === "ordered",
        ...(firstStart !== undefined && firstStart !== 1 ? { start: firstStart } : {}),
        items,
      });
      continue;
    }

    result.push(...canonicalizeSingleBlock(block));
    if (block.type !== "richQuote" && Array.isArray(block.children) && block.children.length > 0) {
      result.push(...canonicalizeBlocks(block.children));
    }
    index += 1;
  }

  return result;
}
