import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  NoteAssetSchema,
  NoteCreateRequestSchema,
  NoteCreateResultSchema,
  NoteErrorSchema,
  NoteHistoryEntrySchema,
  NoteImageCancelRequestSchema,
  NoteOperationSchema,
  NoteChatTargetSchema,
  NoteProposalApplyRequestSchema,
  NoteProposalApplyResultSchema,
  NoteProposalConflictSchema,
  NoteProposalSchema,
  NoteSaveRequestSchema,
  NoteSaveVersionRequestSchema,
  NoteSaveVersionResultSchema,
  NoteSnapshotSchema,
  NoteSummaryFromMessageRequestSchema,
  NoteSummaryResultSchema,
  NoteTargetSchema,
} from "./notes.js";

const uid = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";
const requestId = "2395c62f-645b-45cd-9f3e-f82d79dd2262";

void describe("Markdown note shared contracts", () => {
  void it("accepts a scoped note target and rejects invalid identity", () => {
    assert.equal(NoteTargetSchema.safeParse({ userId: "user-a", mapId: "map-math", nodeId: "area-notes", noteUid: uid }).success, true);
    assert.equal(NoteTargetSchema.safeParse({ userId: "user-a", mapId: "map-math", nodeId: "area-notes", noteUid: "bad" }).success, false);
    assert.equal(NoteTargetSchema.safeParse({ userId: "user-a", mapId: "map-math", nodeId: "area-notes", noteUid: uid, markdown: "hidden" }).success, false);
    assert.equal(NoteTargetSchema.safeParse({ userId: "user-a", mapId: null, nodeId: "area-notes", noteUid: uid }).success, true);
  });

  void it("validates create response as one typed node and snapshot", () => {
    const snapshot = { nodeId: "area-notes", noteUid: uid, label: "Notes", revision: "r1", markdown: "", assets: [], canWrite: true, linkSourceId: null, savedAt: null, history: { available: false, lastCommit: null, pending: true } };
    assert.equal(NoteCreateResultSchema.safeParse({ nodeId: "area-notes", noteUid: uid, label: "Notes", snapshot }).success, true);
  });

  void it("keeps older read responses usable while defaulting empty assets and read-only state", () => {
    const snapshot = NoteSnapshotSchema.parse({
      nodeId: "area-notes", noteUid: uid, label: "?????", revision: "r0", markdown: "",
    });
    assert.deepEqual(snapshot.assets, []);
    assert.equal(snapshot.canWrite, false);
    assert.equal(snapshot.history.available, false);
    assert.equal(snapshot.markdown, "");
  });

  void it("validates strict write/create contracts and note asset paths", () => {
    assert.equal(NoteCreateRequestSchema.safeParse({ parentId: "triangle", label: "???", requestId }).success, true);
    assert.equal(NoteCreateRequestSchema.safeParse({ parentId: "triangle", label: "  ", requestId }).success, false);
    assert.equal(NoteSaveRequestSchema.safeParse({ requestId, noteUid: uid, baseRevision: "r0", markdown: "" }).success, true);
    assert.equal(NoteSaveRequestSchema.safeParse({ requestId, noteUid: uid, baseRevision: "r0", markdown: "", channel: "ai" }).success, false);
    assert.equal(NoteSaveVersionRequestSchema.safeParse({ requestId, noteUid: uid, baseRevision: "r0" }).success, true);
    assert.equal(NoteSaveVersionRequestSchema.safeParse({ requestId, noteUid: uid, baseRevision: "r0", message: "x".repeat(121) }).success, false);
    assert.equal(NoteImageCancelRequestSchema.safeParse({ noteUid: uid }).success, false);
    assert.equal(NoteImageCancelRequestSchema.safeParse({ requestId, noteUid: uid }).success, true);
    assert.equal(NoteAssetSchema.safeParse({
      path: `./assets/${"a".repeat(64)}.png`, sha256: "a".repeat(64), mediaType: "image/png", byteLength: 10,
    }).success, true);
    assert.equal(NoteAssetSchema.safeParse({
      path: "../../outside.png", sha256: "a".repeat(64), mediaType: "image/png", byteLength: 10,
    }).success, false);
  });

  void it("parses history, operation, proposal, and structured error records", () => {
    assert.equal(NoteHistoryEntrySchema.safeParse({
      commit: "c1", parentCommit: null, source: "manual", time: "2026-12-15T08:00:00.000Z",
      summary: "????", requestId, canRestore: true,
    }).success, true);
    assert.equal(NoteOperationSchema.safeParse({ requestId, status: "applied", revision: "r1", commit: "c1" }).success, true);
    assert.equal(NoteSaveVersionResultSchema.safeParse({ entry: { commit: "c1", parentCommit: null, source: "manual", time: "2026-12-15T08:00:00.000Z", summary: "version", requestId, canRestore: true }, existing: false }).success, true);
    assert.equal(NoteProposalSchema.safeParse({
      proposalId: uid, kind: "change", status: "ready", baseRevision: "r0", changeCount: 1,
      createdAt: "2026-12-15T08:00:00.000Z", privatePrompt: "not part of response",
    }).success, true);
    assert.equal(NoteProposalSchema.safeParse({
      proposalId: uid, kind: "create", status: "pending", baseRevision: null, changeCount: 1,
      createdAt: "2026-12-15T08:00:00.000Z", title: "新笔记", parentId: "root", parentLabel: "知识地图",
    }).success, true);
    assert.equal(NoteErrorSchema.safeParse({ code: "NOTE_CONFLICT", requestId, currentRevision: "r1", message: "conflict" }).success, true);
    assert.equal(NoteErrorSchema.safeParse({ code: "DUPLICATE_LABEL", suggestedLabel: "Notes (2)", message: "duplicate" }).success, true);
  });

  void it("validates summarize-message requests and results", () => {
    const snapshot = {
      nodeId: "area-notes", noteUid: uid, label: "Notes", revision: "r1", markdown: "Base",
      assets: [], canWrite: true, linkSourceId: null, savedAt: null,
      history: { available: false, lastCommit: null, pending: true },
    };
    const request = {
      requestId,
      sessionId: "s1",
      answerId: "a1",
      mode: "memory",
      target: { kind: "existing", nodeId: "area-notes", noteUid: uid, baseRevision: "r1" },
    };
    assert.equal(NoteSummaryFromMessageRequestSchema.safeParse(request).success, true);
    assert.equal(NoteSummaryFromMessageRequestSchema.safeParse({ ...request, mode: "short" }).success, false);
    assert.equal(NoteSummaryFromMessageRequestSchema.safeParse({ ...request, target: { ...request.target, baseRevision: "" } }).success, false);
    assert.equal(NoteSummaryResultSchema.safeParse({
      mode: "detailed", markdown: "## 总结", revision: "r2", commit: "c1", snapshot: { ...snapshot, revision: "r2" },
    }).success, true);
  });

  void it("validates a temporary chat note target and proposal apply contracts", () => {
    assert.equal(NoteChatTargetSchema.safeParse({
      kind: "existing", nodeId: "area-notes", noteUid: uid, revision: "r0",
      source: "selection", intent: "replace-selection", readOnly: false,
      selection: { from: 11, to: 14 },
      requestId,
    }).success, true);
    assert.equal(NoteChatTargetSchema.safeParse({
      kind: "existing", nodeId: "area-notes", noteUid: uid, revision: "r0",
      source: "selection", intent: "replace-selection", readOnly: false,
      selection: { from: 14, to: 11 },
      requestId,
    }).success, false);
    assert.equal(NoteChatTargetSchema.safeParse({
      kind: "existing", nodeId: "area-notes", noteUid: uid, revision: "r0",
      source: "selection", intent: "replace-selection", readOnly: false, userId: "attacker",
      requestId,
    }).success, false);
    assert.equal(NoteChatTargetSchema.safeParse({
      kind: "existing", nodeId: "area-notes", noteUid: uid, revision: "r0",
      source: "selection", intent: "replace-selection", readOnly: false,
    }).success, false);
    assert.equal(NoteProposalApplyRequestSchema.safeParse({
      requestId, noteUid: uid, baseRevision: "r1",
      resolutions: { "conflict-1": { choice: "take_proposal" } },
    }).success, true);
    assert.equal(NoteProposalApplyRequestSchema.safeParse({ requestId }).success, true);
    assert.equal(NoteProposalApplyRequestSchema.safeParse({
      requestId, noteUid: uid, baseRevision: "r1", channel: "ai",
    }).success, false);
    const conflict = {
      id: "conflict-1", from: 11, to: 14, startLine: 1, endLine: 2,
      base: "底乘高", current: "底 user", proposed: "底 ai",
    };
    assert.equal(NoteProposalConflictSchema.safeParse(conflict).success, true);
    assert.equal(NoteProposalSchema.safeParse({
      proposalId: uid, kind: "change", status: "needs_review", baseRevision: "r0", changeCount: 1,
      createdAt: "2026-12-15T08:00:00.000Z", conflicts: [conflict],
      previewToken: "sha256:x", previewRevision: "r1",
    }).success, true);
    assert.equal(NoteProposalApplyResultSchema.safeParse({
      status: "needs_review", proposalId: uid, currentRevision: "r1", previewToken: "sha256:x", conflicts: [conflict],
    }).success, true);
    assert.equal(NoteProposalApplyResultSchema.safeParse({
      status: "applied", proposalId: uid, requestId, revision: "r2", commit: "c2", beforeCommit: "c1", changeCount: 1, existing: false,
    }).success, true);
    assert.equal(NoteProposalApplyResultSchema.safeParse({
      status: "applied", proposalId: uid, requestId, revision: "r2", commit: "c2", beforeCommit: null, changeCount: 1, existing: false,
      nodeId: "new-note", noteUid: uid,
    }).success, true);
  });
});
