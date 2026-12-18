/**
 * Shared line-level diff primitives for note conflict detection.
 *
 * The backend three-way merge and the frontend conflict comparison page must
 * agree on what counts as an overlapping edit. Keeping the hunk diff and the
 * conflict predicate in `@knowledge-world/shared` guarantees both sides apply
 * the same conservative line-granularity semantics.
 */

export interface NoteDiffHunk {
  readonly start: number;
  readonly end: number;
  readonly lines: readonly string[];
}

export interface NoteSideHunk<TSide extends string = string> extends NoteDiffHunk {
  readonly side: TSide;
}

export interface NoteHunkGroup<TSide extends string = string> {
  readonly start: number;
  readonly end: number;
  readonly hunks: readonly NoteSideHunk<TSide>[];
  readonly conflict: boolean;
}

export const NOTE_DIFF_LCS_CELL_LIMIT = 2_000_000;

export function normalizeNoteDiffText(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

export function splitNoteDiffLines(text: string): string[] {
  return text.split("\n");
}

function equalLines(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

export function noteDiffHunksIdentical(left: NoteDiffHunk, right: NoteDiffHunk): boolean {
  return left.start === right.start
    && left.end === right.end
    && equalLines(left.lines, right.lines);
}

/** Conservative conflict predicate shared with the backend merge. */
export function noteDiffHunksConflict(left: NoteSideHunk<string>, right: NoteSideHunk<string>): boolean {
  if (noteDiffHunksIdentical(left, right)) return false;
  const leftEmpty = left.start === left.end;
  const rightEmpty = right.start === right.end;
  if (leftEmpty && rightEmpty) return left.start === right.start;
  if (leftEmpty) return right.start < left.start && left.start < right.end;
  if (rightEmpty) return left.start < right.start && right.start < left.end;
  return Math.max(left.start, right.start) < Math.min(left.end, right.end);
}

export function diffNoteLines(
  base: readonly string[],
  variant: readonly string[],
): NoteDiffHunk[] {
  if (equalLines(base, variant)) return [];
  const baseCount = base.length;
  const variantCount = variant.length;
  if (baseCount * variantCount > NOTE_DIFF_LCS_CELL_LIMIT) {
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

  const hunks: NoteDiffHunk[] = [];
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

export function groupNoteDiffHunks<TSide extends string>(
  hunks: readonly NoteSideHunk<TSide>[],
): NoteHunkGroup<TSide>[] {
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
      const first = hunks[i] as NoteSideHunk<TSide>;
      const second = hunks[j] as NoteSideHunk<TSide>;
      if (first.side !== second.side && noteDiffHunksConflict(first, second)) union(i, j);
    }
  }
  const byRoot = new Map<number, NoteSideHunk<TSide>[]>();
  for (let index = 0; index < hunks.length; index += 1) {
    const root = find(index);
    const list = byRoot.get(root) ?? [];
    list.push(hunks[index] as NoteSideHunk<TSide>);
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

export function applyNoteDiffHunks(base: readonly string[], hunks: readonly NoteDiffHunk[]): string[] {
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
