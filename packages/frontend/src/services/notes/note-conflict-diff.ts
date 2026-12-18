import {
  diffNoteLines,
  groupNoteDiffHunks,
  normalizeNoteDiffText,
  noteDiffHunksIdentical,
  splitNoteDiffLines,
  type NoteSideHunk,
} from "@knowledge-world/shared";

export type NoteConflictGroupKind = "conflict" | "local-only" | "remote-only" | "same";
export type NoteDiffSide = "local" | "remote" | "base";
export type NoteDiffMarkKind = "conflict" | "local-only" | "remote-only";

export interface NoteConflictSnippet {
  /** 1-based first line (inclusive); for an empty range this is `endLine + 1`. */
  readonly startLine: number;
  /** 1-based last line (inclusive); `startLine - 1` denotes an empty range. */
  readonly endLine: number;
  readonly markdown: string;
}

export interface NoteConflictGroup {
  readonly id: string;
  readonly kind: NoteConflictGroupKind;
  readonly base: NoteConflictSnippet;
  readonly local: NoteConflictSnippet;
  readonly remote: NoteConflictSnippet;
  readonly localChanged: boolean;
  readonly remoteChanged: boolean;
}

export interface NoteDiffAnnotation {
  readonly groupId: string;
  readonly kind: NoteDiffMarkKind;
  readonly startLine: number;
  readonly endLine: number;
}

export interface NoteConflictAnalysisInput {
  readonly base: string | null;
  readonly local: string;
  readonly remote: string;
}

export interface NoteConflictAnalysis {
  readonly hasBase: boolean;
  readonly base: string | null;
  readonly local: string;
  readonly remote: string;
  readonly groups: readonly NoteConflictGroup[];
  readonly localAnnotations: readonly NoteDiffAnnotation[];
  readonly remoteAnnotations: readonly NoteDiffAnnotation[];
  readonly baseAnnotations: readonly NoteDiffAnnotation[];
}

interface SideHunk extends NoteSideHunk<"local" | "remote"> {
  /** 0-based line index in the variant document. */
  readonly targetStart: number;
  /** 0-based exclusive end in the variant document. */
  readonly targetEnd: number;
}

interface RawGroup<TSide extends "local" | "remote"> {
  readonly start: number;
  readonly end: number;
  readonly hunks: readonly NoteSideHunk<TSide>[];
  readonly conflict: boolean;
}

function splitDocument(text: string): string[] {
  return text === "" ? [] : [...splitNoteDiffLines(text)];
}

function hunkTargets(
  baseLines: readonly string[],
  variantLines: readonly string[],
  side: "local" | "remote",
): SideHunk[] {
  const raw = diffNoteLines(baseLines, variantLines);
  const result: SideHunk[] = [];
  let delta = 0;
  for (const hunk of raw) {
    const targetStart = hunk.start + delta;
    const targetEnd = targetStart + hunk.lines.length;
    result.push({ ...hunk, side, targetStart, targetEnd });
    delta += hunk.lines.length - (hunk.end - hunk.start);
  }
  return result;
}

function deltaBefore(hunks: readonly SideHunk[], position: number): number {
  let delta = 0;
  for (const hunk of hunks) {
    if (hunk.end <= position) {
      delta += hunk.lines.length - (hunk.end - hunk.start);
    } else if (hunk.start >= position) {
      break;
    }
  }
  return delta;
}

function snippetFromRange(
  lines: readonly string[],
  start: number,
  end: number,
): NoteConflictSnippet {
  if (start >= end) {
    const startLine = start + 1;
    return {
      startLine,
      endLine: startLine - 1,
      markdown: "",
    };
  }
  const slice = lines.slice(start, end);
  return {
    startLine: start + 1,
    endLine: end,
    markdown: slice.join("\n"),
  };
}

interface SideSnippetInput {
  readonly baseStart: number;
  readonly baseEnd: number;
  readonly variantLines: readonly string[];
  readonly sideHunks: readonly SideHunk[];
  readonly groupHunks: readonly NoteSideHunk<string>[];
  readonly side: "local" | "remote";
}

function sideSnippet(input: SideSnippetInput): NoteConflictSnippet {
  const groupSideHunks = input.sideHunks.filter((hunk) =>
    input.groupHunks.some((groupHunk) =>
      groupHunk.side === input.side
      && groupHunk.start === hunk.start
      && groupHunk.end === hunk.end
      && groupHunk.lines.length === hunk.lines.length
      && groupHunk.lines.every((line, index) => line === hunk.lines[index]),
    ),
  );
  if (groupSideHunks.length > 0) {
    const start = Math.min(...groupSideHunks.map((hunk) => hunk.targetStart));
    const end = Math.max(...groupSideHunks.map((hunk) => hunk.targetEnd));
    return snippetFromRange(input.variantLines, start, end);
  }
  const start = input.baseStart + deltaBefore(input.sideHunks, input.baseStart);
  const end = input.baseEnd + deltaBefore(input.sideHunks, input.baseEnd);
  return snippetFromRange(input.variantLines, start, end);
}

function annotationFor(
  group: NoteConflictGroup,
  snippet: NoteConflictSnippet,
): NoteDiffAnnotation | null {
  if (group.kind === "same") return null;
  if (snippet.startLine > snippet.endLine) return null;
  return {
    groupId: group.id,
    kind: group.kind,
    startLine: snippet.startLine,
    endLine: snippet.endLine,
  };
}

function sortAnnotations(annotations: NoteDiffAnnotation[]): NoteDiffAnnotation[] {
  return annotations.sort((left, right) => (
    left.startLine - right.startLine
    || left.endLine - right.endLine
    || left.groupId.localeCompare(right.groupId)
  ));
}

interface SamePair {
  readonly local: SideHunk;
  readonly remote: SideHunk;
}

export function analyzeNoteConflict(input: NoteConflictAnalysisInput): NoteConflictAnalysis {
  const localText = normalizeNoteDiffText(input.local);
  const remoteText = normalizeNoteDiffText(input.remote);
  if (input.base === null) {
    return {
      hasBase: false,
      base: null,
      local: localText,
      remote: remoteText,
      groups: [],
      localAnnotations: [],
      remoteAnnotations: [],
      baseAnnotations: [],
    };
  }

  const baseText = normalizeNoteDiffText(input.base);
  const baseLines = splitDocument(baseText);
  const localLines = splitDocument(localText);
  const remoteLines = splitDocument(remoteText);
  const localHunks = hunkTargets(baseLines, localLines, "local");
  const remoteHunks = hunkTargets(baseLines, remoteLines, "remote");

  const samePairs: SamePair[] = [];
  const matchedLocal = new Set<number>();
  const matchedRemote = new Set<number>();
  for (let localIndex = 0; localIndex < localHunks.length; localIndex += 1) {
    const localHunk = localHunks[localIndex] as SideHunk;
    const remoteIndex = remoteHunks.findIndex((remoteHunk, index) => (
      !matchedRemote.has(index) && noteDiffHunksIdentical(localHunk, remoteHunk)
    ));
    if (remoteIndex >= 0) {
      matchedLocal.add(localIndex);
      matchedRemote.add(remoteIndex);
      samePairs.push({
        local: localHunk,
        remote: remoteHunks[remoteIndex] as SideHunk,
      });
    }
  }

  const remainingLocal = localHunks.filter((_, index) => !matchedLocal.has(index));
  const remainingRemote = remoteHunks.filter((_, index) => !matchedRemote.has(index));

  const combined: Array<NoteSideHunk<"local" | "remote">> = [
    ...remainingLocal.map((hunk) => ({ ...hunk, side: "local" as const })),
    ...remainingRemote.map((hunk) => ({ ...hunk, side: "remote" as const })),
  ];
  const rawGroups: Array<RawGroup<"local" | "remote"> | { readonly same: SamePair }> = [
    ...groupNoteDiffHunks(combined),
    ...samePairs.map((pair) => ({ same: pair })),
  ];
  rawGroups.sort((left, right) => {
    const leftStart = "same" in left ? left.same.local.start : left.start;
    const leftEnd = "same" in left ? left.same.local.end : left.end;
    const rightStart = "same" in right ? right.same.local.start : right.start;
    const rightEnd = "same" in right ? right.same.local.end : right.end;
    return leftStart - rightStart || leftEnd - rightEnd;
  });

  const groups: NoteConflictGroup[] = rawGroups.map((raw, index) => {
    const ordinal = index + 1;
    if ("same" in raw) {
      const { local, remote } = raw.same;
      const baseStart = local.start;
      const baseEnd = local.end;
      const base = snippetFromRange(baseLines, baseStart, baseEnd);
      const localSnippet = snippetFromRange(localLines, local.targetStart, local.targetEnd);
      const remoteSnippet = snippetFromRange(remoteLines, remote.targetStart, remote.targetEnd);
      return {
        id: `same-${ordinal}`,
        kind: "same",
        base,
        local: localSnippet,
        remote: remoteSnippet,
        localChanged: true,
        remoteChanged: true,
      };
    }
    const sides = new Set(raw.hunks.map((hunk) => hunk.side));
    const kind: NoteConflictGroupKind = sides.size > 1
      ? "conflict"
      : sides.has("local") ? "local-only" : "remote-only";
    const prefix = kind === "conflict" ? "conflict" : kind === "local-only" ? "local" : "remote";
    const baseStart = raw.start;
    const baseEnd = raw.end;
    const base = snippetFromRange(baseLines, baseStart, baseEnd);
    const local = sideSnippet({
      baseStart,
      baseEnd,
      variantLines: localLines,
      sideHunks: localHunks,
      groupHunks: raw.hunks,
      side: "local",
    });
    const remote = sideSnippet({
      baseStart,
      baseEnd,
      variantLines: remoteLines,
      sideHunks: remoteHunks,
      groupHunks: raw.hunks,
      side: "remote",
    });
    return {
      id: `${prefix}-${ordinal}`,
      kind,
      base,
      local,
      remote,
      localChanged: kind !== "remote-only",
      remoteChanged: kind !== "local-only",
    };
  });

  const localAnnotations: NoteDiffAnnotation[] = [];
  const remoteAnnotations: NoteDiffAnnotation[] = [];
  const baseAnnotations: NoteDiffAnnotation[] = [];
  for (const group of groups) {
    if (group.kind === "same") continue;
    const localAnnotation = annotationFor(group, group.local);
    if (localAnnotation && group.localChanged) localAnnotations.push(localAnnotation);
    const remoteAnnotation = annotationFor(group, group.remote);
    if (remoteAnnotation && group.remoteChanged) remoteAnnotations.push(remoteAnnotation);
    const baseAnnotation = annotationFor(group, group.base);
    if (baseAnnotation) baseAnnotations.push({ ...baseAnnotation });
  }

  return {
    hasBase: true,
    base: baseText,
    local: localText,
    remote: remoteText,
    groups,
    localAnnotations: sortAnnotations(localAnnotations),
    remoteAnnotations: sortAnnotations(remoteAnnotations),
    baseAnnotations: sortAnnotations(baseAnnotations),
  };
}

/** Line set for the plain "source / detailed diff" view of each side. */
export interface NoteConflictSourceLine {
  readonly lineNumber: number;
  readonly text: string;
  readonly groupIds: readonly string[];
  readonly kind: NoteDiffMarkKind | null;
}

export function buildConflictSourceLines(
  markdown: string,
  annotations: readonly NoteDiffAnnotation[],
): NoteConflictSourceLine[] {
  const normalized = normalizeNoteDiffText(markdown);
  const lines = normalized === "" ? [] : normalized.split("\n");
  return lines.map((text, index) => {
    const lineNumber = index + 1;
    const hits = annotations.filter((annotation) => (
      annotation.startLine <= lineNumber && lineNumber <= annotation.endLine
    ));
    const kind = hits.some((hit) => hit.kind === "conflict")
      ? "conflict"
      : hits.some((hit) => hit.kind === "local-only")
        ? "local-only"
        : hits.some((hit) => hit.kind === "remote-only")
          ? "remote-only"
          : null;
    return {
      lineNumber,
      text,
      groupIds: [...new Set(hits.map((hit) => hit.groupId))],
      kind,
    };
  });
}

export type NoteConflictSides = Pick<NoteConflictAnalysis, "localAnnotations" | "remoteAnnotations" | "baseAnnotations">;

export function annotationsForSide(
  analysis: NoteConflictSides,
  side: NoteDiffSide,
): readonly NoteDiffAnnotation[] {
  if (side === "local") return analysis.localAnnotations;
  if (side === "remote") return analysis.remoteAnnotations;
  return analysis.baseAnnotations;
}
