import { describe, expect, it } from "vitest";
import type { NoteSnapshot, NoteScope } from "@knowledge-world/shared";
import type { Transport } from "../../transport.js";
import {
  apiCreateNote,
  apiCancelNoteImage,
  apiReadNoteAsset,
  apiStageNoteImage,
  apiGetNoteOperation,
  apiGetNoteProposal,
  apiApplyNoteProposal,
  apiDismissNoteProposal,
  apiSummarizeNoteFromMessage,
  apiReadNote,
  apiReadNoteRevision,
  apiSaveNote,
  NoteApiError,
} from "./notes.js";

const snapshot: NoteSnapshot = {
  nodeId: "area-notes",
  noteUid: "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced",
  label: "面积笔记",
  revision: "sha256:revision-1",
  markdown: "## 公式\n\n底乘高\n",
  assets: [],
  canWrite: true,
  linkSourceId: null,
  savedAt: "2026-12-15T00:00:00.000Z",
  history: { available: false, lastCommit: null, pending: true },
};

function createTransport(response: unknown, calls: Array<{ channel: string; params: Record<string, unknown> }>): Transport {
  return {
    async request(channel, params) {
      calls.push({ channel, params });
      if (channel === "notes:create") {
        return { nodeId: snapshot.nodeId, noteUid: snapshot.noteUid, label: snapshot.label, snapshot };
      }
      if (channel === "notes:save") {
        return { requestId: params.requestId, changed: true, snapshot: { ...snapshot, markdown: params.markdown as string } };
      }
      if (channel === "notes:stage-image") {
        return { uploadId: params.requestId, path: `./assets/${"a".repeat(64)}.png`, sha256: "a".repeat(64), byteLength: 4 };
      }
      if (channel === "notes:cancel-image") return { ok: true };
      if (channel === "notes:revision") {
        return { nodeId: snapshot.nodeId, noteUid: snapshot.noteUid, revision: snapshot.revision, changedAt: snapshot.savedAt, history: snapshot.history };
      }
      if (channel === "notes:operation") {
        return { requestId: "a86e1d8b-6464-48d6-8b56-b00f74aa7d18", status: "applied", target: { ...scope, nodeId: snapshot.nodeId, noteUid: snapshot.noteUid }, revision: snapshot.revision, commit: null, errorCode: null };
      }
      return response;
    },
    async stream() {},
    async requestBlob(channel, params) {
      calls.push({ channel, params });
      return new Blob(["image"]);
    },
  };
}

const scope: NoteScope = { userId: "e2enotes", mapId: "map-math" };

function readBlobAsText(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("Expected a text result from the note asset Blob"));
    };
    reader.onerror = () => reject(reader.error ?? new Error("Unable to read the note asset Blob"));
    reader.readAsText(blob);
  });
}

describe("notes API contract", () => {
  it("D2 uses immutable explicit map URLs and validates read, revision, create, save, and operation responses", async () => {
    const calls: Array<{ channel: string; params: Record<string, unknown> }> = [];
    const transport = createTransport(snapshot, calls);
    const created = await apiCreateNote(scope, {
      parentId: "triangle", label: "面积笔记", requestId: "a86e1d8b-6464-48d6-8b56-b00f74aa7d18",
    }, transport);
    expect(created.nodeId).toBe("area-notes");
    expect(calls[0]?.params._url).toBe("/api/users/e2enotes/maps/map-math/map/notes");

    const read = await apiReadNote(scope, "area-notes", snapshot.noteUid, transport);
    expect(read.markdown).toContain("底乘高");
    expect(calls[1]?.params._url).toBe(`/api/users/e2enotes/maps/map-math/map/nodes/area-notes/note?expectedNoteUid=${snapshot.noteUid}`);

    const revision = await apiReadNoteRevision(scope, "area-notes", snapshot.noteUid, transport);
    expect(revision.revision).toBe(snapshot.revision);
    expect(calls[2]?.params._url).toContain("/revision?noteUid=");

    const save = await apiSaveNote(scope, "area-notes", {
      requestId: "c05cf879-8e0f-46bc-a2d2-f62f82352d47",
      noteUid: snapshot.noteUid,
      baseRevision: snapshot.revision,
      markdown: "新稿",
      uploadIds: [],
      retainedMissingPaths: [],
    }, transport);
    expect(save.snapshot.markdown).toBe("新稿");
    expect(calls[3]?.params._method).toBe("PUT");

    const operation = await apiGetNoteOperation(scope, "a86e1d8b-6464-48d6-8b56-b00f74aa7d18", transport);
    expect(operation.status).toBe("applied");
  });

  it("D3 stages, cancels, and reads images through the transport binary boundary", async () => {
    const calls: Array<{ channel: string; params: Record<string, unknown> }> = [];
    const transport = createTransport(snapshot, calls);
    const requestId = "a86e1d8b-6464-48d6-8b56-b00f74aa7d18";
    const stage = await apiStageNoteImage(scope, "area-notes", {
      requestId, noteUid: snapshot.noteUid, fileName: "triangle.png", mediaType: "image/png", base64: "iVBORw==",
    }, transport);
    expect(stage.uploadId).toBe(requestId);
    expect(calls[0]?.params._url).toBe(`/api/users/e2enotes/maps/map-math/map/nodes/area-notes/note/uploads`);
    expect(calls[0]?.params._method).toBe("POST");

    await apiCancelNoteImage(scope, "area-notes", stage.uploadId, snapshot.noteUid, "c05cf879-8e0f-46bc-a2d2-f62f82352d47", transport);
    expect(calls[1]?.params._method).toBe("DELETE");

    const image = await apiReadNoteAsset(scope, "area-notes", snapshot.noteUid, `${"a".repeat(64)}.png`, transport);
    expect(await readBlobAsText(image)).toBe("image");
    expect(calls[2]?.channel).toBe("notes:asset");
    expect(calls[2]?.params._url).toContain(`?noteUid=${snapshot.noteUid}`);
  });
  it("D2 keeps the legacy single-map route and maps conflict payloads to a typed API error", async () => {
    const calls: Array<{ channel: string; params: Record<string, unknown> }> = [];
    const transport = createTransport(snapshot, calls);
    await apiReadNote({ userId: "legacy-user", mapId: null }, "area-notes", undefined, transport);
    expect(calls[0]?.params._url).toBe("/api/map/legacy-user/nodes/area-notes/note");

    const broken: Transport = {
      async request() {
        throw new Error('Request failed: 409 {"code":"NOTE_CONFLICT","message":"newer note"}');
      },

      async stream() {},

    };
    await expect(apiReadNote(scope, "area-notes", undefined, broken)).rejects.toMatchObject<Partial<NoteApiError>>({
      status: 409,
      code: "NOTE_CONFLICT",
      message: "newer note",
    });
  });

  it("reads a note proposal status through the scoped proposal endpoint", async () => {
    const proposalId = "a86e1d8b-6464-48d6-8b56-b00f74aa7d18";
    const calls: Array<{ channel: string; params: Record<string, unknown> }> = [];
    const transport = createTransport({
      proposalId,
      kind: "change",
      status: "ready",
      target: { ...scope, nodeId: snapshot.nodeId, noteUid: snapshot.noteUid },
      baseRevision: snapshot.revision,
      changeCount: 2,
      createdAt: "2026-12-15T00:00:00.000Z",
    }, calls);

    const proposal = await apiGetNoteProposal(scope, proposalId, transport);
    expect(proposal.status).toBe("ready");
    expect(calls[0]?.channel).toBe("notes:proposal");
    expect(calls[0]?.params._url).toBe(
      `/api/users/e2enotes/maps/map-math/map/notes/proposals/${proposalId}`,
    );
  });

  it("parses conflict review data from the proposal status", async () => {
    const proposalId = "a86e1d8b-6464-48d6-8b56-b00f74aa7d18";
    const calls: Array<{ channel: string; params: Record<string, unknown> }> = [];
    const conflict = {
      id: "conflict-1",
      from: 0,
      to: 1,
      startLine: 0,
      endLine: 1,
      base: "底乘高",
      current: "底 8 乘高 3",
      proposed: "底 × 高 ÷ 2",
    };
    const transport = createTransport({
      proposalId,
      kind: "change",
      status: "needs_review",
      target: { ...scope, nodeId: snapshot.nodeId, noteUid: snapshot.noteUid },
      baseRevision: snapshot.revision,
      changeCount: 2,
      createdAt: "2026-12-15T00:00:00.000Z",
      previewRevision: "R1",
      previewToken: "sha256:preview",
      conflicts: [conflict],
    }, calls);

    const proposal = await apiGetNoteProposal(scope, proposalId, transport);
    expect(proposal.status).toBe("needs_review");
    expect(proposal.previewRevision).toBe("R1");
    expect(proposal.previewToken).toBe("sha256:preview");
    expect(proposal.conflicts?.[0]?.current).toBe("底 8 乘高 3");
  });

  it("applies a note proposal through the scoped apply endpoint", async () => {
    const proposalId = "a86e1d8b-6464-48d6-8b56-b00f74aa7d18";
    const requestId = "c05cf879-8e0f-46bc-a2d2-f62f82352d47";
    const calls: Array<{ channel: string; params: Record<string, unknown> }> = [];
    const transport = createTransport({
      status: "applied",
      proposalId,
      requestId,
      revision: snapshot.revision,
      commit: "commit-2",
      beforeCommit: null,
      changeCount: 2,
      existing: false,
    }, calls);

    const result = await apiApplyNoteProposal(scope, proposalId, {
      requestId,
      noteUid: snapshot.noteUid,
      baseRevision: snapshot.revision,
    }, transport);
    expect(result.status).toBe("applied");
    expect(calls[0]?.channel).toBe("notes:apply-proposal");
    expect(calls[0]?.params._url).toBe(
      `/api/users/e2enotes/maps/map-math/map/notes/proposals/${proposalId}/apply`,
    );
    expect(calls[0]?.params._method).toBe("POST");
    expect(calls[0]?.params.requestId).toBe(requestId);
  });

  it("dismisses a note proposal through the scoped dismiss endpoint", async () => {
    const proposalId = "a86e1d8b-6464-48d6-8b56-b00f74aa7d18";
    const calls: Array<{ channel: string; params: Record<string, unknown> }> = [];
    const transport = createTransport({
      proposalId,
      kind: "change",
      status: "dismissed",
      target: { ...scope, nodeId: snapshot.nodeId, noteUid: snapshot.noteUid },
      baseRevision: snapshot.revision,
      changeCount: 2,
      createdAt: "2026-12-15T00:00:00.000Z",
      updatedAt: "2026-12-15T00:01:00.000Z",
    }, calls);

    const proposal = await apiDismissNoteProposal(scope, proposalId, transport);
    expect(proposal.status).toBe("dismissed");
    expect(calls[0]?.channel).toBe("notes:dismiss-proposal");
    expect(calls[0]?.params._url).toBe(
      `/api/users/e2enotes/maps/map-math/map/notes/proposals/${proposalId}/dismiss`,
    );
    expect(calls[0]?.params._method).toBe("POST");
  });

  it("summarizes an answer into the note through the explicit map route", async () => {
    const calls: Array<{ channel: string; params: Record<string, unknown> }> = [];
    const requestId = "a86e1d8b-6464-48d6-8b56-b00f74aa7d18";
    const nextSnapshot: NoteSnapshot = {
      ...snapshot,
      revision: "sha256:revision-2",
      markdown: "## 公式\n\n底乘高\n\n## 经典总结\n\n**要点**\n",
    };
    const transport = createTransport({
      mode: "classic",
      markdown: "## 经典总结\n\n**要点**",
      revision: nextSnapshot.revision,
      commit: "commit-2",
      snapshot: nextSnapshot,
    }, calls);
    const result = await apiSummarizeNoteFromMessage(scope, {
      requestId,
      sessionId: "session-1",
      answerId: "answer-1",
      selectedText: "Answer body",
      mode: "classic",
      target: {
        kind: "existing",
        nodeId: "area-notes",
        noteUid: snapshot.noteUid,
        baseRevision: snapshot.revision,
      },
    }, transport);
    expect(result.mode).toBe("classic");
    expect(result.markdown).toBe("## 经典总结\n\n**要点**");
    expect(result.commit).toBe("commit-2");
    expect(calls[0]?.channel).toBe("notes:summarize-message");
    expect(calls[0]?.params._url).toBe(
      "/api/users/e2enotes/maps/map-math/map/notes/summarize-message",
    );
    expect(calls[0]?.params._method).toBe("POST");
    expect(calls[0]?.params).toMatchObject({
      sessionId: "session-1",
      answerId: "answer-1",
      selectedText: "Answer body",
      mode: "classic",
      target: {
        kind: "existing",
        nodeId: "area-notes",
        noteUid: snapshot.noteUid,
        baseRevision: snapshot.revision,
      },
    });
  });
});
