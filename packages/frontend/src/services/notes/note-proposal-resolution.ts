import type { NoteMergeResolution, NoteProposalConflict } from "@knowledge-world/shared";

export type NoteProposalResolutions = Record<string, NoteMergeResolution>;

/** Keep the user's existing per-conflict choices; new conflicts default to keeping current content. */
export function reconcileResolutions(
  conflicts: readonly NoteProposalConflict[],
  previous: NoteProposalResolutions,
): NoteProposalResolutions {
  const next: NoteProposalResolutions = {};
  for (const conflict of conflicts) {
    next[conflict.id] = previous[conflict.id] ?? { choice: "keep_current" };
  }
  return next;
}
