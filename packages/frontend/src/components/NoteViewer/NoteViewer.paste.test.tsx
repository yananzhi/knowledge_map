import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import type { NoteScope, NoteSnapshot } from "@knowledge-world/shared";
import type { NoteEditorViewProps } from "./editor/NoteEditorView.js";
import { resetActiveNoteChatProviders } from "../../services/notes/note-chat-context.js";
import { NoteViewer } from "./NoteViewer.js";

const mocks = vi.hoisted(() => ({
  apiReadNote: vi.fn(),
  apiReadNoteAsset: vi.fn(),
  apiReadNoteRevision: vi.fn(),
  apiSaveNote: vi.fn(),
  apiStageNoteImage: vi.fn(),
  apiCancelNoteImage: vi.fn(),
  readNoteDraft: vi.fn(),
  listNoteDraftsForNote: vi.fn(),
  writeNoteDraft: vi.fn(),
  deleteNoteDraft: vi.fn(),
}));

vi.mock("../../services/api/index.js", () => ({
  apiReadNote: mocks.apiReadNote,
  apiReadNoteAsset: mocks.apiReadNoteAsset,
  apiReadNoteRevision: mocks.apiReadNoteRevision,
  apiSaveNote: mocks.apiSaveNote,
  NoteApiError: class NoteApiError extends Error {
    constructor(readonly status: number, readonly code: string | null, message: string) {
      super(message);
    }
  },
}));

vi.mock("../../services/api/notes.js", () => ({
  apiStageNoteImage: mocks.apiStageNoteImage,
  apiCancelNoteImage: mocks.apiCancelNoteImage,
}));

vi.mock("../../services/notes/draft-store.js", () => ({
  deleteNoteDraft: mocks.deleteNoteDraft,
  listNoteDraftsForNote: mocks.listNoteDraftsForNote,
  noteDraftKey: (identity: { tabId?: string; editorInstanceId?: string }) =>
    `draft:${identity.tabId ?? ""}:${identity.editorInstanceId ?? ""}`,
  readNoteDraft: mocks.readNoteDraft,
  writeNoteDraft: mocks.writeNoteDraft,
}));

vi.mock("./NoteHistoryPanel.js", () => ({
  NoteHistoryPanel: () => null,
}));

vi.mock("./editor/NoteEditorView.js", () => ({
  NoteEditorView: (props: NoteEditorViewProps) => React.createElement(
    "button",
    {
      type: "button",
      "data-testid": "paste-image",
      onClick: async () => {
        const file = new File([new Uint8Array([1, 2, 3])], "clip.png", { type: "image/png" });
        const images = await props.onPasteImages?.([file]);
        if (!images || images.length === 0) return;
        props.onMarkdownChange?.({
          status: "ready",
          markdown: images.map((image) => `![${image.name}](${image.path})`).join("\n"),
          changedSliceIds: ["paste"],
        });
      },
    },
    "Paste image",
  ),
}));

const scope: NoteScope = { userId: "user-1", mapId: "map-1" };
const noteUid = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";
const uploadId = "11111111-1111-4111-8111-111111111111";
const assetPath = `./assets/${"a".repeat(64)}.png`;

function snapshot(markdown: string): NoteSnapshot {
  return {
    nodeId: "area-notes",
    noteUid,
    label: "Area notes",
    revision: "R1",
    markdown,
    assets: [],
    canWrite: true,
    linkSourceId: null,
    savedAt: "2026-12-16T00:00:00.000Z",
    history: { available: false, lastCommit: null, pending: true },
  };
}

beforeEach(() => {
  mocks.apiReadNote.mockReset().mockResolvedValue(snapshot("start\n"));
  mocks.apiReadNoteAsset.mockReset();
  mocks.apiReadNoteRevision.mockReset().mockResolvedValue({
    nodeId: "area-notes",
    noteUid,
    revision: "R1",
    changedAt: "2026-12-16T00:00:00.000Z",
    history: { available: false, lastCommit: null, pending: false },
  });
  mocks.apiSaveNote.mockReset().mockImplementation((_scope, _nodeId, payload: { markdown: string }) =>
    Promise.resolve({ snapshot: snapshot(payload.markdown) }));
  mocks.apiStageNoteImage.mockReset();
  mocks.apiCancelNoteImage.mockReset().mockResolvedValue(undefined);
  mocks.readNoteDraft.mockReset().mockResolvedValue(null);
  mocks.listNoteDraftsForNote.mockReset().mockResolvedValue([]);
  mocks.writeNoteDraft.mockReset().mockResolvedValue(true);
  mocks.deleteNoteDraft.mockReset().mockResolvedValue(undefined);
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => {
  resetActiveNoteChatProviders();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("NoteViewer clipboard image paste", () => {
  it.each(["secure context", "HTTP LAN"])("uploads pasted images and publishes their upload ids with the next save over %s", async (context) => {
    if (context === "HTTP LAN") {
      vi.stubGlobal("crypto", {
        getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto),
      });
    }
    mocks.apiStageNoteImage.mockResolvedValue({
      uploadId,
      path: assetPath,
      sha256: "a".repeat(64),
      byteLength: 3,
    });
    render(<NoteViewer scope={scope} nodeId="area-notes" noteUid={noteUid} tabId="paste-tab" />);

    await waitFor(() => expect(screen.getByTestId("paste-image")).toBeInTheDocument());
    await act(async () => {
      screen.getByTestId("paste-image").click();
    });

    await waitFor(() => {
      expect(mocks.apiSaveNote).toHaveBeenCalled();
    });
    const payload = mocks.apiSaveNote.mock.calls[0]?.[2] as {
      markdown: string;
      uploadIds: string[];
    };
    expect(payload.markdown).toContain(assetPath);
    expect(payload.uploadIds).toEqual([uploadId]);
    expect(mocks.apiStageNoteImage).toHaveBeenCalledTimes(1);
    expect(mocks.apiStageNoteImage).toHaveBeenCalledWith(scope, "area-notes", expect.objectContaining({
      requestId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
      fileName: "clip.png",
      mediaType: "image/png",
      base64: "AQID",
    }));
    expect(mocks.apiCancelNoteImage).not.toHaveBeenCalled();
  });

  it("shows a notice when the pasted image fails to upload", async () => {
    mocks.apiStageNoteImage.mockRejectedValue(new Error("stage failed"));
    render(<NoteViewer scope={scope} nodeId="area-notes" noteUid={noteUid} tabId="paste-fail-tab" />);

    await waitFor(() => expect(screen.getByTestId("paste-image")).toBeInTheDocument());
    await act(async () => {
      screen.getByTestId("paste-image").click();
    });

    await waitFor(() => {
      expect(screen.getByText(/图片粘贴失败：stage failed/)).toBeInTheDocument();
    });
    expect(mocks.apiSaveNote).not.toHaveBeenCalled();
  });
});
