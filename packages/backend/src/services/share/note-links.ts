/**
 * Markdown note internal-link scanning and rewriting.
 *
 * Only real Markdown link destinations are considered: inline links, autolinks
 * and reference definitions. Code spans/fences, images, anchors and ordinary
 * external URLs are intentionally skipped. Node IDs are confirmed against the
 * caller's known ID set (or the rewrite map).
 */

import { unified } from "unified";
import remarkParse from "remark-parse";
import type { NotePackage } from "../notes/note-package.js";
import { sha256Hex } from "../notes/note-assets.js";

const NODE_ID_SOURCE = "[a-z][a-z0-9]*(?:-[a-z][a-z0-9]*)*";
const LEGACY_PAGE_RE = new RegExp(
  `^(?:https?:\\/\\/[^/?#\\s]+)?\\/api\\/pages\\/([^/\\s"']+)\\/(${NODE_ID_SOURCE})(?=[/?#]|$)`,
);
const EXPLICIT_PAGE_RE = new RegExp(
  `^(?:https?:\\/\\/[^/?#\\s]+)?\\/api\\/users\\/([^/\\s"']+)\\/maps\\/([^/\\s"']+)\\/pages\\/(${NODE_ID_SOURCE})(?=[/?#]|$)`,
);
const RELATIVE_NODE_RE = new RegExp(
  `^((?:\\.{1,2}\\/)*\\/?)?(${NODE_ID_SOURCE})(\\/.*)?$`,
);

export interface MarkdownNodeLinkScan {
  readonly targetIds: readonly string[];
}

export interface MarkdownNodeLinkRewriteOptions {
  /** Host-specific URL rewrite (map-scoped transfers, user re-keying). */
  readonly rewriteUrl?: (url: string) => string;
}

export interface MarkdownNodeLinkRewriteResult {
  readonly markdown: string;
  readonly changed: boolean;
  readonly unresolved: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function pageLinkTargetId(url: string): string | null {
  const explicit = EXPLICIT_PAGE_RE.exec(url);
  if (explicit) return explicit[3] ?? null;
  const legacy = LEGACY_PAGE_RE.exec(url);
  if (legacy) return legacy[2] ?? null;
  return null;
}

function relativeLinkTargetId(url: string): { nodeId: string; prefix: string; rest: string; suffix: string } | null {
  if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith("//") || url.startsWith("#")) return null;
  const suffixIndex = url.search(/[?#]/);
  const pathPart = suffixIndex >= 0 ? url.slice(0, suffixIndex) : url;
  const suffix = suffixIndex >= 0 ? url.slice(suffixIndex) : "";
  const match = RELATIVE_NODE_RE.exec(pathPart);
  if (!match) return null;
  return {
    prefix: match[1] ?? "",
    nodeId: match[2]!,
    rest: match[3] ?? "",
    suffix,
  };
}

/** Return node IDs referenced by real Markdown links in a note body. */
export function scanMarkdownNodeLinks(
  markdown: string,
  knownNodeIds?: ReadonlySet<string>,
): MarkdownNodeLinkScan {
  const tree: unknown = unified().use(remarkParse).parse(markdown);
  const targetIds: string[] = [];
  const seen = new Set<string>();
  const add = (targetId: string | null): void => {
    if (targetId === null || seen.has(targetId)) return;
    seen.add(targetId);
    targetIds.push(targetId);
  };
  const inspect = (url: string): void => {
    const pageTarget = pageLinkTargetId(url);
    if (pageTarget !== null) {
      add(pageTarget);
      return;
    }
    const relative = relativeLinkTargetId(url);
    if (relative && knownNodeIds?.has(relative.nodeId)) add(relative.nodeId);
  };
  const definitions = new Map<string, string>();
  const collectDefinitions = (node: unknown): void => {
    if (!isRecord(node)) return;
    if (node.type === "definition" && typeof node.identifier === "string" && typeof node.url === "string") {
      const identifier = node.identifier.trim().replace(/\s+/g, " ").toLowerCase();
      if (!definitions.has(identifier)) definitions.set(identifier, node.url);
      return;
    }
    if (Array.isArray(node.children)) for (const child of node.children) collectDefinitions(child);
  };
  collectDefinitions(tree);

  const visit = (node: unknown): void => {
    if (!isRecord(node)) return;
    if (node.type === "image" || node.type === "imageReference" || node.type === "code" || node.type === "inlineCode") {
      return;
    }
    if (node.type === "link" && typeof node.url === "string") {
      inspect(node.url);
    } else if (node.type === "linkReference" && typeof node.identifier === "string") {
      const identifier = node.identifier.trim().replace(/\s+/g, " ").toLowerCase();
      const url = definitions.get(identifier);
      if (url !== undefined) inspect(url);
    }
    if (Array.isArray(node.children)) for (const child of node.children) visit(child);
  };
  visit(tree);
  return { targetIds };
}

/** Rewrite explicit page URLs while keeping user/map segments intact. */
export function remapExplicitPageNodeId(
  url: string,
  idMap: ReadonlyMap<string, string>,
): string {
  const match = EXPLICIT_PAGE_RE.exec(url);
  if (!match) return url;
  const [head, , , nodeId] = match;
  if (nodeId === undefined) return url;
  const mapped = idMap.get(nodeId);
  if (mapped === undefined) return url;
  const matchedNode = match[0];
  const replacedNode = matchedNode.slice(0, matchedNode.length - nodeId.length) + mapped;
  return replacedNode + url.slice(head.length);
}

function defaultRewriteUrl(url: string, idMap: ReadonlyMap<string, string>): string {
  const explicit = remapExplicitPageNodeId(url, idMap);
  if (explicit !== url) return explicit;
  return rewriteLegacyNodeId(url, idMap);
}

function rewriteLegacyNodeId(url: string, idMap: ReadonlyMap<string, string>): string {
  const match = LEGACY_PAGE_RE.exec(url);
  if (!match) return url;
  const scope = match[1];
  const nodeId = match[2];
  if (scope === undefined || nodeId === undefined) return url;
  const mapped = idMap.get(nodeId);
  if (mapped === undefined) return url;
  const base = `/api/pages/${scope}/${nodeId}`;
  const matched = match[0];
  const prefixWithHostLength = matched.lastIndexOf(base);
  const beforeBase = prefixWithHostLength >= 0 ? matched.slice(0, prefixWithHostLength) : "";
  return `${beforeBase}${base.slice(0, base.length - nodeId.length)}${mapped}${url.slice(matched.length)}`;
}

function rewriteDirectRelative(
  url: string,
  idMap: ReadonlyMap<string, string>,
): string {
  const relative = relativeLinkTargetId(url);
  if (!relative) return url;
  const mapped = idMap.get(relative.nodeId);
  if (mapped === undefined) return url;
  return `${relative.prefix}${mapped}${relative.rest}${relative.suffix}`;
}

function findMarkdownUrlSpan(
  markdown: string,
  node: Record<string, unknown>,
): { start: number; end: number } | null {
  const position = node.position;
  if (!isRecord(position)) return null;
  const start = isRecord(position.start) && typeof position.start.offset === "number" ? position.start.offset : null;
  const end = isRecord(position.end) && typeof position.end.offset === "number" ? position.end.offset : null;
  if (start === null || end === null || start < 0 || end > markdown.length) return null;
  const raw = markdown.slice(start, end);
  if (node.type === "definition") {
    const close = raw.indexOf("]:");
    if (close < 0) return null;
    let p = start + close + 2;
    while (p < end && /\s/.test(markdown[p]!)) p++;
    if (markdown[p] === "<") {
      const closeAngle = markdown.indexOf(">", p + 1);
      if (closeAngle < 0 || closeAngle > end) return null;
      return { start: p + 1, end: closeAngle };
    }
    const urlStart = p;
    let q = p;
    while (q < end) {
      const ch = markdown[q]!;
      if (ch === "\\") {
        q += 2;
        continue;
      }
      if (/\s/.test(ch)) break;
      q++;
    }
    return { start: urlStart, end: q };
  }
  if (raw.startsWith("<") && raw.endsWith(">")) {
    return { start: start + 1, end: end - 1 };
  }
  // Inline link: start from the last label child's end to skip nested brackets.
  let labelEnd = start + 1;
  if (Array.isArray(node.children) && node.children.length > 0) {
    const lastChild = node.children[node.children.length - 1];
    if (isRecord(lastChild) && isRecord(lastChild.position) && isRecord(lastChild.position.end)
      && typeof lastChild.position.end.offset === "number") {
      labelEnd = lastChild.position.end.offset;
    }
  }
  const closeBracket = markdown.indexOf("]", Math.max(start + 1, labelEnd));
  if (closeBracket < 0 || closeBracket >= end) return null;
  let p = closeBracket + 1;
  while (p < end && /\s/.test(markdown[p]!)) p++;
  if (markdown[p] !== "(") return null;
  p++;
  while (p < end && /\s/.test(markdown[p]!)) p++;
  if (markdown[p] === "<") {
    const closeAngle = markdown.indexOf(">", p + 1);
    if (closeAngle < 0 || closeAngle > end) return null;
    return { start: p + 1, end: closeAngle };
  }
  const urlStart = p;
  let q = p;
  let depth = 0;
  while (q < end) {
    const ch = markdown[q]!;
    if (ch === "\\") {
      q += 2;
      continue;
    }
    if (/\s/.test(ch) && depth === 0) break;
    if (ch === "(") depth++;
    else if (ch === ")") {
      if (depth === 0) break;
      depth--;
    }
    q++;
  }
  return { start: urlStart, end: q };
}

/** Rewrite Markdown link destinations that point at nodes in `idMap`. */
export function rewriteMarkdownNodeLinks(
  markdown: string,
  idMap: ReadonlyMap<string, string>,
  options: MarkdownNodeLinkRewriteOptions = {},
): MarkdownNodeLinkRewriteResult {
  if (idMap.size === 0) return { markdown, changed: false, unresolved: [] };
  const tree: unknown = unified().use(remarkParse).parse(markdown);
  const replacements: Array<{ start: number; end: number; text: string }> = [];
  const unresolved = new Set<string>();

  const rewriteUrl = (url: string): string => {
    let next = options.rewriteUrl ? options.rewriteUrl(url) : defaultRewriteUrl(url, idMap);
    if (next === url) next = rewriteDirectRelative(url, idMap);
    const pageTarget = pageLinkTargetId(url);
    if (pageTarget !== null && !idMap.has(pageTarget)) unresolved.add(pageTarget);
    return next;
  };

  const visit = (node: unknown): void => {
    if (!isRecord(node)) return;
    if (node.type === "image" || node.type === "imageReference" || node.type === "code" || node.type === "inlineCode") {
      return;
    }
    if ((node.type === "link" || node.type === "definition") && typeof node.url === "string") {
      const nextUrl = rewriteUrl(node.url);
      if (nextUrl !== node.url) {
        const span = findMarkdownUrlSpan(markdown, node);
        if (span && span.end >= span.start) replacements.push({ ...span, text: nextUrl });
      }
    }
    if (Array.isArray(node.children)) for (const child of node.children) visit(child);
  };
  visit(tree);

  if (replacements.length === 0) {
    return { markdown, changed: false, unresolved: [...unresolved] };
  }
  let result = markdown;
  for (const replacement of [...replacements].sort((left, right) => right.start - left.start)) {
    result = result.slice(0, replacement.start) + replacement.text + result.slice(replacement.end);
  }
  return { markdown: result, changed: true, unresolved: [...unresolved] };
}

/** Rewrite a note package's Markdown body while keeping asset references intact. */
export function remapNotePackageLinks(
  notePackage: NotePackage,
  idMap: ReadonlyMap<string, string>,
  options: MarkdownNodeLinkRewriteOptions = {},
): { readonly notePackage: NotePackage; readonly changed: boolean } {
  const rewritten = rewriteMarkdownNodeLinks(notePackage.markdown, idMap, options);
  if (!rewritten.changed) return { notePackage, changed: false };
  const bodyBytes = Buffer.from(rewritten.markdown, "utf8");
  return {
    notePackage: {
      ...notePackage,
      markdown: rewritten.markdown,
      markdownSha256: sha256Hex(bodyBytes),
      markdownBytes: bodyBytes.byteLength,
    },
    changed: true,
  };
}
