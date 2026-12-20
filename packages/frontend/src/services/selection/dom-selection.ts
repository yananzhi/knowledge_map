import { SELECTION_TEXT_MAX_CHARS } from "@knowledge-world/shared";

export interface SelectionRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface ExtractedDomSelection {
  text: string;
  truncated: boolean;
  headingPath: string[];
  blockTag?: string;
  blockIndex?: number;
  startOffset?: number;
  endOffset?: number;
  prefix?: string;
  suffix?: string;
  rect?: SelectionRect;
}

const HEADING_SELECTOR = "h1,h2,h3,h4,h5,h6";
const BLOCK_SELECTOR = "p,li,td,th,blockquote,pre,h1,h2,h3,h4,h5,h6,figcaption";
const CONTEXT_CHARS = 40;

export function truncateSelectionText(raw: string): { text: string; truncated: boolean } {
  const trimmed = raw.trim();
  if (trimmed.length <= SELECTION_TEXT_MAX_CHARS) return { text: trimmed, truncated: false };
  return { text: trimmed.slice(0, SELECTION_TEXT_MAX_CHARS), truncated: true };
}

function headingLevel(el: Element): number {
  return Number(el.tagName.slice(1)) || 1;
}

function elementOf(node: Node): Element | null {
  return node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
}

function collectHeadingPath(root: HTMLElement, range: Range): string[] {
  const headings = Array.from(root.querySelectorAll(HEADING_SELECTOR));
  const stack: Array<{ level: number; text: string }> = [];
  const startContainer = range.startContainer;
  for (const heading of headings) {
    const text = (heading.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
    const level = headingLevel(heading);
    const containsStart = heading.contains(startContainer);
    if (!containsStart) {
      const pos = heading.compareDocumentPosition(startContainer);
      const follows = (pos & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
      const disconnected = (pos & Node.DOCUMENT_POSITION_DISCONNECTED) !== 0;
      if (disconnected || !follows) break;
    }
    if (text) {
      while (stack.length > 0 && stack[stack.length - 1]!.level >= level) stack.pop();
      stack.push({ level, text });
    }
    if (containsStart) break;
  }
  return stack.map((item) => item.text);
}

function textLengthBefore(root: Node, container: Node, offset: number): number {
  const pre = document.createRange();
  pre.selectNodeContents(root);
  try {
    pre.setEnd(container, offset);
  } catch {
    return 0;
  }
  return pre.toString().length;
}

function blockIndexOf(block: Element): number | undefined {
  const parent = block.parentElement;
  if (!parent) return undefined;
  const sameTag = Array.from(parent.children).filter((child) => child.tagName === block.tagName);
  const index = sameTag.indexOf(block);
  return index >= 0 ? index : undefined;
}

/**
 * Extract selection text + coarse location info from a DOM container.
 * Returns null when there is no non-empty selection inside `root`.
 */
export function extractDomSelection(
  root: HTMLElement,
  selection: Selection | null = typeof window !== "undefined" ? window.getSelection() : null,
): ExtractedDomSelection | null {
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer) && range.commonAncestorContainer !== root) {
    return null;
  }
  const raw = selection.toString();
  if (!raw.trim()) return null;
  const { text, truncated } = truncateSelectionText(raw);
  if (!text) return null;

  const headingPath = collectHeadingPath(root, range);

  const startEl = elementOf(range.startContainer);
  const closestBlock = startEl ? startEl.closest(BLOCK_SELECTOR) : null;
  const block = closestBlock && root.contains(closestBlock) ? closestBlock : null;

  const startOffset = textLengthBefore(root, range.startContainer, range.startOffset);
  const endOffset = textLengthBefore(root, range.endContainer, range.endOffset);

  let prefix: string | undefined;
  let suffix: string | undefined;
  if (block) {
    const blockText = (block.textContent ?? "").replace(/\s+/g, " ");
    const blockStart = textLengthBefore(block, range.startContainer, range.startOffset);
    const blockEnd = textLengthBefore(block, range.endContainer, range.endOffset);
    const before = blockText.slice(Math.max(0, blockStart - CONTEXT_CHARS), blockStart).trim();
    const after = blockText.slice(blockEnd, blockEnd + CONTEXT_CHARS).trim();
    if (before) prefix = before.slice(0, 80);
    if (after) suffix = after.slice(0, 80);
  }

  const domRect = typeof range.getBoundingClientRect === "function"
    ? range.getBoundingClientRect()
    : { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  const rect: SelectionRect = {
    left: domRect.left,
    top: domRect.top,
    right: domRect.right,
    bottom: domRect.bottom,
    width: domRect.width,
    height: domRect.height,
  };

  return {
    text,
    truncated,
    headingPath,
    ...(block ? { blockTag: block.tagName.toLowerCase() } : {}),
    ...(block ? (() => {
      const index = blockIndexOf(block);
      return index !== undefined ? { blockIndex: index } : {};
    })() : {}),
    startOffset,
    endOffset,
    ...(prefix ? { prefix } : {}),
    ...(suffix ? { suffix } : {}),
    rect,
  };
}
