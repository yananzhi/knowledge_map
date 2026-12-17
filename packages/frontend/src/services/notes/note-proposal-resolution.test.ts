import { describe, expect, it } from "vitest";
import type { NoteProposalConflict } from "@knowledge-world/shared";
import { reconcileResolutions } from "./note-proposal-resolution.js";

function conflict(id: string): NoteProposalConflict {
  return {
    id,
    from: 0,
    to: 1,
    startLine: 0,
    endLine: 1,
    base: "base",
    current: "current",
    proposed: "proposed",
  };
}

describe("reconcileResolutions", () => {
  it("defaults new conflicts to keep_current", () => {
    expect(reconcileResolutions([conflict("c1")], {})).toEqual({
      c1: { choice: "keep_current" },
    });
  });

  it("preserves existing choices and drops resolutions for removed conflicts", () => {
    expect(reconcileResolutions([conflict("c1")], {
      c1: { choice: "manual", markdown: "merged" },
      removed: { choice: "take_proposal" },
    })).toEqual({
      c1: { choice: "manual", markdown: "merged" },
    });
  });
});
