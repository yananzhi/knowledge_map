import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import type { NoteScope, NoteSnapshot } from "@knowledge-world/shared";
import { NoteViewer } from "./NoteViewer.js";
import {
  getSelectionAskSnapshot,
  resetSelectionAskStore,
} from "../../services/selection/selection-ask-store.js";
import { resetActiveNoteChatProviders } from "../../services/notes/note-chat-context.js";

const mocks = vi.hoisted(() => ({
  apiReadNote: vi.fn(),
  apiReadNoteAsset: vi.fn(),
  apiReadNoteRevision: vi.fn(),
  apiSaveNote: vi.fn(),
  readNoteDraft: vi.fn(),
  listNoteDraftsForNote: vi.fn(),
  writeNoteDraft: vi.fn(),
  deleteNoteDraft: vi.fn(),
  selectionResult: { status: "empty" } as Record<string, unknown>,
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

vi.mock("../../services/notes/draft-store.js", () => ({
  deleteNoteDraft: mocks.deleteNoteDraft,
  listNoteDraftsForNote: mocks.listNoteDraftsForNote,
  noteDraftKey: () => "draft-key",
  readNoteDraft: mocks.readNoteDraft,
  writeNoteDraft: mocks.writeNoteDraft,
}));

vi.mock("./NoteHistoryPanel.js", () => ({
  NoteHistoryPanel: () => null,
}));

vi.mock("./editor/NoteEditorView.js", () => ({
  NoteEditorView: ({
    onAdapterReady,
  }: {
    onAdapterReady?: (adapter: {
      readMarkdownSelection: () => unknown;
      readMarkdown: () => unknown;
    }) => void;
  }) => {
    React.useEffect(() => {
      onAdapterReady?.({
        readMarkdownSelection: () => mocks.selectionResult,
        readMarkdown: () => ({ status: "ready", markdown: "## 公式\n\n原文甲：底乘高\n", changedSliceIds: [] }),
      });
    }, [onAdapterReady]);
    return React.createElement("div", { "data-testid": "note-editor" }, "原文甲：底乘高");
  },
}));

const scope: NoteScope = { userId: "user-1", mapId: "map-1" };
const noteUid = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";

function snapshot(): NoteSnapshot {
  return {
    nodeId: "area-notes",
    noteUid,
    label: "面积课笔记",
    revision: "R1",
    markdown: "## 公式\n\n原文甲：底乘高\n",
    assets: [],
    canWrite: true,
    linkSourceId: null,
    savedAt: "2026-12-16T00:00:00.000Z",
    history: { available: false, lastCommit: null, pending: true },
  };
}

describe("NoteViewer selection context menu", () => {
  beforeEach(() => {
    resetSelectionAskStore();
    resetActiveNoteChatProviders();
    mocks.apiReadNote.mockReset().mockResolvedValue(snapshot());
    mocks.apiReadNoteAsset.mockReset();
    mocks.apiReadNoteRevision.mockReset().mockResolvedValue({
      nodeId: "area-notes",
      noteUid,
      revision: "R1",
      changedAt: "2026-12-16T00:00:00.000Z",
      history: { available: false, lastCommit: null, pending: false },
    });
    mocks.apiSaveNote.mockReset().mockResolvedValue({ snapshot: snapshot() });
    mocks.readNoteDraft.mockReset().mockResolvedValue(null);
    mocks.listNoteDraftsForNote.mockReset().mockResolvedValue([]);
    mocks.writeNoteDraft.mockReset().mockResolvedValue(true);
    mocks.deleteNoteDraft.mockReset().mockResolvedValue(undefined);
    mocks.selectionResult = {
      status: "ready",
      selection: { from: 11, to: 14 },
      selectedText: "底乘高",
      markdownText: "底乘高",
    };
    localStorage.clear();
  });

  afterEach(() => {
    resetSelectionAskStore();
    resetActiveNoteChatProviders();
    window.getSelection()?.removeAllRanges();
  });

  it("opens selection menu with note source, markdown range and text", async () => {
    render(
      <NoteViewer
        scope={scope}
        nodeId="area-notes"
        noteUid={noteUid}
        tabId="selection-tab"
        active
      />,
    );
    const editor = await screen.findByTestId("note-editor");
    const textNode = editor.firstChild!;
    const range = document.createRange();
    range.setStart(textNode, 4);
    range.setEnd(textNode, 7);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);

    const body = editor.closest(".note-viewer-body")!;
    fireEvent.contextMenu(body, { clientX: 90, clientY: 70 });
    await waitFor(() => {
      expect(getSelectionAskSnapshot()).not.toBeNull();
    });
    const snapshotValue = getSelectionAskSnapshot()!;
    expect(snapshotValue.mode).toBe("menu");
    expect(snapshotValue.anchor).toMatchObject({ x: 90, y: 70 });
    expect(snapshotValue.context.text).toBe("底乘高");
    expect(snapshotValue.context.source).toMatchObject({
      type: "note",
      nodeId: "area-notes",
      noteUid,
      noteTitle: "面积课笔记",
      revision: "R1",
    });
    expect(snapshotValue.context.location.markdownSelection).toEqual({ from: 11, to: 14 });
  });
});
