import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import type { NoteSnapshot } from "@knowledge-world/shared";
import { NoteStandalonePage } from "./NoteStandalonePage.js";
import { resetActiveNoteChatProviders } from "../services/notes/note-chat-context.js";

const mocks = vi.hoisted(() => ({
  apiReadNote: vi.fn(),
  apiReadNoteAsset: vi.fn(),
  apiReadNoteRevision: vi.fn(),
  apiSaveNote: vi.fn(),
  readNoteDraft: vi.fn(),
  listNoteDraftsForNote: vi.fn(),
  writeNoteDraft: vi.fn(),
  deleteNoteDraft: vi.fn(),
}));

vi.mock("../services/api/index.js", () => ({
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

vi.mock("../services/notes/draft-store.js", () => ({
  deleteNoteDraft: mocks.deleteNoteDraft,
  listNoteDraftsForNote: mocks.listNoteDraftsForNote,
  noteDraftKey: () => "draft-key",
  readNoteDraft: mocks.readNoteDraft,
  writeNoteDraft: mocks.writeNoteDraft,
}));

vi.mock("../components/NoteViewer/NoteHistoryPanel.js", () => ({
  NoteHistoryPanel: () => null,
}));

vi.mock("../components/NoteViewer/editor/NoteEditorView.js", () => ({
  NoteEditorView: ({
    markdown,
    readOnly,
    onAdapterReady,
  }: {
    markdown: string;
    readOnly?: boolean;
    onAdapterReady?: (adapter: {
      readMarkdownSelection: () => unknown;
      readMarkdown: () => unknown;
    }) => void;
  }) => {
    React.useEffect(() => {
      onAdapterReady?.({
        readMarkdownSelection: () => ({ status: "empty" }),
        readMarkdown: () => ({ status: "ready", markdown, changedSliceIds: [] }),
      });
    }, [onAdapterReady, markdown]);
    return React.createElement(
      "div",
      { "data-testid": "note-editor", "data-readonly": String(readOnly === true) },
      markdown,
    );
  },
}));

const UID = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";

function snapshot(overrides: Partial<NoteSnapshot> = {}): NoteSnapshot {
  return {
    nodeId: "area-notes",
    noteUid: UID,
    label: "面积课笔记",
    revision: "R1",
    markdown: [
      "# 标题",
      "",
      "正文段落 **加粗**",
      "",
      "| A | B |",
      "| --- | --- |",
      "| 1 | 2 |",
      "",
      "公式 $x^2$",
    ].join("\n"),
    assets: [],
    canWrite: true,
    linkSourceId: null,
    savedAt: null,
    history: { available: false, lastCommit: null, pending: true },
    ...overrides,
  };
}

function setLocation(search: string): void {
  window.history.replaceState({}, "", `/note${search}`);
}

beforeEach(() => {
  setLocation(`?user=alice&map=map-1&node=area-notes&uid=${UID}`);
  resetActiveNoteChatProviders();
  mocks.apiReadNote.mockReset().mockResolvedValue(snapshot());
  mocks.apiReadNoteAsset.mockReset();
  mocks.apiReadNoteRevision.mockReset().mockResolvedValue({
    nodeId: "area-notes",
    noteUid: UID,
    revision: "R1",
    changedAt: "2026-12-16T00:00:00.000Z",
    history: { available: false, lastCommit: null, pending: false },
  });
  mocks.apiSaveNote.mockReset().mockResolvedValue({ snapshot: snapshot() });
  mocks.readNoteDraft.mockReset().mockResolvedValue(null);
  mocks.listNoteDraftsForNote.mockReset().mockResolvedValue([]);
  mocks.writeNoteDraft.mockReset().mockResolvedValue(true);
  mocks.deleteNoteDraft.mockReset().mockResolvedValue(undefined);
  localStorage.clear();
  document.title = "KnowledgeWorld";
});

afterEach(() => {
  resetActiveNoteChatProviders();
  vi.clearAllMocks();
});

describe("NoteStandalonePage", () => {
  it("renders an editable note editor for a writable note (not a read-only snapshot)", async () => {
    render(<NoteStandalonePage />);

    expect(await screen.findByTestId("note-viewer")).toBeInTheDocument();
    expect(mocks.apiReadNote).toHaveBeenCalledWith(
      { userId: "alice", mapId: "map-1" },
      "area-notes",
      UID,
    );
    expect(await screen.findByTestId("note-title")).toHaveTextContent("面积课笔记");
    expect(screen.queryByTestId("note-readonly")).toBeNull();
    const editor = await screen.findByTestId("note-editor");
    expect(editor).toHaveAttribute("data-readonly", "false");
    expect(editor).toHaveTextContent("正文段落");
    await waitFor(() => {
      expect(document.title).toBe("面积课笔记");
    });
  });

  it("keeps link-reference notes read-only and shows the read-only label", async () => {
    mocks.apiReadNote.mockResolvedValue(snapshot({ canWrite: false, linkSourceId: "link-node" }));
    render(<NoteStandalonePage />);

    expect(await screen.findByTestId("note-readonly")).toHaveTextContent("只读（引用）");
    const editor = await screen.findByTestId("note-editor");
    expect(editor).toHaveAttribute("data-readonly", "true");
  });

  it("supports legacy location without map parameter (mapId null)", async () => {
    setLocation(`?user=alice&node=area-notes&uid=${UID}`);
    render(<NoteStandalonePage />);

    await screen.findByTestId("note-title");
    expect(mocks.apiReadNote).toHaveBeenCalledWith(
      { userId: "alice", mapId: null },
      "area-notes",
      UID,
    );
  });

  it("shows the invalid-link message without calling the API when required params are missing", () => {
    setLocation("?user=alice&node=area-notes");
    render(<NoteStandalonePage />);

    expect(screen.getByTestId("note-standalone-invalid")).toHaveTextContent("链接参数不完整");
    expect(mocks.apiReadNote).not.toHaveBeenCalled();
  });

  it("shows the API error and retries successfully", async () => {
    mocks.apiReadNote
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce(snapshot());
    render(<NoteStandalonePage />);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("笔记打开失败：boom");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByTestId("note-title")).toHaveTextContent("面积课笔记");
    expect(mocks.apiReadNote).toHaveBeenCalledTimes(2);
  });
});
