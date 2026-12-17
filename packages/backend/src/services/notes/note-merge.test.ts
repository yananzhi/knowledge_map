import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mergeNoteMarkdown, type NoteMergeConflict, type NoteMergeResult } from "./note-merge.js";

function clean(result: NoteMergeResult): string {
  assert.equal(result.status, "clean", JSON.stringify(result));
  return result.status === "clean" ? result.markdown : "";
}

function conflicts(result: NoteMergeResult): readonly NoteMergeConflict[] {
  assert.equal(result.status, "needs_review", JSON.stringify(result));
  return result.status === "needs_review" ? result.conflicts : [];
}

describe("three-way Markdown merge", () => {
  it("merges independent line edits from the user and the AI proposal", () => {
    const base = "## 公式\n\nA\n\nB\n\nC\n";
    const current = "## 公式\n\nA\n\nB2\n\nC\n";
    const proposed = "## 公式\n\nA2\n\nB\n\nC\n";
    assert.equal(
      clean(mergeNoteMarkdown({ base, current, proposed })),
      "## 公式\n\nA2\n\nB2\n\nC\n",
    );
  });

  it("reports an overlapping edit as one conflict with LF offsets and never guesses", () => {
    const base = "A\nB\nC\n";
    const current = "A\nB user\nC\n";
    const proposed = "A\nB ai\nC\n";
    const result = mergeNoteMarkdown({ base, current, proposed });
    const found = conflicts(result);
    assert.equal(found.length, 1);
    assert.deepEqual(found[0], {
      id: "conflict-1",
      from: 2,
      to: 4,
      startLine: 1,
      endLine: 2,
      base: "B",
      current: "B user",
      proposed: "B ai",
    });
  });

  it("resolves conflicts explicitly with keep_current, take_proposal, keep_both, or manual text", () => {
    const base = "A\nB\nC\n";
    const current = "A\nB user\nC\n";
    const proposed = "A\nB ai\nC\n";
    const id = "conflict-1";
    assert.equal(clean(mergeNoteMarkdown({ base, current, proposed, resolutions: { [id]: { choice: "keep_current" } } })), current);
    assert.equal(clean(mergeNoteMarkdown({ base, current, proposed, resolutions: { [id]: { choice: "take_proposal" } } })), proposed);
    assert.equal(
      clean(mergeNoteMarkdown({ base, current, proposed, resolutions: { [id]: { choice: "keep_both" } } })),
      "A\nB user\n\nB ai\nC\n",
    );
    assert.equal(
      clean(mergeNoteMarkdown({ base, current, proposed, resolutions: { [id]: { choice: "manual", markdown: "B merged" } } })),
      "A\nB merged\nC\n",
    );
  });

  it("stays in review when a manual resolution has no text or a conflict has no choice", () => {
    const base = "A\nB\nC\n";
    const current = "A\nB user\nC\n";
    const proposed = "A\nB ai\nC\n";
    assert.equal(
      conflicts(mergeNoteMarkdown({ base, current, proposed, resolutions: { "conflict-1": { choice: "manual" } } })).length,
      1,
    );
    assert.equal(
      clean(mergeNoteMarkdown({ base, current, proposed, resolutions: { "conflict-1": { choice: "keep_current" } } })),
      current,
    );
    // A resolution for a different conflict id does not count.
    assert.equal(
      conflicts(mergeNoteMarkdown({ base, current, proposed, resolutions: { "conflict-9": { choice: "keep_current" } } })).length,
      1,
    );
  });

  it("merges insertions at different lines but conflicts on different insertions at the same point", () => {
    assert.equal(
      clean(mergeNoteMarkdown({ base: "A\nB\n", current: "A\nX\nB\n", proposed: "A\nB\nY\n" })),
      "A\nX\nB\nY\n",
    );
    const found = conflicts(mergeNoteMarkdown({ base: "A\nB\n", current: "A\nX\nB\n", proposed: "A\nZ\nB\n" }));
    assert.equal(found.length, 1);
    assert.equal(found[0]?.current, "X");
    assert.equal(found[0]?.proposed, "Z");
  });

  it("treats an identical change on both sides as already merged", () => {
    const base = "one\ntwo\n";
    const changed = "one\nTWO\n";
    assert.equal(clean(mergeNoteMarkdown({ base, current: changed, proposed: changed })), changed);
    assert.equal(clean(mergeNoteMarkdown({ base, current: base, proposed: base })), base);
  });

  it("preserves an empty line in a conflict segment", () => {
    const base = "A\n\nC\n";
    const current = "A\n\nC user\n";
    const proposed = "A\n\nC ai\n";
    const found = conflicts(mergeNoteMarkdown({ base, current, proposed }));
    assert.equal(found.length, 1);
    assert.equal(found[0]?.endLine, 3);
  });

  it("normalizes CRLF inputs to LF and handles an empty base/current", () => {
    assert.equal(
      clean(mergeNoteMarkdown({ base: "A\r\nB\r\n", current: "A\r\nB user\r\n", proposed: "A2\r\nB\r\n" })),
      "A2\nB user\n",
    );
    assert.equal(clean(mergeNoteMarkdown({ base: "", current: "", proposed: "hello\n" })), "hello\n");
    assert.equal(clean(mergeNoteMarkdown({ base: "", current: "", proposed: "" })), "");
  });
});
