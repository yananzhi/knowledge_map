import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import type { NoteScope, NoteSnapshot } from "@knowledge-world/shared";
import { resetActiveNoteChatProviders } from "../../services/notes/note-chat-context.js";
import { registerActiveDraftInstance } from "../../services/notes/draft-instances.js";
import { NoteViewer } from "./NoteViewer.js";

const mocks = vi.hoisted(() => ({
  apiReadNote: vi.fn(),
  apiReadNoteRevision: vi.fn(),
  apiSaveNote: vi.fn(),
  readNoteDraft: vi.fn(),
  listNoteDraftsForNote: vi.fn(),
  writeNoteDraft: vi.fn(),
  deleteNoteDraft: vi.fn(),
}));

vi.mock("../../services/api/index.js", () => ({
  apiReadNote: mocks.apiReadNote,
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
  noteDraftKey: (identity: { tabId?: string; editorInstanceId?: string }) =>
    `draft:${identity.tabId ?? ""}:${identity.editorInstanceId ?? ""}`,
  readNoteDraft: mocks.readNoteDraft,
  writeNoteDraft: mocks.writeNoteDraft,
}));

vi.mock("./NoteHistoryPanel.js", () => ({
  NoteHistoryPanel: () => null,
}));

vi.mock("./editor/NoteEditorView.js", () => ({
  NoteEditorView: ({
    markdown,
    onMarkdownChange,
  }: {
    markdown: string;
    onMarkdownChange: (result: { status: "ready"; markdown: string; changedSliceIds: string[] }) => void;
  }) => React.createElement(
    React.Fragment,
    null,
    React.createElement("div", { "data-testid": "note-editor" }, markdown),
    React.createElement(
      "button",
      {
        type: "button",
        "data-testid": "note-editor-change",
        onClick: () => onMarkdownChange({ status: "ready", markdown: "新稿", changedSliceIds: [] }),
      },
      "change",
    ),
  ),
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
  mocks.apiReadNote.mockReset().mockResolvedValue(snapshot("R1", "服务端正文"));
  mocks.apiReadNoteRevision.mockReset().mockResolvedValue({
    nodeId: "area-notes",
    noteUid,
    revision: "R1",
    changedAt: "2026-12-15T00:00:00.000Z",
    history: { available: false, lastCommit: null, pending: false },
  });
  mocks.apiSaveNote.mockReset().mockResolvedValue({ snapshot: snapshot("R2", "服务端正文") });
  mocks.readNoteDraft.mockReset().mockResolvedValue(null);
  mocks.listNoteDraftsForNote.mockReset().mockResolvedValue([]);
  mocks.writeNoteDraft.mockReset().mockResolvedValue(true);
  mocks.deleteNoteDraft.mockReset().mockResolvedValue(undefined);
  sessionStorage.clear();
  localStorage.clear();
});

afterEach(() => {
  resetActiveNoteChatProviders();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("NoteViewer local draft recovery", () => {
  it("shows a draft left by a closed tab and re-keys it when loaded", async () => {
    const orphan = {
      key: "draft:old-tab:old-editor",
      userId: "user-1",
      mapId: "map-1",
      noteUid,
      tabId: "old-tab",
      editorInstanceId: "old-editor",
      baseRevision: "R1",
      baseMarkdown: "服务端正文",
      currentMarkdown: "旧标签未保存的正文",
      seq: 4,
      updatedAt: "2026-12-15T10:00:00.000Z",
    };
    mocks.listNoteDraftsForNote.mockResolvedValue([orphan]);

    render(
      <NoteViewer scope={scope} nodeId="area-notes" noteUid={noteUid} tabId="new-tab" />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("note-local-draft")).toBeInTheDocument();
    });
    expect(screen.getByTestId("note-local-draft-time")).not.toBeEmptyDOMElement();
    expect(mocks.listNoteDraftsForNote).toHaveBeenCalledWith({
      userId: "user-1",
      mapId: "map-1",
      noteUid,
    });
    await waitFor(() => {
      expect(screen.getByTestId("note-editor")).toHaveTextContent("服务端正文");
    });

    fireEvent.click(screen.getByTestId("note-local-draft-load"));
    await waitFor(() => {
      expect(screen.getByTestId("note-editor")).toHaveTextContent("旧标签未保存的正文");
    });
    await waitFor(() => {
      expect(mocks.writeNoteDraft).toHaveBeenCalled();
      expect(mocks.writeNoteDraft.mock.calls[0]?.[0]).toMatchObject({
        tabId: "new-tab",
        currentMarkdown: "旧标签未保存的正文",
        seq: 4,
      });
    });
    await waitFor(() => {
      expect(mocks.deleteNoteDraft).toHaveBeenCalledWith("draft:old-tab:old-editor");
    });
  });

  it("restores an own-instance draft with the same base revision automatically", async () => {
    mocks.readNoteDraft.mockResolvedValue({
      key: "draft:same-tab:same-editor",
      userId: "user-1",
      mapId: "map-1",
      noteUid,
      tabId: "same-tab",
      editorInstanceId: "same-editor",
      baseRevision: "R1",
      baseMarkdown: "服务端正文",
      currentMarkdown: "本标签未保存的正文",
      seq: 2,
      updatedAt: "2026-12-15T10:00:00.000Z",
    });

    render(
      <NoteViewer scope={scope} nodeId="area-notes" noteUid={noteUid} tabId="same-tab" />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("note-editor")).toHaveTextContent("本标签未保存的正文");
    });
    expect(screen.queryByTestId("note-local-draft")).not.toBeInTheDocument();
  });

  it("keeps a matching draft pending when a revert/undo requires confirmation", async () => {
    mocks.apiReadNote.mockResolvedValue(snapshot("R1", "server body"));
    mocks.readNoteDraft.mockResolvedValue({
      key: "draft:same-tab:same-editor",
      userId: "user-1",
      mapId: "map-1",
      noteUid,
      tabId: "same-tab",
      editorInstanceId: "same-editor",
      baseRevision: "R1",
      baseMarkdown: "server body",
      currentMarkdown: "local draft",
      seq: 2,
      updatedAt: "2026-12-15T10:00:00.000Z",
    });

    render(
      <NoteViewer
        scope={scope}
        nodeId="area-notes"
        noteUid={noteUid}
        tabId="same-tab"
        requireDraftConfirmation
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("note-editor")).toHaveTextContent("server body");
    });
    expect(screen.getByTestId("note-local-draft")).toBeInTheDocument();
    expect(screen.getByTestId("note-local-draft-load")).toBeInTheDocument();
  });

  it("does not offer another still-active window's draft as a closed-tab orphan", async () => {
    const orphan = {
      key: "draft:old-tab:old-editor",
      userId: "user-1",
      mapId: "map-1",
      noteUid,
      tabId: "old-tab",
      editorInstanceId: "old-editor",
      baseRevision: "R1",
      baseMarkdown: "服务端正文",
      currentMarkdown: "仍在另一个窗口中的草稿",
      seq: 3,
      updatedAt: "2026-12-15T10:00:00.000Z",
    };
    mocks.listNoteDraftsForNote.mockResolvedValue([orphan]);
    const unregisterOld = registerActiveDraftInstance({
      userId: "user-1",
      mapId: "map-1",
      noteUid,
      tabId: "old-tab",
      editorInstanceId: "old-editor",
    });

    const first = render(
      <NoteViewer scope={scope} nodeId="area-notes" noteUid={noteUid} tabId="new-tab" />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("note-editor")).toHaveTextContent("服务端正文");
    });
    expect(screen.queryByTestId("note-local-draft")).not.toBeInTheDocument();
    first.unmount();
    unregisterOld();

    render(
      <NoteViewer scope={scope} nodeId="area-notes" noteUid={noteUid} tabId="new-tab" />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("note-local-draft")).toBeInTheDocument();
    });
  });

  it("retries a transient save failure after 2 seconds without another input", async () => {
    vi.useFakeTimers();
    mocks.apiSaveNote
      .mockReset()
      .mockRejectedValueOnce(new Error("temporary network failure"))
      .mockResolvedValue({ snapshot: snapshot("R2", "新稿") });

    render(
      <NoteViewer scope={scope} nodeId="area-notes" noteUid={noteUid} tabId="retry-tab" />,
    );
    for (let index = 0; index < 6; index++) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    await act(async () => {
      fireEvent.click(screen.getByTestId("note-editor-change"));
    });
    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(mocks.apiSaveNote).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(mocks.apiSaveNote).toHaveBeenCalledTimes(2);
  });
});
