/**
 * Pure three-way merge for note Markdown.
 *
 * The editor and the AI proposal both describe changes against a known base
 * version. User edits that touch a different line range can be preserved when
 * the proposal is applied. Anything that overlaps (including two different
 * insertions at the same point) becomes a conflict and is never guessed away.
 *
 * Hunks are line-based and expose UTF-16 offsets into the LF-normalized base
 * document. A line-granularity merge is deliberately conservative: it may ask
 * the user more often than a character-level merge, but it never silently
 * overwrites an overlapping edit.
 */

export type NoteMergeChoice = "keep_current" | "take_proposal" | "keep_both" | "manual";

export interface NoteMergeResolution {
  readonly choice: NoteMergeChoice;
  readonly markdown?: string;
}

export interface NoteMergeConflict {
  readonly id: string;
  /** UTF-16 half-open range in the LF-normalized base document. */
  readonly from: number;
  readonly to: number;
  readonly startLine: number;
  readonly endLine: number;
  readonly base: string;
  readonly current: string;
  readonly proposed: string;
}

export type NoteMergeResult =
  | { readonly status: "clean"; readonly markdown: string }
  | { readonly status: "needs_review"; readonly conflicts: readonly NoteMergeConflict[] };

export interface NoteMergeInput {
  readonly base: string;
  readonly current: string;
  readonly proposed: string;
  readonly resolutions?: Readonly<Record<string, NoteMergeResolution>>;
}

interface LineHunk {
  readonly start: number;
  readonly end: number;
  readonly lines: readonly string[];
  readonly side: "current" | "proposed";
}

interface MergeGroup {
  readonly start: number;
  readonly end: number;
  readonly hunks: readonly LineHunk[];
  readonly conflict: boolean;
}

interface MergePart {
  readonly start: number;
  readonly end: number;
  readonly lines?: readonly string[];
  readonly conflict?: {
    readonly id: string;
    readonly baseLines: readonly string[];
    readonly currentLines: readonly string[];
    readonly proposedLines: readonly string[];
  };
}

const LCS_CELL_LIMIT = 2_000_000;

function normalizeLf(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

function splitLines(text: string): string[] {
  return text.split("\n");
}

function equalLines(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function diffLines(base: readonly string[], variant: readonly string[]): Array<{ start: number; end: number; lines: readonly string[] }> {
  if (equalLines(base, variant)) return [];
  const baseCount = base.length;
  const variantCount = variant.length;
  if (baseCount * variantCount > LCS_CELL_LIMIT) {
    // Very large documents: replace only the common prefix/suffix span. This is
    // conservative and can report a conflict instead of a partial merge.
    let prefix = 0;
    while (prefix < baseCount && prefix < variantCount && base[prefix] === variant[prefix]) prefix += 1;
    let suffix = 0;
    while (
      suffix < baseCount - prefix
      && suffix < variantCount - prefix
      && base[baseCount - 1 - suffix] === variant[variantCount - 1 - suffix]
    ) {
      suffix += 1;
    }
    return [{
      start: prefix,
      end: baseCount - suffix,
      lines: variant.slice(prefix, variantCount - suffix),
    }];
  }

  const width = variantCount + 1;
  const table = new Uint32Array((baseCount + 1) * width);
  for (let i = baseCount - 1; i >= 0; i -= 1) {
    for (let j = variantCount - 1; j >= 0; j -= 1) {
      table[i * width + j] = base[i] === variant[j]
        ? table[(i + 1) * width + j + 1] + 1
        : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }

  const hunks: Array<{ start: number; end: number; lines: readonly string[] }> = [];
  let i = 0;
  let j = 0;
  let hunkStart = -1;
  let removed: string[] = [];
  let inserted: string[] = [];
  const flush = () => {
    if (hunkStart >= 0) {
      hunks.push({ start: hunkStart, end: hunkStart + removed.length, lines: inserted });
    }
    hunkStart = -1;
    removed = [];
    inserted = [];
  };
  while (i < baseCount || j < variantCount) {
    if (i < baseCount && j < variantCount && base[i] === variant[j]) {
      flush();
      i += 1;
      j += 1;
      continue;
    }
    if (hunkStart < 0) hunkStart = i;
    if (i < baseCount && (j >= variantCount || table[(i + 1) * width + j] >= table[i * width + j + 1])) {
      removed.push(base[i] as string);
      i += 1;
    } else {
      inserted.push(variant[j] as string);
      j += 1;
    }
  }
  flush();
  return hunks;
}

function hunksIdentical(left: LineHunk, right: LineHunk): boolean {
  return left.start === right.start
    && left.end === right.end
    && equalLines(left.lines, right.lines);
}

function hunksConflict(left: LineHunk, right: LineHunk): boolean {
  if (hunksIdentical(left, right)) return false;
  const leftEmpty = left.start === left.end;
  const rightEmpty = right.start === right.end;
  if (leftEmpty && rightEmpty) return left.start === right.start;
  if (leftEmpty) return right.start < left.start && left.start < right.end;
  if (rightEmpty) return left.start < right.start && right.start < left.end;
  return Math.max(left.start, right.start) < Math.min(left.end, right.end);
}

function groupHunks(hunks: readonly LineHunk[]): MergeGroup[] {
  if (hunks.length === 0) return [];
  const parents = hunks.map((_, index) => index);
  const find = (index: number): number => {
    let current = index;
    while (parents[current] !== current) {
      parents[current] = parents[parents[current] as number] as number;
      current = parents[current] as number;
    }
    return current;
  };
  const union = (left: number, right: number): void => {
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot !== rightRoot) parents[rightRoot] = leftRoot;
  };
  for (let i = 0; i < hunks.length; i += 1) {
    for (let j = i + 1; j < hunks.length; j += 1) {
      const first = hunks[i] as LineHunk;
      const second = hunks[j] as LineHunk;
      if (first.side !== second.side && hunksConflict(first, second)) union(i, j);
    }
  }
  const byRoot = new Map<number, LineHunk[]>();
  for (let index = 0; index < hunks.length; index += 1) {
    const root = find(index);
    const list = byRoot.get(root) ?? [];
    list.push(hunks[index] as LineHunk);
    byRoot.set(root, list);
  }
  return [...byRoot.values()].map((list) => {
    const start = Math.min(...list.map((hunk) => hunk.start));
    const end = Math.max(...list.map((hunk) => hunk.end));
    const sides = new Set(list.map((hunk) => hunk.side));
    return { start, end, hunks: list, conflict: sides.size > 1 };
  }).sort((left, right) => {
    if (left.start !== right.start) return left.start - right.start;
    return left.end - right.end;
  });
}

function applyHunks(base: readonly string[], hunks: readonly LineHunk[]): string[] {
  const ordered = [...hunks].sort((left, right) => {
    if (left.start !== right.start) return left.start - right.start;
    return left.end - right.end;
  });
  const output: string[] = [];
  let cursor = 0;
  for (const hunk of ordered) {
    output.push(...base.slice(cursor, hunk.start));
    output.push(...hunk.lines);
    cursor = hunk.end;
  }
  output.push(...base.slice(cursor));
  return output;
}

function lineStartOffsets(baseText: string, baseLines: readonly string[]): number[] {
  const offsets: number[] = [0];
  for (let index = 0; index < baseLines.length - 1; index += 1) {
    offsets.push((offsets[index] as number) + (baseLines[index] as string).length + 1);
  }
  offsets.push(baseText.length);
  return offsets;
}

function toOutputLines(text: string): string[] {
  return text === "" ? [] : splitLines(text);
}

function applyHunksToSegment(
  base: readonly string[],
  start: number,
  end: number,
  hunks: readonly LineHunk[],
): string[] {
  const shifted = hunks.map((hunk) => ({
    ...hunk,
    start: hunk.start - start,
    end: hunk.end - start,
  }));
  return applyHunks(base.slice(start, end), shifted);
}

export function mergeNoteMarkdown(input: NoteMergeInput): NoteMergeResult {
  const baseText = normalizeLf(input.base);
  const currentText = normalizeLf(input.current);
  const proposedText = normalizeLf(input.proposed);
  if (proposedText === baseText || currentText === proposedText) {
    return { status: "clean", markdown: currentText };
  }
  if (currentText === baseText) {
    return { status: "clean", markdown: proposedText };
  }

  const baseLines = splitLines(baseText);
  const currentLines = splitLines(currentText);
  const proposedLines = splitLines(proposedText);

  const currentHunks: LineHunk[] = diffLines(baseLines, currentLines).map((hunk) => ({ ...hunk, side: "current" }));
  const proposedHunks: LineHunk[] = diffLines(baseLines, proposedLines).map((hunk) => ({ ...hunk, side: "proposed" }));
  const allHunks: LineHunk[] = [];
  for (const hunk of [...currentHunks, ...proposedHunks]) {
    if (allHunks.some((existing) => hunksIdentical(existing, hunk))) continue;
    allHunks.push(hunk);
  }

  const groups = groupHunks(allHunks);
  const baseOffsets = lineStartOffsets(baseText, baseLines);
  const conflictGroups = groups.filter((group) => group.conflict);
  const conflictSegments = new Map<number, { readonly current: string[]; readonly proposed: string[] }>();
  const unresolvedConflicts: NoteMergeConflict[] = conflictGroups.map((group, index) => {
    const currentSegment = applyHunksToSegment(
      baseLines,
      group.start,
      group.end,
      group.hunks.filter((hunk) => hunk.side === "current"),
    );
    const proposedSegment = applyHunksToSegment(
      baseLines,
      group.start,
      group.end,
      group.hunks.filter((hunk) => hunk.side === "proposed"),
    );
    conflictSegments.set(index, { current: currentSegment, proposed: proposedSegment });
    return {
      id: `conflict-${index + 1}`,
      from: baseOffsets[group.start] ?? baseText.length,
      to: baseOffsets[group.end] ?? baseText.length,
      startLine: group.start,
      endLine: group.end,
      base: baseLines.slice(group.start, group.end).join("\n"),
      current: currentSegment.join("\n"),
      proposed: proposedSegment.join("\n"),
    };
  });

  if (unresolvedConflicts.length > 0) {
    const resolutions = input.resolutions;
    const missing = unresolvedConflicts.some((conflict) => {
      if (!resolutions) return true;
      const resolution = resolutions[conflict.id];
      if (!resolution) return true;
      return resolution.choice === "manual" && resolution.markdown === undefined;
    });
    if (missing) return { status: "needs_review", conflicts: unresolvedConflicts };
  }

  const parts: MergePart[] = [];
  for (const group of groups) {
    if (!group.conflict) {
      for (const hunk of group.hunks) {
        parts.push({ start: hunk.start, end: hunk.end, lines: hunk.lines });
      }
      continue;
    }
    const conflictIndex = conflictGroups.indexOf(group);
    const conflict = unresolvedConflicts[conflictIndex] as NoteMergeConflict;
    const segments = conflictSegments.get(conflictIndex) as { readonly current: string[]; readonly proposed: string[] };
    const currentSegmentLines = segments.current;
    const proposedSegmentLines = segments.proposed;
    const resolution = input.resolutions?.[conflict.id] as NoteMergeResolution;
    let lines: readonly string[];
    switch (resolution.choice) {
      case "manual":
        lines = resolution.markdown === undefined ? [] : toOutputLines(normalizeLf(resolution.markdown));
        break;
      case "take_proposal":
        lines = proposedSegmentLines;
        break;
      case "keep_both":
        lines = [
          ...currentSegmentLines,
          ...(currentSegmentLines.length > 0 && proposedSegmentLines.length > 0 ? [""] : []),
          ...proposedSegmentLines,
        ];
        break;
      case "keep_current":
      default:
        lines = currentSegmentLines;
        break;
    }
    parts.push({ start: group.start, end: group.end, lines });
  }

  parts.sort((left, right) => {
    if (left.start !== right.start) return left.start - right.start;
    return left.end - right.end;
  });
  const mergedLines: string[] = [];
  let cursor = 0;
  for (const part of parts) {
    if (part.start < cursor) {
      // Should be unreachable: grouping merged every overlapping conflict.
      throw new Error("note-merge: overlapping output parts");
    }
    mergedLines.push(...baseLines.slice(cursor, part.start));
    mergedLines.push(...(part.lines ?? []));
    cursor = part.end;
  }
  mergedLines.push(...baseLines.slice(cursor));
  return { status: "clean", markdown: mergedLines.join("\n") };
}

/** Number of independent line hunks between two Markdown documents. */
export function countNoteMarkdownChanges(base: string, proposed: string): number {
  return diffLines(splitLines(normalizeLf(base)), splitLines(normalizeLf(proposed))).length;
}
