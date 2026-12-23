import {
  normalizeCodeText,
  normalizeInlineTokens,
  textToken,
  type CanonicalBlock,
  type CanonicalInlineToken,
  type CanonicalInlineImageToken,
  type CanonicalTableCell,
  type CanonicalTableRow,
  type CanonicalListItem,
} from "./canonical-types.js";

const BLOCK_TAGS = new Set([
  "address", "article", "aside", "blockquote", "details", "dialog", "dd", "div", "dl", "dt",
  "fieldset", "figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6",
  "header", "hgroup", "hr", "li", "main", "nav", "ol", "p", "pre", "section", "summary",
  "table", "ul",
]);

const STYLE_TAG_BY_ELEMENT: Readonly<Record<string, string>> = {
  b: "bold",
  strong: "bold",
  i: "italic",
  em: "italic",
  s: "strike",
  strike: "strike",
  del: "strike",
  code: "code",
};

interface InlineContext {
  readonly styles: readonly string[];
  readonly href?: string;
}

function textContentOf(element: Element): string {
  return element.textContent ?? "";
}

function elementChildren(node: Node): Element[] {
  return [...node.childNodes].filter((child): child is Element => child.nodeType === Node.ELEMENT_NODE);
}

function parseAlign(element: Element): "center" | "right" | undefined {
  const align = (element.getAttribute("align") ?? "").trim().toLowerCase();
  if (align === "center" || align === "right") return align;
  if (align === "left" || align === "justify") return undefined;
  const style = element.getAttribute("style") ?? "";
  const match = /text-align\s*:\s*(left|center|right|justify)/i.exec(style);
  if (!match) return undefined;
  const value = match[1]!.toLowerCase();
  return value === "center" || value === "right" ? value : undefined;
}

function parseInlineNodes(nodes: readonly Node[], context: InlineContext): CanonicalInlineToken[] {
  const tokens: CanonicalInlineToken[] = [];

  for (const node of nodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.nodeValue ?? "";
      tokens.push(textToken(text, context.styles, context.href));
      continue;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) continue;
    const element = node as Element;
    const tag = element.tagName.toLowerCase();

    if (tag === "br") {
      tokens.push({ kind: "break" });
      continue;
    }
    if (tag === "img") {
      const image: CanonicalInlineImageToken = {
        kind: "image",
        src: element.getAttribute("src") ?? "",
        alt: element.getAttribute("alt") ?? "",
        ...(context.href !== undefined ? { href: context.href } : {}),
      };
      tokens.push(image);
      continue;
    }
    if (tag === "input") {
      continue;
    }

    const style = STYLE_TAG_BY_ELEMENT[tag];
    if (tag === "a") {
      const href = element.getAttribute("href") ?? "";
      tokens.push(...parseInlineNodes([...element.childNodes], {
        styles: style ? [...context.styles, style] : context.styles,
        href,
      }));
      continue;
    }
    if (style) {
      tokens.push(...parseInlineNodes([...element.childNodes], {
        ...context,
        styles: [...context.styles, style],
      }));
      continue;
    }
    // Unknown inline wrappers (raw HTML / custom elements) keep their text content.
    tokens.push(...parseInlineNodes([...element.childNodes], context));
  }

  return normalizeInlineTokens(tokens);
}

function hasOnlyImageContent(element: Element): boolean {
  const children = elementChildren(element);
  if (children.length !== 1) return false;
  if (children[0]!.tagName.toLowerCase() !== "img") return false;
  const text = [...element.childNodes]
    .filter((child) => child.nodeType === Node.TEXT_NODE)
    .map((child) => child.nodeValue ?? "")
    .join("");
  return text.trim() === "";
}

function parseCodeBlock(pre: Element): CanonicalBlock {
  const codeElement = elementChildren(pre).find((child) => child.tagName.toLowerCase() === "code");
  const codeText = textContentOf(codeElement ?? pre);
  const className = (codeElement?.getAttribute("class") ?? pre.getAttribute("class") ?? "").trim();
  const languageMatch = /\blanguage-([^\s]+)/.exec(className);
  // markdown-it fixtures emit the info string directly as class for unusual
  // info strings (without a `language-` prefix).
  const rawClassLanguage = !languageMatch && className.length > 0 ? className.split(/\s+/)[0] : undefined;
  const text = normalizeCodeText(codeText.replace(/\r\n?/g, "\n"));
  const parsedLanguage = languageMatch?.[1] ?? rawClassLanguage;
  const language = parsedLanguage === "text" ? undefined : parsedLanguage;
  return {
    kind: "code",
    ...(language ? { language } : {}),
    text,
  };
}

function parseListItems(list: Element): CanonicalListItem[] {
  const items: CanonicalListItem[] = [];
  for (const child of elementChildren(list)) {
    if (child.tagName.toLowerCase() !== "li") continue;
    const checkbox = elementChildren(child).find((candidate) => {
      if (candidate.tagName.toLowerCase() !== "input") return false;
      return (candidate.getAttribute("type") ?? "").toLowerCase() === "checkbox";
    });
    const contentNodes: Node[] = [...child.childNodes].filter((node) => node !== checkbox);
    // Remove whitespace-only text nodes directly in <li> so they do not become paragraphs.
    const meaningfulNodes = contentNodes.filter((node) => {
      if (node.nodeType === Node.TEXT_NODE) return (node.nodeValue ?? "").trim().length > 0;
      return true;
    });
    const children = blockifyNodes(meaningfulNodes);
    items.push({
      ...(checkbox ? { checked: checkbox.hasAttribute("checked") } : {}),
      children,
    });
  }
  return items;
}

function parseTable(table: Element): CanonicalBlock {
  const rows: CanonicalTableRow[] = [];
  const collectRows = (container: Element): void => {
    for (const child of elementChildren(container)) {
      const tag = child.tagName.toLowerCase();
      if (tag === "tr") {
        const cells: CanonicalTableCell[] = [];
        for (const cell of elementChildren(child)) {
          const cellTag = cell.tagName.toLowerCase();
          if (cellTag !== "th" && cellTag !== "td") continue;
          const align = parseAlign(cell);
          cells.push({
            header: cellTag === "th",
            ...(align ? { align } : {}),
            inline: parseInlineNodes([...cell.childNodes], { styles: [] }),
          });
        }
        rows.push({ cells });
      } else if (tag === "thead" || tag === "tbody" || tag === "tfoot") {
        collectRows(child);
      }
    }
  };
  collectRows(table);
  return { kind: "table", rows };
}

function flushInline(nodes: readonly Node[], blocks: CanonicalBlock[]): void {
  if (nodes.length === 0) return;
  const inline = parseInlineNodes(nodes, { styles: [] });
  if (inline.length === 0) return;
  if (inline.length === 1 && inline[0]?.kind === "image") {
      blocks.push({
        kind: "image",
        src: inline[0].src,
        alt: inline[0].alt,
      });
    return;
  }
  blocks.push({ kind: "paragraph", inline });
}

function mergeAdjacentLists(blocks: readonly CanonicalBlock[]): CanonicalBlock[] {
  const merged: CanonicalBlock[] = [];
  for (const block of blocks) {
    const previous = merged[merged.length - 1];
    if (previous?.kind === "list" && block.kind === "list" && previous.ordered === block.ordered) {
      const compatible = block.ordered
        ? block.start === undefined
          ? (previous.start ?? 1) === 1
          : block.start === (previous.start ?? 1) + previous.items.length
        : true;
      if (compatible) {
        merged[merged.length - 1] = {
          kind: "list",
          ordered: previous.ordered,
          ...(previous.start !== undefined ? { start: previous.start } : {}),
          items: [...previous.items, ...block.items],
        };
        continue;
      }
    }
    merged.push(block);
  }
  return merged;
}

function blockifyNodes(nodes: readonly Node[]): CanonicalBlock[] {
  const blocks: CanonicalBlock[] = [];
  let pendingInline: Node[] = [];

  const flush = (): void => {
    flushInline(pendingInline, blocks);
    pendingInline = [];
  };

  for (const node of nodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      const value = node.nodeValue ?? "";
      if (value.trim().length > 0) pendingInline.push(node);
      continue;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) continue;
    const element = node as Element;
    const tag = element.tagName.toLowerCase();

    if (!BLOCK_TAGS.has(tag)) {
      pendingInline.push(node);
      continue;
    }

    flush();

    if (tag === "p") {
      if (hasOnlyImageContent(element)) {
        blocks.push(...parseInlineNodes([...element.childNodes], { styles: [] })
          .filter((token): token is CanonicalInlineImageToken => token.kind === "image")
          .map((token): CanonicalBlock => ({
            kind: "image",
            src: token.src,
            alt: token.alt,
          })));
      } else {
        const inline = parseInlineNodes([...element.childNodes], { styles: [] });
        if (inline.length > 0) blocks.push({ kind: "paragraph", inline });
      }
      continue;
    }

    if (tag === "h1" || tag === "h2" || tag === "h3" || tag === "h4" || tag === "h5" || tag === "h6") {
      blocks.push({
        kind: "heading",
        level: Number(tag.slice(1)),
        inline: parseInlineNodes([...element.childNodes], { styles: [] }),
      });
      continue;
    }

    if (tag === "pre") {
      blocks.push(parseCodeBlock(element));
      continue;
    }

    if (tag === "blockquote") {
      blocks.push({ kind: "blockquote", children: blockifyNodes([...element.childNodes]) });
      continue;
    }

    if (tag === "ul" || tag === "ol") {
      const startAttr = tag === "ol" ? element.getAttribute("start") : null;
      const start = startAttr !== null && /^-?\d+$/.test(startAttr.trim()) ? Number(startAttr) : undefined;
      blocks.push({
        kind: "list",
        ordered: tag === "ol",
        ...(start !== undefined && start !== 1 ? { start } : {}),
        items: parseListItems(element),
      });
      continue;
    }

    if (tag === "table") {
      blocks.push(parseTable(element));
      continue;
    }

    if (tag === "hr") {
      blocks.push({ kind: "hr" });
      continue;
    }

    // Generic containers in raw HTML blocks: recurse so the comparison still sees text.
    blocks.push(...blockifyNodes([...element.childNodes]));
  }

  flush();
  return mergeAdjacentLists(blocks);
}

export function canonicalizeExpectedHtml(html: string): CanonicalBlock[] {
  const container = document.createElement("div");
  container.innerHTML = html;
  return blockifyNodes([...container.childNodes]);
}

export { blockifyNodes };
