import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import type { NoteScope, NoteSnapshot } from "@knowledge-world/shared";
import { getActiveNoteChatProvider, resetActiveNoteChatProviders } from "../../services/notes/note-chat-context.js";
import { NoteViewer } from "./NoteViewer.js";

const { apiReadNote, apiReadNoteRevision, apiSaveNote } = vi.hoisted(() => ({
  apiReadNote: vi.fn(),
  apiReadNoteRevision: vi.fn(),
  apiSaveNote: vi.fn(),
}));

vi.mock("../../services/api/index.js", () => ({
  apiReadNote,
  apiReadNoteRevision,
  apiSaveNote,
  NoteApiError: class NoteApiError extends Error {
    constructor(readonly status: number, readonly code: string | null, message: string) {
      super(message);
    }
  },
}));

vi.mock("../../services/notes/draft-store.js", () => ({
  deleteNoteDraft: vi.fn(async () => {}),
  listNoteDraftsForNote: vi.fn(async () => []),
  noteDraftKey: vi.fn(() => "draft-key"),
  readNoteDraft: vi.fn(async () => null),
  writeNoteDraft: vi.fn(async () => {}),
}));

vi.mock("./NoteHistoryPanel.js", () => ({
  NoteHistoryPanel: () => null,
}));

vi.mock("./editor/NoteEditorView.js", () => ({
  NoteEditorView: ({ markdown }: { markdown: string }) =>
    React.createElement("div", { "data-testid": "note-editor" }, markdown),
}));

const scope: NoteScope = { userId: "user-1", mapId: "map-1" };
const noteUid = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";

function snapshot(revision: string, markdown: string): NoteSnapshot {
  return {
    nodeId: "area-notes",
    noteUid,
    label: "面积课笔记",
    revision,
    markdown,
    assets: [],
    canWrite: true,
    linkSourceId: null,
    savedAt: "2026-12-15T00:00:00.000Z",
    history: { available: false, lastCommit: null, pending: true },
  };
}

beforeEach(() => {
  apiReadNote.mockReset();
  apiReadNoteRevision.mockReset().mockResolvedValue({
    nodeId: "area-notes",
    noteUid,
    revision: "R1",
    changedAt: "2026-12-15T00:00:00.000Z",
    history: { available: false, lastCommit: null, pending: false },
  });
  apiSaveNote.mockReset();
});

afterEach(() => {
  resetActiveNoteChatProviders();
  vi.clearAllMocks();
});

describe("NoteViewer chat provider refresh", () => {
  it("ignores a late initial read after the newer note is visible", async () => {
    let finish: (value: NoteSnapshot) => void = () => {};
    const slow = new Promise<NoteSnapshot>((resolve) => { finish = resolve; });
    apiReadNote.mockReturnValueOnce(slow).mockResolvedValue(snapshot("R2", "## 新稿"));
    render(
      <React.StrictMode>
        <NoteViewer scope={scope} nodeId="area-notes" noteUid={noteUid} tabId="note-race" />
      </React.StrictMode>,
    );
    await screen.findByText("## 新稿");
    await act(async () => { finish(snapshot("R1", "## 旧稿")); await slow; });
    expect(screen.getByTestId("note-editor")).toHaveTextContent("## 新稿");
    expect(getActiveNoteChatProvider("note-race")?.getTarget()?.revision).toBe("R2");
  });

  it("reloads the editor from the server when the local note is clean", async () => {
    const initial = snapshot("R1", "## 旧稿");
    const updated = snapshot("R2", "## AI 新稿");
    let reads = 0;
    apiReadNote.mockImplementation(async () => (reads++ === 0 ? initial : updated));

    render(
      <NoteViewer
        scope={scope}
        nodeId="area-notes"
        noteUid={noteUid}
        tabId="note-tab-1"
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("note-editor")).toHaveTextContent("## 旧稿");
    });
    const provider = getActiveNoteChatProvider("note-tab-1");
    expect(provider).not.toBeNull();
    expect(provider?.getTarget()?.revision).toBe("R1");

    const refreshed = await provider!.refreshFromServer!();
    expect(refreshed).toBe(true);
    expect(provider?.getTarget()?.revision).toBe("R2");
    await waitFor(() => {
      expect(screen.getByTestId("note-editor")).toHaveTextContent("## AI 新稿");
    });
  });
});
