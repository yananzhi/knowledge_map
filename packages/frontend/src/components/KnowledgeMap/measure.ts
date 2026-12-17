import type { TreeNode } from "./tree-utils.js";

export const LINE_HEIGHT = 18;
const CHAR_WIDTH = 8;
const PAD_X = 18;
export const PAD_Y = 12;
const MIN_WIDTH = 60;
const MAX_WIDTH = 160;
const MAX_CHARS_PER_LINE = 10;
export const RECT_RY = 10;
export const BTN_OFFSET = 10;
export const BTN_RADIUS_DESKTOP = 8;
export const BTN_RADIUS_MOBILE = 12;

export function measureNode(label: string): { width: number; height: number; lines: string[] } {
  const lines: string[] = [];
  let remaining = label;
  while (remaining.length > MAX_CHARS_PER_LINE) {
    lines.push(remaining.slice(0, MAX_CHARS_PER_LINE));
    remaining = remaining.slice(MAX_CHARS_PER_LINE);
  }
  if (remaining) lines.push(remaining);

  const maxLineLen = Math.max(...lines.map((l) => l.length));
  const textWidth = maxLineLen * CHAR_WIDTH;
  const w = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, textWidth + PAD_X * 2));
  const h = lines.length * LINE_HEIGHT + PAD_Y * 2;
  return { width: w, height: h, lines };
}

export function computeNodeSize(nodes: TreeNode[]): [number, number] {
  let maxHalfW = 0;
  let maxHalfH = 0;
  function walk(n: TreeNode) {
    const { width, height } = measureNode(n.label);
    maxHalfW = Math.max(maxHalfW, width / 2);
    maxHalfH = Math.max(maxHalfH, height / 2);
    if (n.children) for (const c of n.children) walk(c);
    if (n._children) for (const c of n._children) walk(c);
  }
  walk(nodes[0]);
  const vertGap = Math.ceil(maxHalfH * 2) + 8;
  const horizGap = Math.ceil(maxHalfW * 2) + 40 + 2 * (BTN_OFFSET + BTN_RADIUS_MOBILE);
  return [vertGap, horizGap];
}
