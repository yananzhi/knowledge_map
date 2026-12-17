/**
 * html-search.ts — Pure functions for searching and reading HTML content.
 *
 * No I/O, no side effects. All functions operate on strings and return data.
 */

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface SearchMatch {
  /** Match start line number (1-based) */
  readonly line: number;
  /** Match end line number */
  readonly endLine: number;
  /** Match + surrounding context, with line number prefix */
  readonly context: string;
}

export interface SearchOptions {
  /** Lines of context before/after match (default: 5, hard-clamped to 10) */
  readonly contextLines?: number;
  /** Case sensitive search (default: false) */
  readonly caseSensitive?: boolean;
  /** Max number of matches to return (default: 5, hard-clamped to 20) */
  readonly maxMatches?: number;
}

export interface SearchResult {
  readonly matches: readonly SearchMatch[];
  readonly totalMatches: number;
  readonly truncated: boolean;
  /** All match line numbers (not truncated), for clustering in detail format. */
  readonly allMatchLineNums: readonly number[];
}

export interface ReadRangeResult {
  /** Formatted lines with line number prefix */
  readonly lines: string;
  /** Actual start line (after clamping, 1-based) */
  readonly startLine: number;
  /** Actual end line (after clamping, 1-based) */
  readonly endLine: number;
  /** Total lines in the content */
  readonly totalLines: number;
  readonly truncated: boolean;
  /** Which budget stopped the read first (P1 dual-budget). null = fully covered. */
  readonly truncatedBy: "lines" | "chars" | null;
  /** Character count of `lines` (what actually goes to the LLM). */
  readonly returnedChars: number;
}

export interface DomSkeletonResult {
  /** The tree-formatted skeleton string */
  readonly skeleton: string;
  /** Total number of structural elements found */
  readonly elementCount: number;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_CONTEXT_LINES = 5;
const DEFAULT_MAX_MATCHES = 5;
const DEFAULT_MAX_LINES = 150;
const HARD_MAX_LINES = 200;
/** P1: search options hard clamps (defense in depth — callers must not be able
 *  to request unbounded output; aligns with the main-agent zod schema caps). */
const HARD_MAX_MATCHES = 20;
const HARD_MAX_CONTEXT_LINES = 10;
/** P1: readHtmlRange char budget (dual-budget with lines — first-hit wins).
 *  6000 chars ≈ 2.6k tokens; line length is unbounded (minified JS), so a
 *  line-only budget cannot bound LLM input. */
const DEFAULT_MAX_CHARS = 6000;
const HARD_MAX_CHARS = 8000;

// ---------------------------------------------------------------------------
// Detail level constants (for formatSearchDetail)
// ---------------------------------------------------------------------------

/** Max characters for detail text before auto-downgrading to a lower level. */
export const DETAIL_CHAR_LIMIT = 2000;

/** Max characters shown per matching line in "index" format. */
export const INDEX_LINE_PREVIEW_LENGTH = 80;

/** Context lines shown around matches in "compact" format. */
export const COMPACT_CONTEXT_LINES = 2;

/** Detail level — controls how much information search results contain. */
export type DetailLevel = "full" | "compact" | "index";

/**
 * Select the appropriate detail level based on match count.
 *
 * - totalMatches 0      → "full" (will just be the display text)
 * - totalMatches 1-3    → "full" (complete context_lines context)
 * - totalMatches 4-max  → "compact" (match lines + 2 context lines)
 * - totalMatches > max  → "index" (first 80 chars of each match line only)
 */
export function selectDetailLevel(totalMatches: number, maxMatches: number): DetailLevel {
  if (totalMatches === 0) return "full";
  if (totalMatches <= 3) return "full";
  if (totalMatches <= maxMatches) return "compact";
  return "index";
}

/** Structural HTML tags that always appear in the skeleton. */
const STRUCTURAL_TAGS: ReadonlySet<string> = new Set([
  "section", "header", "main", "nav", "article", "aside", "footer",
  "h1", "h2", "h3", "h4", "h5", "h6", "p",
  "ul", "ol", "li", "table", "form", "button", "input",
  "canvas", "svg", "iframe", "video", "audio",
]);

/** Tags whose text content gets a short preview. */
const TEXT_PREVIEW_TAGS: ReadonlySet<string> = new Set(["h1", "h2", "h3", "h4", "h5", "h6", "p"]);

/**
 * CSS class substrings that indicate a "significant" div.
 * Divs without id and without one of these classes are skipped
 * to keep the skeleton compact.
 */
const SIGNIFICANT_DIV_CLASSES: readonly string[] = [
  "section", "animation", "container", "example", "tip",
  "real-world", "counter-intuitive", "prerequisites",
  "quiz", "question", "interactive", "viz",
];

/** Inline tags to skip unless they have id or class. */
const INLINE_SKIP_TAGS: ReadonlySet<string> = new Set([
  "span", "a", "strong", "em", "br", "b", "i", "u", "small", "sub", "sup",
  "img", "label", "select", "option", "textarea",
]);

const MAX_DEPTH = 5;
const PREVIEW_LENGTH = 20;

/** HTML void elements (self-closing by definition). */
const VOID_ELEMENTS: ReadonlySet<string> = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function splitLines(content: string): readonly string[] {
  if (content === "") return [];
  if (content.endsWith("\n")) {
    const lines = content.split("\n");
    return lines.slice(0, -1);
  }
  return content.split("\n");
}

function formatLine(lineNum: number, text: string): string {
  return `${String(lineNum).padStart(4)}: ${text}`;
}

/** Extract id and class attributes from an HTML attribute string. Supports double-quoted, single-quoted, and unquoted values. */
function extractIdClass(attrs: string): { id: string | null; class_: string | null } {
  const idMatch = attrs.match(/\bid\s*=\s*["']?([^"'\s>]+)/);
  const classMatch = attrs.match(/\bclass\s*=\s*["']?([^"'\s>]+)/);
  return { id: idMatch?.[1] ?? null, class_: classMatch?.[1] ?? null };
}

/** Format id/class as a suffix for a tag representation. */
function formatIdClass(id: string | null, class_: string | null): string {
  let result = "";
  if (id) result += ` id="${id}"`;
  if (class_) result += ` class="${class_}"`;
  return result;
}

/** Extract a short text preview from text content. */
function textPreview(text: string): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (cleaned.length === 0) return "";
  if (cleaned.length <= PREVIEW_LENGTH) return cleaned;
  return cleaned.substring(0, PREVIEW_LENGTH) + "...";
}

/** Check if a div's class makes it "significant" enough to show. */
function isSignificantDivClass(class_: string | null): boolean {
  if (!class_) return false;
  const lower = class_.toLowerCase();
  return SIGNIFICANT_DIV_CLASSES.some(sig => lower.includes(sig));
}

// ---------------------------------------------------------------------------
// searchInHtml
// ---------------------------------------------------------------------------

export function searchInHtml(
  htmlContent: string,
  query: string,
  options?: SearchOptions,
): SearchResult {
  if (query === "") {
    return { matches: [], totalMatches: 0, truncated: false, allMatchLineNums: [] };
  }

  // P1: hard-clamp caller options — an unbounded searchInHtml call is what let
  // a single `max_matches: 60` return a whole page into the sub-agent context.
  const contextLines = Math.min(options?.contextLines ?? DEFAULT_CONTEXT_LINES, HARD_MAX_CONTEXT_LINES);
  const caseSensitive = options?.caseSensitive ?? false;
  const maxMatches = Math.min(options?.maxMatches ?? DEFAULT_MAX_MATCHES, HARD_MAX_MATCHES);

  const lines = splitLines(htmlContent);
  const totalLines = lines.length;

  const matchLineNums: number[] = [];
  for (let i = 0; i < totalLines; i++) {
    const lineText = lines[i];
    const haystack = caseSensitive ? lineText : lineText.toLowerCase();
    const needle = caseSensitive ? query : query.toLowerCase();
    if (haystack.includes(needle)) {
      matchLineNums.push(i + 1);
    }
  }

  const totalMatches = matchLineNums.length;
  if (totalMatches === 0) {
    return { matches: [], totalMatches: 0, truncated: false, allMatchLineNums: [] };
  }

  const truncatedMatchLines = matchLineNums.slice(0, maxMatches);
  const truncated = totalMatches > maxMatches;

  const windows: Array<{ start: number; end: number }> = [];
  for (const lineNum of truncatedMatchLines) {
    const start = Math.max(1, lineNum - contextLines);
    const end = Math.min(totalLines, lineNum + contextLines);

    const lastWindow = windows[windows.length - 1];
    if (lastWindow && start <= lastWindow.end + 1) {
      lastWindow.end = Math.max(lastWindow.end, end);
    } else {
      windows.push({ start, end });
    }
  }

  const matches: SearchMatch[] = windows.map(({ start, end }) => {
    const contextParts: string[] = [];
    for (let ln = start; ln <= end; ln++) {
      contextParts.push(formatLine(ln, lines[ln - 1]));
    }
    return {
      line: start,
      endLine: end,
      context: contextParts.join("\n"),
    };
  });

  return { matches, totalMatches, truncated, allMatchLineNums: matchLineNums };
}

// ---------------------------------------------------------------------------
// readHtmlRange
// ---------------------------------------------------------------------------

export function readHtmlRange(
  htmlContent: string,
  startLine: number,
  endLine: number,
  maxLines?: number,
  maxChars?: number,
): ReadRangeResult {
  const lines = splitLines(htmlContent);
  const totalLines = lines.length;

  const clampedStart = Math.max(1, startLine);
  const clampedEnd = Math.min(totalLines, endLine);

  if (clampedStart > clampedEnd || totalLines === 0) {
    return {
      lines: "",
      startLine: clampedStart,
      endLine: clampedEnd,
      totalLines,
      truncated: false,
      truncatedBy: null,
      returnedChars: 0,
    };
  }

  // P1 dual-budget: accumulate line by line; line-count and char-count race,
  // first-hit wins. A line-only budget cannot bound output (minified single
  // lines can be tens of KB), which is how 3 reads swallowed a whole 59KB page.
  const effectiveMaxLines = Math.min(maxLines ?? DEFAULT_MAX_LINES, HARD_MAX_LINES);
  const effectiveMaxChars = Math.min(maxChars ?? DEFAULT_MAX_CHARS, HARD_MAX_CHARS);

  const parts: string[] = [];
  let usedChars = 0;
  let actualEnd = clampedStart - 1;
  let truncatedBy: "lines" | "chars" | null = null;

  for (let ln = clampedStart; ln <= clampedEnd; ln++) {
    if (parts.length >= effectiveMaxLines) {
      truncatedBy = "lines";
      break;
    }
    const formatted = formatLine(ln, lines[ln - 1]);
    const addChars = (parts.length === 0 ? 0 : 1) + formatted.length; // +1 for the \n join
    if (usedChars + addChars > effectiveMaxChars) {
      if (parts.length === 0) {
        // The very first line alone exceeds the whole budget (minified line):
        // hard-truncate its content to fit instead of returning it whole.
        const prefix = `${String(ln).padStart(4)}: `;
        const keep = Math.max(0, effectiveMaxChars - prefix.length);
        parts.push(`${prefix}${lines[ln - 1].slice(0, keep)}\n[单行超长已截断]`);
        actualEnd = ln;
      }
      truncatedBy = "chars";
      break;
    }
    parts.push(formatted);
    usedChars += addChars;
    actualEnd = ln;
  }

  const joined = parts.join("\n");
  return {
    lines: joined,
    startLine: clampedStart,
    endLine: actualEnd,
    totalLines,
    truncated: truncatedBy !== null,
    truncatedBy,
    returnedChars: joined.length,
  };
}

// ---------------------------------------------------------------------------
// extractDomSkeleton
// ---------------------------------------------------------------------------

/**
 * Extract a tree-like skeleton from HTML body content, showing only
 * structural tags + id/class attributes. Produces a compact summary
 * suitable for LLM consumption (~500B-1KB for a 46KB HTML file).
 *
 * **Limitation**: Uses regex-based tokenization, not a proper HTML parser.
 * This works well for system-generated structured HTML, but may produce
 * inaccurate skeletons for arbitrary/user-provided HTML. Specifically:
 * - HTML comments (`<!-- -->`) are not handled
 * - CDATA sections are not handled
 * - Self-closing boolean attributes (e.g. `<input disabled>`) may not parse correctly
 * - Unclosed/malformed tags may produce incorrect nesting
 *
 * Design decisions for compactness:
 * - <div> without id is only shown if it has a "significant" CSS class
 *   (section, animation-container, example, tip, etc.)
 * - <style> and <script> content is stripped; only rule/function counts shown
 * - Inline tags (span, a, em, etc.) are skipped unless they have id/class
 * - Max depth: 5 levels; deeper elements collapsed to "..."
 * - h1-h6 and p tags show first ~20 chars of text as preview
 */
export function extractDomSkeleton(htmlBody: string): DomSkeletonResult {
  if (!htmlBody || htmlBody.trim().length === 0) {
    return { skeleton: "", elementCount: 0 };
  }

  // Pre-process: strip <style> and <script> content, replace with summary tags
  let processed = htmlBody;
  processed = processed.replace(/<style[^>]*>([\s\S]*?)<\/style>/gi, (_match, content: string) => {
    const ruleCount = (content.match(/\}/g) || []).length;
    return `<style data-summary="(${ruleCount} rules)"></style>`;
  });
  processed = processed.replace(/<script[^>]*>([\s\S]*?)<\/script>/gi, (_match, content: string) => {
    const funcCount = (content.match(/function\s/g) || []).length;
    return `<script data-summary="(${funcCount} functions)"></script>`;
  });

  // Collect skeleton entries in order
  interface SkeletonEntry {
    depth: number;
    text: string;
  }
  const entries: SkeletonEntry[] = [];
  let elementCount = 0;

  // Stack tracks open structural tags for depth calculation.
  // Some tags are "transparent" — they nest for HTML correctness
  // but don't appear in the skeleton output (e.g. divs without id/significant class).
  const stack: Array<{ tagName: string; depth: number; visible: boolean; textCollector?: string; textBuffer?: string }> = [];

  const tokenRegex = /<(\/?)(\w+)((?:\s+[^>]*?)?)\s*(\/?)>|([^<]+)/gi;
  let tokenMatch: RegExpExecArray | null;

  while ((tokenMatch = tokenRegex.exec(processed)) !== null) {
    const isClosing = tokenMatch[1] === "/";
    const tagName = tokenMatch[2]?.toLowerCase() ?? "";
    const attrs = tokenMatch[3] ?? "";
    const isSelfClosing = tokenMatch[4] === "/";
    const textContent = tokenMatch[5];

    // Text node — accumulate for text-preview tags
    if (textContent !== undefined && textContent.trim().length > 0) {
      // Walk up the stack to find the nearest text-collecting entry
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i].textCollector) {
          stack[i].textBuffer! += textContent.trim() + " ";
          break;
        }
      }
      continue;
    }

    // Closing tag
    if (isClosing) {
      // Find matching entry in stack (from top)
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i].tagName === tagName) {
          const entry = stack[i];
          // If this was a text-preview tag, finalize it now
          if (entry.textCollector && entry.visible) {
            const depth = entry.depth;
            const preview = textPreview(entry.textBuffer ?? "");
            const indent = depth > 0 ? "│   ".repeat(depth) : "";
            if (preview) {
              entries.push({ depth, text: `${indent}<${tagName}>${preview}</${tagName}>` });
            } else {
              entries.push({ depth, text: `${indent}<${tagName}></${tagName}>` });
            }
          }
          stack.splice(i, 1);
          break;
        }
      }
      continue;
    }

    // Opening tag
    const isVoid = isSelfClosing || VOID_ELEMENTS.has(tagName);
    const isStructural = STRUCTURAL_TAGS.has(tagName) || tagName === "style" || tagName === "script";
    const { id, class_: class_ } = extractIdClass(attrs);
    const idClassStr = formatIdClass(id, class_);
    const hasId = id !== null;
    const hasClass = class_ !== null;
    const isSkippableInline = INLINE_SKIP_TAGS.has(tagName);
    const summaryMatch = attrs.match(/data-summary="([^"]*)"/);
    const summaryText = summaryMatch?.[1] ?? "";

    // For divs: only show if they have id OR a significant CSS class
    const isDiv = tagName === "div";
    const isSignificantDiv = isDiv && (hasId || isSignificantDivClass(class_));

    // Skip non-structural, non-significant elements
    if (!isStructural && !isSignificantDiv && !hasId && isSkippableInline) continue;
    if (!isStructural && !isSignificantDiv && !hasId) continue;
    if (isDiv && !isSignificantDiv) {
      // Invisible div: push to stack for nesting tracking but don't show
      if (!isVoid) {
        stack.push({ tagName, depth: stack.length, visible: false });
      }
      continue;
    }

    // Calculate depth based on visible stack entries
    const depth = stack.filter(s => s.visible).length;

    // Max depth check
    if (depth >= MAX_DEPTH) {
      const lastEntry = entries[entries.length - 1];
      if (!lastEntry?.text.endsWith("...")) {
        entries.push({ depth: MAX_DEPTH, text: `${"│   ".repeat(MAX_DEPTH)}...` });
      }
      elementCount++;
      if (!isVoid) stack.push({ tagName, depth, visible: false });
      continue;
    }

    elementCount++;

    // Visible indent based on depth
    const indent = depth > 0 ? "│   ".repeat(depth) : "";

    // Style/script summary
    if (tagName === "style" && summaryText) {
      entries.push({ depth, text: `${indent}<style> ${summaryText} </style>` });
      continue;
    }
    if (tagName === "script" && summaryText) {
      entries.push({ depth, text: `${indent}<script> ${summaryText} </script>` });
      continue;
    }

    // Build tag representation
    const tagRepr = hasId || hasClass
      ? `<${tagName}${idClassStr}>`
      : `<${tagName}>`;

    // Text-preview tags: defer output until closing tag
    if (TEXT_PREVIEW_TAGS.has(tagName) && !isVoid) {
      stack.push({
        tagName,
        depth,
        visible: true,
        textCollector: tagName,
        textBuffer: "",
      });
      continue;
    }

    // Structural or void element — output immediately
    entries.push({ depth, text: `${indent}${tagRepr}` });

    if (!isVoid) {
      stack.push({ tagName, depth, visible: true });
    }
  }

  if (entries.length === 0) {
    return { skeleton: "", elementCount: 0 };
  }

  const skeleton = buildTreeString(entries);
  return { skeleton, elementCount };
}

/**
 * Build a tree-formatted string from skeleton entries,
 * adding proper ├── / └── and │ tree characters.
 */
function buildTreeString(entries: readonly { depth: number; text: string }[]): string {
  if (entries.length === 0) return "";

  // For each depth level, find the last entry at that depth
  const lastAtDepth = new Map<number, number>();
  for (let i = entries.length - 1; i >= 0; i--) {
    const d = entries[i].depth;
    if (!lastAtDepth.has(d)) {
      lastAtDepth.set(d, i);
    }
  }

  const lines: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const depth = entry.depth;
    const isLast = lastAtDepth.get(depth) === i;
    const prefix = isLast ? "└── " : "├── ";

    // Strip existing indent from entry.text (it was added for ordering)
    const content = entry.text.replace(/^(\│   )*/, "");

    // Build proper indent with │ or spaces
    let indent = "";
    for (let d = 0; d < depth; d++) {
      const lastIdx = lastAtDepth.get(d);
      if (lastIdx !== undefined && lastIdx > i) {
        indent += "│   ";
      } else {
        indent += "    ";
      }
    }

    lines.push(indent + prefix + content);
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// clusterMatchLines — group match line numbers into contiguous clusters
// ---------------------------------------------------------------------------

/** Default gap between matches to consider them in the same cluster. */
const CLUSTER_GAP = 30;

export interface MatchCluster {
  /** First line of the cluster (1-based) */
  readonly start: number;
  /** Last line of the cluster (1-based) */
  readonly end: number;
  /** Number of matches in this cluster */
  readonly count: number;
}

/**
 * Group match line numbers into contiguous clusters.
 * Matches within `gap` lines of each other are grouped together.
 * Clusters are sorted by match count descending (densest first).
 */
export function clusterMatchLines(
  matchLineNums: readonly number[],
  gap: number = CLUSTER_GAP,
): readonly MatchCluster[] {
  if (matchLineNums.length === 0) return [];

  const sorted = [...matchLineNums].sort((a, b) => a - b);
  const clusters: MatchCluster[] = [];

  let clusterStart = sorted[0];
  let clusterEnd = sorted[0];
  let clusterCount = 1;

  for (let i = 1; i < sorted.length; i++) {
    const line = sorted[i];
    if (line - clusterEnd <= gap) {
      // Same cluster — extend
      clusterEnd = line;
      clusterCount++;
    } else {
      // New cluster
      clusters.push({ start: clusterStart, end: clusterEnd, count: clusterCount });
      clusterStart = line;
      clusterEnd = line;
      clusterCount = 1;
    }
  }
  // Push the last cluster
  clusters.push({ start: clusterStart, end: clusterEnd, count: clusterCount });

  // Sort by match count descending (densest first)
  return clusters.sort((a, b) => b.count - a.count);
}

// ---------------------------------------------------------------------------
// formatSearchDetail — format search results at different detail levels
// ---------------------------------------------------------------------------

/**
 * Format search results for LLM consumption at the specified detail level.
 *
 * Levels:
 * - "full"    → complete context (context_lines around each match)
 * - "compact" → match lines + COMPACT_CONTEXT_LINES context lines
 * - "index"   → first INDEX_LINE_PREVIEW_LENGTH chars of each match line, no context
 *
 * The returned string is automatically downgraded (full→compact, compact→index)
 * if it exceeds DETAIL_CHAR_LIMIT characters.
 */
export function formatSearchDetail(
  result: SearchResult,
  level: DetailLevel,
  query: string,
): string {
  if (result.totalMatches === 0) {
    return `未找到匹配「${query}」的代码`;
  }

  let detail: string;

  if (level === "index") {
    detail = formatIndexDetail(result, query);
  } else if (level === "compact") {
    detail = formatCompactDetail(result);
  } else {
    detail = formatFullDetail(result);
  }

  // Auto-downgrade if detail exceeds char limit
  if (detail.length > DETAIL_CHAR_LIMIT) {
    if (level === "full") {
      detail = formatCompactDetail(result);
      if (detail.length > DETAIL_CHAR_LIMIT) {
        detail = formatIndexDetail(result, query);
      }
    } else if (level === "compact") {
      detail = formatIndexDetail(result, query);
    }
  }

  return detail;
}

function formatFullDetail(result: SearchResult): string {
  const matchSummary = result.matches.map(m =>
    `Match (line ${m.line}-${m.endLine}):\n${m.context}`
  ).join("\n\n");

  const truncationNote = result.truncated
    ? `\n\n[结果已截断：共${result.totalMatches}个匹配，显示前${result.matches.length}个]`
    : "";

  return matchSummary + truncationNote;
}

function formatCompactDetail(result: SearchResult): string {
  const parts: string[] = [];
  let currentMatchStart = -1;

  for (const match of result.matches) {
    // Re-extract lines from the match context (which has "   N: " prefix)
    const matchLines = match.context.split("\n");

    // Pre-compute the set of "match line numbers" — lines that contain the query
    const matchLineNums = new Set<number>();
    for (const ml of matchLines) {
      const numMatch = ml.match(/^\s*(\d+):/);
      if (numMatch) matchLineNums.add(parseInt(numMatch[1], 10));
    }

    // Pre-compute the sorted match line numbers for efficient near-match check
    const sortedNums = [...matchLineNums].sort((a, b) => a - b);

    // Find compact lines: match lines + COMPACT_CONTEXT_LINES before/after
    const compactLines: string[] = [];
    for (const ml of matchLines) {
      const numMatch = ml.match(/^\s*(\d+):/);
      if (!numMatch) continue;
      const num = parseInt(numMatch[1], 10);

      if (matchLineNums.has(num)) {
        compactLines.push(ml);
        continue;
      }

      // O(log n) check: is num within COMPACT_CONTEXT_LINES of any match line?
      // Binary search for the closest match line number
      let lo = 0;
      let hi = sortedNums.length - 1;
      let nearMatch = false;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const diff = Math.abs(num - sortedNums[mid]);
        if (diff <= COMPACT_CONTEXT_LINES) {
          nearMatch = true;
          break;
        }
        if (sortedNums[mid] < num) {
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      if (nearMatch) compactLines.push(ml);
    }

    if (currentMatchStart !== match.line) {
      if (parts.length > 0) parts.push("");
      parts.push(`Match (line ${match.line}-${match.endLine}):`);
    }
    parts.push(...compactLines);
    currentMatchStart = match.endLine;
  }

  const truncationNote = result.truncated
    ? `\n\n[结果已截断：共${result.totalMatches}个匹配，显示前${result.matches.length}个]`
    : "";

  return parts.join("\n") + truncationNote;
}

function formatIndexDetail(result: SearchResult, query: string): string {
  const header = `找到 ${result.totalMatches} 个匹配「${query}」的代码${result.truncated ? `（已截断，显示前${result.matches.length}个）` : ""}:`;

  const entries: string[] = [];
  for (const match of result.matches) {
    // Extract just the matching lines (those that contain the query)
    const matchLines = match.context.split("\n");
    for (const ml of matchLines) {
      const numMatch = ml.match(/^\s*(\d+):\s*(.*)/);
      if (!numMatch) continue;
      const num = parseInt(numMatch[1], 10);
      const text = numMatch[2];
      // Check if this line actually contains the query (case-insensitive)
      if (text.toLowerCase().includes(query.toLowerCase())) {
        const preview = text.length > INDEX_LINE_PREVIEW_LENGTH
          ? text.substring(0, INDEX_LINE_PREVIEW_LENGTH) + "..."
          : text;
        entries.push(`line ${num}: ${preview}`);
      }
    }
  }

  // Build cluster summary from ALL match line numbers (not truncated)
  let clusterSummary = "";
  if (result.allMatchLineNums.length >= 3) {
    const clusters = clusterMatchLines(result.allMatchLineNums);
    if (clusters.length >= 2) {
      const clusterLines = clusters.map(c => `line ${c.start}-${c.end}（${c.count}处匹配）`);
      clusterSummary = "\n\n区域分布：" + clusterLines.join("、");
      // Suggest the densest cluster for reading
      const densest = clusters[0];
      clusterSummary += `\n建议优先读取：line ${densest.start}-${densest.end}（匹配最密集）`;
    } else if (clusters.length === 1) {
      // Single cluster — still useful to show the range
      const c = clusters[0];
      clusterSummary = `\n\n匹配集中区域：line ${c.start}-${c.end}（共${c.count}处匹配）`;
      clusterSummary += `\n建议读取：line ${c.start}-${c.end}`;
    }
  }

  const hint = "\n\n提示：匹配数较多，仅显示每匹配行的首80字符。用 read_html_range 读取完整代码段。";

  return header + clusterSummary + "\n\n" + entries.join("\n") + hint;
}
