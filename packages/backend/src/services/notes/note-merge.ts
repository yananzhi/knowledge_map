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

import {
  applyNoteDiffHunks,
  diffNoteLines,
  groupNoteDiffHunks,
  normalizeNoteDiffText,
  noteDiffHunksIdentical,
  splitNoteDiffLines,
  type NoteSideHunk,
} from "@knowledge-world/shared";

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

type LineHunk = NoteSideHunk<"current" | "proposed">;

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

function applyHunks(base: readonly string[], hunks: readonly LineHunk[]): string[] {
  return applyNoteDiffHunks(base, hunks);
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
  return text === "" ? [] : splitNoteDiffLines(text);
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
  const baseText = normalizeNoteDiffText(input.base);
  const currentText = normalizeNoteDiffText(input.current);
  const proposedText = normalizeNoteDiffText(input.proposed);
  if (proposedText === baseText || currentText === proposedText) {
    return { status: "clean", markdown: currentText };
  }
  if (currentText === baseText) {
    return { status: "clean", markdown: proposedText };
  }

  const baseLines = splitNoteDiffLines(baseText);
  const currentLines = splitNoteDiffLines(currentText);
  const proposedLines = splitNoteDiffLines(proposedText);

  const currentHunks: LineHunk[] = diffNoteLines(baseLines, currentLines).map((hunk) => ({ ...hunk, side: "current" }));
  const proposedHunks: LineHunk[] = diffNoteLines(baseLines, proposedLines).map((hunk) => ({ ...hunk, side: "proposed" }));
  const allHunks: LineHunk[] = [];
  for (const hunk of [...currentHunks, ...proposedHunks]) {
    if (allHunks.some((existing) => noteDiffHunksIdentical(existing, hunk))) continue;
    allHunks.push(hunk);
  }

  const groups = groupNoteDiffHunks(allHunks);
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
        lines = resolution.markdown === undefined ? [] : toOutputLines(normalizeNoteDiffText(resolution.markdown));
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
  return diffNoteLines(splitNoteDiffLines(normalizeNoteDiffText(base)), splitNoteDiffLines(normalizeNoteDiffText(proposed))).length;
}
