import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import type { NoteScope, NoteSnapshot, SelectionContext } from "@knowledge-world/shared";
import {
  getActiveNoteChatProvider,
  resetActiveNoteChatProviders,
  resolveActiveNoteChatTarget,
} from "../../services/notes/note-chat-context.js";
import {
  getSelectionAskSnapshot,
  resetSelectionAskStore,
} from "../../services/selection/selection-ask-store.js";
import { NoteViewer } from "./NoteViewer.js";

const mocks = vi.hoisted(() => ({
  apiReadNote: vi.fn(),
  apiReadNoteAsset: vi.fn(),
  apiReadNoteRevision: vi.fn(),
  apiSaveNote: vi.fn(),
  readNoteDraft: vi.fn(),
  listNoteDraftsForNote: vi.fn(),
  writeNoteDraft: vi.fn(),
  deleteNoteDraft: vi.fn(),
  selectionResult: {
    status: "empty",
  } as Record<string, unknown>,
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
        readMarkdown: () => ({ status: "ready", markdown: "![red](./assets/hash.png)\n", changedSliceIds: [] }),
      });
    }, [onAdapterReady]);
    return React.createElement("div", { "data-testid": "note-editor" }, "原文甲：底乘高");
  },
}));

const scope: NoteScope = { userId: "user-1", mapId: "map-1" };
const noteUid = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";
const requestId = "00000000-0000-4000-8000-000000000019";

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

async function renderViewer(): Promise<void> {
  render(
    <NoteViewer
      scope={scope}
      nodeId="area-notes"
      noteUid={noteUid}
      tabId="selection-tab"
    />,
  );
  await waitFor(() => {
    expect(screen.getByTestId("note-editor")).toBeInTheDocument();
  });
  await waitFor(() => {
    expect(getActiveNoteChatProvider("selection-tab")).not.toBeNull();
  });
}

beforeEach(() => {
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
  mocks.selectionResult = { status: "empty" };
  localStorage.clear();
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    writable: true,
    value: vi.fn(() => "blob:note-download"),
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    writable: true,
    value: vi.fn(),
  });
});

afterEach(() => {
  resetActiveNoteChatProviders();
  resetSelectionAskStore();
  window.getSelection()?.removeAllRanges();
  vi.clearAllMocks();
});

async function rightClickSelection(): Promise<SelectionContext> {
  const editor = await screen.findByTestId("note-editor");
  const textNode = editor.firstChild!;
  const text = textNode.textContent ?? "";
  const start = text.indexOf("底乘高");
  const range = document.createRange();
  range.setStart(textNode, start);
  range.setEnd(textNode, start + "底乘高".length);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  const body = editor.closest(".note-viewer-body")!;
  fireEvent.contextMenu(body, { clientX: 90, clientY: 70 });
  await waitFor(() => {
    expect(getSelectionAskSnapshot()).not.toBeNull();
  });
  const context = getSelectionAskSnapshot()!.context;
  window.getSelection()?.removeAllRanges();
  resetSelectionAskStore();
  return context;
}

describe("NoteViewer chat selection target", () => {
  it("publishes a mapped selection with replace-selection intent", async () => {
    mocks.selectionResult = {
      status: "ready",
      selection: { from: 11, to: 14 },
      selectedText: "底乘高",
      markdownText: "底乘高",
    };
    await renderViewer();

    const result = await resolveActiveNoteChatTarget("selection-tab", requestId);
    expect(result).toEqual({
      status: "ready",
      target: expect.objectContaining({
        kind: "existing",
        nodeId: "area-notes",
        noteUid,
        revision: "R1",
        source: "selection",
        intent: "replace-selection",
        selection: { from: 11, to: 14 },
        readOnly: false,
        requestId,
      }),
    });
  });

  it("keeps the page append target when the editor has no selected text", async () => {
    await renderViewer();

    const result = await resolveActiveNoteChatTarget("selection-tab", requestId);
    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    expect(result.target).toMatchObject({
      source: "page",
      intent: "append",
      revision: "R1",
    });
    expect(result.target.selection).toBeUndefined();
  });

  it("reports a mapped-selection failure and does not expose a target", async () => {
    mocks.selectionResult = {
      status: "blocked",
      reason: "selection is inside a block that cannot be mapped to Markdown",
    };
    await renderViewer();

    const provider = getActiveNoteChatProvider("selection-tab");
    expect(provider).not.toBeNull();
    expect(provider?.getTarget()).toBeNull();
    const result = await resolveActiveNoteChatTarget("selection-tab", requestId);
    expect(result.status).toBe("blocked");
    if (result.status !== "blocked") return;
    expect(result.reason.length).toBeGreaterThan(0);
  });

  it("keeps using the right-click selection snapshot after focus loss makes the live editor selection unusable", async () => {
    mocks.selectionResult = {
      status: "ready",
      selection: { from: 11, to: 14 },
      selectedText: "底乘高",
      markdownText: "底乘高",
    };
    await renderViewer();
    const captured = await rightClickSelection();
    expect(captured.location.markdownSelection).toEqual({ from: 11, to: 14 });

    // 焦点移进「补充你的要求」输入框后，实时编辑器选区不可映射 / 为空。
    mocks.selectionResult = {
      status: "blocked",
      reason: "selection was lost after focus moved to the popup input",
    };
    const result = await resolveActiveNoteChatTarget("selection-tab", requestId, [captured]);
    expect(result).toEqual({
      status: "ready",
      target: expect.objectContaining({
        kind: "existing",
        nodeId: "area-notes",
        noteUid,
        revision: "R1",
        source: "selection",
        intent: "replace-selection",
        selection: { from: 11, to: 14 },
        requestId,
      }),
    });
  });

  it("still sends with a page-append target when the right-click selection cannot map to Markdown", async () => {
    mocks.selectionResult = {
      status: "blocked",
      reason: "selection is inside a block that cannot be mapped to Markdown",
    };
    await renderViewer();
    const captured = await rightClickSelection();
    expect(captured.location.markdownSelection).toBeUndefined();

    const result = await resolveActiveNoteChatTarget("selection-tab", requestId, [captured]);
    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    expect(result.target).toMatchObject({
      kind: "existing",
      nodeId: "area-notes",
      noteUid,
      source: "page",
      intent: "append",
      revision: "R1",
    });
    expect(result.target.selection).toBeUndefined();
  });

  it("downloads the current note as a Markdown zip with its referenced images", async () => {
    mocks.apiReadNote.mockResolvedValue({ ...snapshot(), label: "My note" });
    mocks.apiReadNoteAsset.mockResolvedValue({
      arrayBuffer: async () => Uint8Array.of(1, 2, 3).buffer,
    } as Blob);
    let clickedFile = "";
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      clickedFile = this.download;
    });
    await renderViewer();

    fireEvent.click(screen.getByTestId("note-download"));

    await waitFor(() => {
      expect(mocks.apiReadNoteAsset).toHaveBeenCalledWith(
        scope,
        "area-notes",
        noteUid,
        "hash.png",
      );
    });
    await waitFor(() => expect(clickedFile).toBe("My note.zip"));
  });
});
