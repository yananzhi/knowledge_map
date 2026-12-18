import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyNoteDiffHunks,
  diffNoteLines,
  groupNoteDiffHunks,
  normalizeNoteDiffText,
  noteDiffHunksConflict,
  noteDiffHunksIdentical,
  splitNoteDiffLines,
  type NoteSideHunk,
} from "./note-diff.js";

describe("shared note line diff primitives", () => {
  it("normalizes CRLF/CR line endings and splits lines", () => {
    assert.equal(normalizeNoteDiffText("a\r\nb\rc"), "a\nb\nc");
    assert.deepEqual(splitNoteDiffLines("a\nb"), ["a", "b"]);
    assert.deepEqual(splitNoteDiffLines(""), [""]);
  });

  it("diffNoteLines reports independent replacements and insertions", () => {
    assert.deepEqual(diffNoteLines(["A", "B", "C"], ["A", "B2", "C"]), [
      { start: 1, end: 2, lines: ["B2"] },
    ]);
    assert.deepEqual(diffNoteLines(["A", "B"], ["A", "X", "B"]), [
      { start: 1, end: 1, lines: ["X"] },
    ]);
    // Pure deletion: empty replacement.
    assert.deepEqual(diffNoteLines(["A", "B", "C"], ["A", "C"]), [
      { start: 1, end: 2, lines: [] },
    ]);
    assert.deepEqual(diffNoteLines(["A"], ["A"]), []);
  });

  it("keeps hunk conflict semantics identical to the backend merge", () => {
    const hunk = (start: number, end: number, lines: string[], side = "local"): NoteSideHunk => ({
      start, end, lines, side,
    });
    // Identical hunks are not conflicts.
    assert.equal(noteDiffHunksIdentical(hunk(1, 2, ["x"]), hunk(1, 2, ["x"], "remote")), true);
    assert.equal(noteDiffHunksConflict(hunk(1, 2, ["x"]), hunk(1, 2, ["x"], "remote")), false);

    // Two insertions conflict only at the same point.
    assert.equal(noteDiffHunksConflict(hunk(1, 1, ["x"]), hunk(1, 1, ["y"], "remote")), true);
    assert.equal(noteDiffHunksConflict(hunk(1, 1, ["x"]), hunk(2, 2, ["y"], "remote")), false);

    // Insertion strictly inside a replacement conflicts; boundary insertion does not.
    assert.equal(noteDiffHunksConflict(hunk(2, 2, ["x"]), hunk(1, 4, ["y"], "remote")), true);
    assert.equal(noteDiffHunksConflict(hunk(1, 1, ["x"]), hunk(1, 4, ["y"], "remote")), false);
    assert.equal(noteDiffHunksConflict(hunk(4, 4, ["x"]), hunk(1, 4, ["y"], "remote")), false);

    // Non-empty ranges conflict when overlapping.
    assert.equal(noteDiffHunksConflict(hunk(1, 3, ["x"]), hunk(2, 4, ["y"], "remote")), true);
    assert.equal(noteDiffHunksConflict(hunk(1, 2, ["x"]), hunk(2, 3, ["y"], "remote")), false);

    // Deletion vs replacement overlap.
    assert.equal(noteDiffHunksConflict(hunk(2, 4, []), hunk(3, 5, ["y"], "remote")), true);
  });

  it("groups conflicting cross-side hunks with union-find and computes the base span", () => {
    const hunks: NoteSideHunk<"local" | "remote">[] = [
      { start: 2, end: 4, lines: ["L"], side: "local" },
      { start: 2, end: 3, lines: ["R"], side: "remote" },
      { start: 8, end: 9, lines: ["L2"], side: "local" },
      // Insertion strictly inside [2, 4): conflicts with the overlapping edits.
      { start: 3, end: 3, lines: ["Rins"], side: "remote" },
    ];
    const groups = groupNoteDiffHunks(hunks);
    assert.equal(groups.length, 2);
    assert.deepEqual(groups[0], {
      start: 2,
      end: 4,
      hunks: [hunks[0], hunks[1], hunks[3]],
      conflict: true,
    });
    assert.deepEqual(groups[1], {
      start: 8,
      end: 9,
      hunks: [hunks[2]],
      conflict: false,
    });
  });

  it("applies hunks over a base line array", () => {
    assert.deepEqual(
      applyNoteDiffHunks(["A", "B", "C"], [
        { start: 1, end: 2, lines: ["B2", "B3"] },
        { start: 3, end: 3, lines: ["D"] },
      ]),
      ["A", "B2", "B3", "C", "D"],
    );
  });

  it("falls back to prefix/suffix replacement for very large documents", () => {
    // Exceed the 2M cell LCS table limit: 1500 x 1500 = 2.25M.
    const base = Array.from({ length: 1500 }, (_, index) => `line-${index}`);
    const variant = [...base];
    variant[750] = "changed";
    const hunks = diffNoteLines(base, variant);
    assert.deepEqual(hunks, [{ start: 750, end: 751, lines: ["changed"] }]);
  });
});
