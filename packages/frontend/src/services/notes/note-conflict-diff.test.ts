import { describe, expect, it } from "vitest";
import { analyzeNoteConflict } from "./note-conflict-diff.js";

describe("three-way note conflict analysis", () => {
  it("classifies independent edits as local-only and remote-only without conflicts", () => {
    const analysis = analyzeNoteConflict({
      base: "L1\nL2\nL3\nL4",
      local: "L1-local\nL2\nL3\nL4",
      remote: "L1\nL2\nL3\nL4-remote",
    });
    expect(analysis.hasBase).toBe(true);
    expect(analysis.groups.map((group) => group.kind)).toEqual(["local-only", "remote-only"]);
    const [localGroup, remoteGroup] = analysis.groups;
    expect(localGroup?.id).toBe("local-1");
    expect(localGroup?.base).toEqual({ startLine: 1, endLine: 1, markdown: "L1" });
    expect(localGroup?.local).toEqual({ startLine: 1, endLine: 1, markdown: "L1-local" });
    expect(localGroup?.localChanged).toBe(true);
    expect(localGroup?.remoteChanged).toBe(false);
    expect(remoteGroup?.id).toBe("remote-2");
    expect(remoteGroup?.remote).toEqual({ startLine: 4, endLine: 4, markdown: "L4-remote" });
    expect(analysis.localAnnotations).toEqual([
      { groupId: "local-1", kind: "local-only", startLine: 1, endLine: 1 },
    ]);
    expect(analysis.remoteAnnotations).toEqual([
      { groupId: "remote-2", kind: "remote-only", startLine: 4, endLine: 4 },
    ]);
    expect(analysis.baseAnnotations.map((item) => item.startLine)).toEqual([1, 4]);
  });

  it("reports an overlapping replacement as one conflict with snippets and line ranges", () => {
    const analysis = analyzeNoteConflict({
      base: "A\nB\nC\n",
      local: "A\nB-local\nC\n",
      remote: "A\nB-remote\nC\n",
    });
    expect(analysis.groups).toHaveLength(1);
    const [group] = analysis.groups;
    expect(group).toMatchObject({
      id: "conflict-1",
      kind: "conflict",
      base: { startLine: 2, endLine: 2, markdown: "B" },
      local: { startLine: 2, endLine: 2, markdown: "B-local" },
      remote: { startLine: 2, endLine: 2, markdown: "B-remote" },
      localChanged: true,
      remoteChanged: true,
    });
    expect(analysis.localAnnotations).toEqual([
      { groupId: "conflict-1", kind: "conflict", startLine: 2, endLine: 2 },
    ]);
    expect(analysis.remoteAnnotations).toEqual([
      { groupId: "conflict-1", kind: "conflict", startLine: 2, endLine: 2 },
    ]);
    expect(analysis.baseAnnotations).toEqual([
      { groupId: "conflict-1", kind: "conflict", startLine: 2, endLine: 2 },
    ]);
  });

  it("marks identical edits as same and does not highlight them", () => {
    const analysis = analyzeNoteConflict({
      base: "one\ntwo\n",
      local: "one\nTWO\n",
      remote: "one\nTWO\n",
    });
    expect(analysis.groups).toHaveLength(1);
    expect(analysis.groups[0]).toMatchObject({ kind: "same", localChanged: true, remoteChanged: true });
    expect(analysis.localAnnotations).toEqual([]);
    expect(analysis.remoteAnnotations).toEqual([]);
    expect(analysis.baseAnnotations).toEqual([]);
  });

  it("conflicts on same-point insertions and inside replacements, but not boundary insertions", () => {
    const samePoint = analyzeNoteConflict({
      base: "A\nB\n",
      local: "A\nX\nB\n",
      remote: "A\nZ\nB\n",
    });
    expect(samePoint.groups.map((group) => group.kind)).toEqual(["conflict"]);

    // Insertion strictly inside the remote replacement [B, C) conflicts.
    const inside = analyzeNoteConflict({
      base: "A\nB\nC\n",
      local: "A\nB\nX\nC\n",
      remote: "A\nB2\nC2\n",
    });
    expect(inside.groups.map((group) => group.kind)).toEqual(["conflict"]);

    // Insertion at the start boundary of the remote replacement does not conflict.
    const boundary = analyzeNoteConflict({
      base: "A\nB\nC\n",
      local: "A\nX\nB\nC\n",
      remote: "A\nB2\nC\n",
    });
    expect(boundary.groups.map((group) => group.kind)).toEqual(["local-only", "remote-only"]);
    expect(boundary.groups.some((group) => group.kind === "conflict")).toBe(false);
  });

  it("conflicts deletion vs replacement and exposes an empty local range for pure deletion", () => {
    const analysis = analyzeNoteConflict({
      base: "A\nB\nC",
      local: "A\nC",
      remote: "A\nB-remote\nC",
    });
    expect(analysis.groups).toHaveLength(1);
    const [group] = analysis.groups;
    expect(group?.kind).toBe("conflict");
    expect(group?.base).toEqual({ startLine: 2, endLine: 2, markdown: "B" });
    expect(group?.local).toEqual({ startLine: 2, endLine: 1, markdown: "" });
    expect(group?.remote).toEqual({ startLine: 2, endLine: 2, markdown: "B-remote" });
    expect(analysis.localAnnotations).toEqual([]);
    expect(analysis.remoteAnnotations).toHaveLength(1);
  });

  it("maps local and remote line ranges through earlier insertions", () => {
    const analysis = analyzeNoteConflict({
      base: "L1\nL2\nL3\nL4\nL5",
      local: "L1\nins\nL2\nL3\nL4\nL5-local",
      remote: "L1\nL2\nL3\nL4\nL5-remote",
    });
    const insertion = analysis.groups.find((group) => group.kind === "local-only");
    const conflict = analysis.groups.find((group) => group.kind === "conflict");
    expect(insertion?.local).toEqual({ startLine: 2, endLine: 2, markdown: "ins" });
    expect(insertion?.base).toEqual({ startLine: 2, endLine: 1, markdown: "" });
    expect(conflict?.base).toEqual({ startLine: 5, endLine: 5, markdown: "L5" });
    expect(conflict?.local).toEqual({ startLine: 6, endLine: 6, markdown: "L5-local" });
    expect(conflict?.remote).toEqual({ startLine: 5, endLine: 5, markdown: "L5-remote" });
    expect(analysis.localAnnotations).toEqual([
      { groupId: insertion!.id, kind: "local-only", startLine: 2, endLine: 2 },
      { groupId: conflict!.id, kind: "conflict", startLine: 6, endLine: 6 },
    ]);
    expect(analysis.remoteAnnotations).toEqual([
      { groupId: conflict!.id, kind: "conflict", startLine: 5, endLine: 5 },
    ]);
  });

  it("normalizes CRLF and handles empty base documents", () => {
    const crlf = analyzeNoteConflict({
      base: "A\r\nB\r\n",
      local: "A\r\nB-local\r\n",
      remote: "A\r\nB-remote\r\n",
    });
    expect(crlf.base).toBe("A\nB\n");
    expect(crlf.local).toBe("A\nB-local\n");
    expect(crlf.remote).toBe("A\nB-remote\n");
    expect(crlf.groups[0]?.kind).toBe("conflict");

    const empty = analyzeNoteConflict({ base: "", local: "", remote: "hello\n" });
    expect(empty.groups).toHaveLength(1);
    expect(empty.groups[0]).toMatchObject({
      kind: "remote-only",
      base: { startLine: 1, endLine: 0, markdown: "" },
      remote: { startLine: 1, endLine: 2, markdown: "hello\n" },
    });
  });

  it("degrades without base and produces no conflict groups or annotations", () => {
    const analysis = analyzeNoteConflict({
      base: null,
      local: "mine\n",
      remote: "theirs\n",
    });
    expect(analysis.hasBase).toBe(false);
    expect(analysis.groups).toEqual([]);
    expect(analysis.localAnnotations).toEqual([]);
    expect(analysis.remoteAnnotations).toEqual([]);
    expect(analysis.baseAnnotations).toEqual([]);
    expect(analysis.local).toBe("mine\n");
    expect(analysis.remote).toBe("theirs\n");
  });
});
