import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";
import React, { useEffect, useState } from "react";
import type { NoteScope, NoteSnapshot } from "@knowledge-world/shared";
import {
  getActiveNoteChatProvider,
  resetActiveNoteChatProviders,
} from "../../services/notes/note-chat-context.js";
import { NoteViewer, type NoteViewerProps } from "./NoteViewer.js";

const mocks = vi.hoisted(() => ({
  apiReadNote: vi.fn(),
  apiReadNoteAsset: vi.fn(),
  apiReadNoteRevision: vi.fn(),
  apiSaveNote: vi.fn(),
  readNoteDraft: vi.fn(),
  listNoteDraftsForNote: vi.fn(),
  writeNoteDraft: vi.fn(),
  deleteNoteDraft: vi.fn(),
  historyRestored: { value: null as NoteSnapshot | null },
}));

vi.mock("../../services/api/index.js", () => ({
  apiReadNote: mocks.apiReadNote,
  apiReadNoteAsset: mocks.apiReadNoteAsset,
  apiReadNoteRevision: mocks.apiReadNoteRevision,
  apiSaveNote: mocks.apiSaveNote,
  NoteApiError: class NoteApiError extends Error {
    constructor(
      readonly status: number,
      readonly code: string | null,
      message: string,
      readonly suggestedLabel: string | null = null,
      readonly currentRevision: string | null = null,
    ) {
      super(message);
      this.name = "NoteApiError";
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
  NoteHistoryPanel: ({ onClose, onRestored }: { onClose: () => void; onRestored?: (s: NoteSnapshot) => void }) =>
    React.createElement(
      React.Fragment,
      null,
      React.createElement("button", { type: "button", "data-testid": "history-close", onClick: onClose }, "close"),
      React.createElement(
        "button",
        {
          type: "button",
          "data-testid": "history-restore",
          onClick: () => {
            if (mocks.historyRestored.value) onRestored?.(mocks.historyRestored.value);
          },
        },
        "restore",
      ),
    ),
}));

vi.mock("./editor/NoteEditorView.js", () => ({
  NoteEditorView: ({
    markdown,
    documentToken,
    readOnly,
    onMarkdownChange,
  }: {
    markdown: string;
    documentToken: number;
    readOnly?: boolean;
    onMarkdownChange: (result: { status: "ready"; markdown: string; changedSliceIds: string[] }) => void;
  }) => {
    const [value, setValue] = useState(markdown);
    useEffect(() => {
      setValue(markdown);
    }, [markdown, documentToken]);
    useEffect(() => {
      onMarkdownChange({ status: "ready", markdown, changedSliceIds: [] });
      // Emulate the real editor's initial emit after each remount/document token.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [documentToken]);
    return React.createElement(
      "div",
      { "data-testid": "note-editor" },
      React.createElement("div", { "data-testid": "note-editor-value" }, value),
      React.createElement("textarea", {
        "data-testid": "note-editor-input",
        value,
        disabled: readOnly === true,
        onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => {
          const next = event.target.value;
          setValue(next);
          onMarkdownChange({ status: "ready", markdown: next, changedSliceIds: [] });
        },
      }),
    );
  },
}));

const scope: NoteScope = { userId: "user-1", mapId: "map-1" };
const noteUid = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";
const nodeId = "area-notes";

function snapshot(
  revision: string,
  markdown: string,
  overrides: Partial<NoteSnapshot> = {},
): NoteSnapshot {
  return {
    nodeId,
    noteUid,
    label: "面积课笔记",
    revision,
    markdown,
    assets: [],
    canWrite: true,
    linkSourceId: null,
    savedAt: "2026-12-15T00:00:00.000Z",
    history: { available: false, lastCommit: null, pending: false },
    ...overrides,
  };
}

function revisionRecord(revision: string) {
  return {
    nodeId,
    noteUid,
    revision,
    changedAt: "2026-12-15T00:00:00.000Z",
    history: { available: false, lastCommit: null, pending: false },
  };
}

async function settle(rounds = 10): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  for (let index = 0; index < 4; index += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
  await settle(8);
}

async function renderViewer(props: Partial<NoteViewerProps> = {}) {
  const result = render(
    <NoteViewer
      scope={scope}
      nodeId={nodeId}
      noteUid={noteUid}
      tabId="note-tab"
      active
      {...props}
    />,
  );
  await settle();
  return result;
}

function typeEditor(value: string): void {
  fireEvent.change(screen.getByTestId("note-editor-input"), { target: { value } });
}

let originalHiddenDescriptor: PropertyDescriptor | undefined;
let hiddenValue = false;

function setDocumentHidden(value: boolean): void {
  hiddenValue = value;
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  hiddenValue = false;
  originalHiddenDescriptor = Object.getOwnPropertyDescriptor(document, "hidden");
  Object.defineProperty(document, "hidden", {
    configurable: true,
    get: () => hiddenValue,
  });
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-15T10:00:00.000Z"));
  mocks.apiReadNote.mockReset().mockResolvedValue(snapshot("R1", "## 旧稿\n"));
  mocks.apiReadNoteAsset.mockReset();
  mocks.apiReadNoteRevision.mockReset().mockResolvedValue(revisionRecord("R1"));
  mocks.apiSaveNote.mockReset().mockImplementation((_scope, _nodeId, payload: { markdown: string }) =>
    Promise.resolve({ snapshot: snapshot("R2", payload.markdown) }));
  mocks.readNoteDraft.mockReset().mockResolvedValue(null);
  mocks.listNoteDraftsForNote.mockReset().mockResolvedValue([]);
  mocks.writeNoteDraft.mockReset().mockResolvedValue(true);
  mocks.deleteNoteDraft.mockReset().mockResolvedValue(undefined);
  mocks.historyRestored.value = null;
  sessionStorage.clear();
  localStorage.clear();
  resetActiveNoteChatProviders();
});

afterEach(() => {
  resetActiveNoteChatProviders();
  vi.useRealTimers();
  vi.clearAllMocks();
  if (originalHiddenDescriptor) {
    Object.defineProperty(document, "hidden", originalHiddenDescriptor);
  } else {
    delete (document as unknown as { hidden?: boolean }).hidden;
  }
});

describe("NoteViewer heartbeat auto-sync", () => {
  it("1. auto-applies a clean remote update, shows the notice, and stays saved after the editor remount emit", async () => {
    mocks.apiReadNote
      .mockResolvedValueOnce(snapshot("R1", "## 旧稿\n"))
      .mockResolvedValue(snapshot("R2", "## 新稿\n"));
    mocks.apiReadNoteRevision.mockResolvedValue(revisionRecord("R2"));

    const { container } = await renderViewer();

    expect(screen.getByTestId("note-editor-value")).toHaveTextContent("## 新稿");
    expect(getActiveNoteChatProvider("note-tab")?.getTarget()?.revision).toBe("R2");
    expect(screen.getByText("已更新到最新版本")).toBeInTheDocument();
    expect(screen.getByTestId("note-save-status")).toHaveTextContent("已保存");
    expect(mocks.apiSaveNote).not.toHaveBeenCalled();
    expect(mocks.apiReadNote).toHaveBeenCalledTimes(2);
    expect(mocks.apiReadNote.mock.calls[1]?.[1]).toBe(nodeId);
    expect(mocks.deleteNoteDraft.mock.calls.map((call) => call[0])).not.toEqual(
      expect.arrayContaining([expect.stringContaining("preserved")]),
    );
    expect(container.querySelector("[data-testid='note-conflict-banner']")).toBeNull();
  });

  it("2. does not refetch when the revision is unchanged and keeps polling", async () => {
    await renderViewer();
    expect(mocks.apiReadNoteRevision).toHaveBeenCalledTimes(1);
    expect(mocks.apiReadNote).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("note-editor-value")).toHaveTextContent("## 旧稿");

    await advance(5000);
    await advance(5000);
    await advance(5000);
    expect(mocks.apiReadNoteRevision).toHaveBeenCalledTimes(4);
    expect(mocks.apiReadNote).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("note-editor-value")).toHaveTextContent("## 旧稿");
  });

  it("3. never overwrites a dirty draft, preserves it under an independent key, and survives remount", async () => {
    let notesRead = 0;
    mocks.apiReadNote.mockImplementation(async () => {
      notesRead += 1;
      return notesRead === 1 ? snapshot("R1", "原正文") : snapshot("R2", "服务器新正文");
    });
    mocks.apiSaveNote.mockRejectedValue(new Error("offline"));
    let revisionCalls = 0;
    mocks.apiReadNoteRevision.mockImplementation(async () => {
      revisionCalls += 1;
      return revisionRecord(revisionCalls === 1 ? "R1" : "R2");
    });

    const first = await renderViewer();
    typeEditor("本地修改稿");
    await settle();
    expect(screen.getByTestId("note-editor-value")).toHaveTextContent("本地修改稿");
    expect(mocks.apiSaveNote).not.toHaveBeenCalled();

    await advance(5000);
    expect(screen.getByTestId("note-remote-updated")).toBeInTheDocument();
    expect(screen.getByTestId("note-editor-value")).toHaveTextContent("本地修改稿");
    expect(mocks.apiReadNote).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(screen.getByTestId("note-reload-latest"));
    });
    await settle();

    const preservedCall = mocks.writeNoteDraft.mock.calls.find((call) => (
      String(call[0]?.key).includes(":preserved:")
    ));
    expect(preservedCall?.[0]).toMatchObject({
      baseRevision: "R1",
      baseMarkdown: "原正文",
      currentMarkdown: "本地修改稿",
      editorInstanceId: expect.stringMatching(/:preserved:1$/),
    });
    const preservedRecord = preservedCall?.[0];
    expect(screen.getByTestId("note-editor-value")).toHaveTextContent("服务器新正文");
    expect(screen.getByTestId("note-local-draft")).toBeInTheDocument();
    expect(screen.getByTestId("note-save-status")).toHaveTextContent("已保存");
    expect(screen.queryByTestId("note-remote-updated")).not.toBeInTheDocument();

    first.unmount();
    await settle();
    mocks.deleteNoteDraft.mockClear();
    mocks.apiReadNote.mockResolvedValue(snapshot("R2", "服务器新正文"));
    mocks.apiReadNoteRevision.mockResolvedValue(revisionRecord("R2"));
    mocks.listNoteDraftsForNote.mockResolvedValue([preservedRecord]);
    mocks.readNoteDraft.mockResolvedValue(null);

    await renderViewer({ tabId: "note-tab-reopened" });

    expect(screen.getByTestId("note-local-draft")).toBeInTheDocument();
    const deletedKeys = mocks.deleteNoteDraft.mock.calls.map((call) => call[0]);
    expect(deletedKeys).not.toContain(preservedRecord.key);
    expect(screen.getByTestId("note-editor-value")).toHaveTextContent("服务器新正文");
  });

  it("4. handles CAS conflict, opens the conflict page, and loads latest while keeping the draft", async () => {
    const { NoteApiError } = await import("../../services/api/index.js");
    let notesRead = 0;
    let serverRevision = "R1";
    mocks.apiReadNote.mockImplementation(async () => {
      notesRead += 1;
      if (notesRead === 1) return snapshot("R1", "L1\nL2\nC");
      serverRevision = "R2";
      return snapshot("R2", "L1\nL2-remote\nC", { label: "面积课笔记" });
    });
    mocks.apiReadNoteRevision.mockImplementation(async () => revisionRecord(serverRevision));
    mocks.apiSaveNote.mockRejectedValue(
      new NoteApiError(409, "NOTE_CONFLICT", "conflict", null, "R2"),
    );
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;

    await renderViewer({ tabId: "conflict-tab" });
    typeEditor("L1\nL2-local\nC");
    await settle();
    await advance(1000);

    expect(screen.getByTestId("note-conflict-banner")).toBeInTheDocument();
    expect(screen.getByTestId("note-save-status")).toHaveTextContent("有两份改动");
    expect(screen.getByTestId("note-editor-value")).toHaveTextContent("L2-local");

    await act(async () => {
      fireEvent.click(screen.getByTestId("note-open-conflict"));
    });
    await settle();

    expect(screen.getByTestId("note-conflict-view")).toBeInTheDocument();
    expect(mocks.apiReadNote).toHaveBeenLastCalledWith(scope, nodeId, noteUid);
    expect(screen.getByTestId("note-conflict-list")).toBeInTheDocument();
    expect(screen.getAllByTestId("note-conflict-item")).toHaveLength(1);
    const item = screen.getByTestId("note-conflict-item");
    expect(item).toHaveAttribute("data-group-kind", "conflict");
    expect(item).toHaveTextContent("L2");
    expect(item).toHaveTextContent("L2-local");
    expect(item).toHaveTextContent("L2-remote");
    const localMarked = document.querySelector("[data-mark-ids~='conflict-1']");
    expect(localMarked).not.toBeNull();
    expect(localMarked).toHaveClass("note-diff-conflict");

    await act(async () => {
      fireEvent.click(screen.getByTestId("note-conflict-tab-remote"));
    });
    await settle();
    expect(screen.getByTestId("note-conflict-preview")).toHaveTextContent("L2-remote");
    const remoteMarked = document.querySelector("[data-mark-ids~='conflict-1']");
    expect(remoteMarked).not.toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByTestId("note-conflict-item"));
    });
    await settle();
    expect(scrollIntoView).toHaveBeenCalled();
    expect(document.querySelector(".note-diff-active")).not.toBeNull();

    const readsBeforeLoad = mocks.apiReadNote.mock.calls.length;
    await act(async () => {
      fireEvent.click(screen.getByTestId("note-conflict-load-latest"));
    });
    await settle();

    expect(mocks.apiReadNote.mock.calls.length).toBe(readsBeforeLoad);
    expect(screen.queryByTestId("note-conflict-view")).not.toBeInTheDocument();
    expect(screen.getByTestId("note-editor-value")).toHaveTextContent("L2-remote");
    expect(screen.getByTestId("note-local-draft")).toBeInTheDocument();
    expect(screen.getByTestId("note-save-status")).toHaveTextContent("已保存");
    expect(mocks.writeNoteDraft.mock.calls.some((call) => (
      String(call[0]?.key).includes(":preserved:")
      && call[0]?.currentMarkdown === "L1\nL2-local\nC"
    ))).toBe(true);
  });

  it("5. returns to the editor with the conflicted local content intact and resumes probing", async () => {
    const { NoteApiError } = await import("../../services/api/index.js");
    let notesRead = 0;
    mocks.apiReadNote.mockImplementation(async () => {
      notesRead += 1;
      return notesRead === 1
        ? snapshot("R1", "base line")
        : snapshot("R2", "remote line");
    });
    mocks.apiReadNoteRevision.mockResolvedValue(revisionRecord("R1"));
    mocks.apiSaveNote.mockRejectedValue(new NoteApiError(409, "NOTE_CONFLICT", "conflict"));

    await renderViewer();
    typeEditor("local line");
    await settle();
    await advance(1000);
    expect(screen.getByTestId("note-conflict-banner")).toBeInTheDocument();

    const callsBeforeView = mocks.apiReadNoteRevision.mock.calls.length;
    await act(async () => {
      fireEvent.click(screen.getByTestId("note-open-conflict"));
    });
    await settle();
    expect(screen.getByTestId("note-conflict-view")).toBeInTheDocument();

    await advance(15000);
    expect(mocks.apiReadNoteRevision.mock.calls.length).toBe(callsBeforeView);

    await act(async () => {
      fireEvent.click(screen.getByTestId("note-conflict-back"));
    });
    await settle();
    expect(screen.queryByTestId("note-conflict-view")).not.toBeInTheDocument();
    expect(screen.getByTestId("note-editor-value")).toHaveTextContent("local line");
    expect(screen.getByTestId("note-save-status")).toHaveTextContent("有两份改动");
    expect(screen.getByTestId("note-conflict-banner")).toBeInTheDocument();
    expect(mocks.apiReadNoteRevision.mock.calls.length).toBeGreaterThan(callsBeforeView);
  });

  it("6. PREVIEW_STALE does not show the note conflict banner or conflict page entry", async () => {
    const { NoteApiError } = await import("../../services/api/index.js");
    mocks.apiReadNoteRevision.mockResolvedValue(revisionRecord("R1"));
    mocks.apiSaveNote.mockRejectedValue(new NoteApiError(409, "PREVIEW_STALE", "preview stale"));

    await renderViewer();
    typeEditor("local edit");
    await settle();
    await advance(1000);

    expect(screen.getByTestId("note-save-status")).toHaveTextContent("有两份改动");
    expect(screen.queryByTestId("note-conflict-banner")).not.toBeInTheDocument();
    expect(screen.queryByTestId("note-open-conflict")).not.toBeInTheDocument();
    expect(screen.queryByTestId("note-reload-latest")).not.toBeInTheDocument();
  });

  it("7. inactive notes do not poll and re-activating probes immediately", async () => {
    const view = await renderViewer({ active: false });
    expect(mocks.apiReadNote).toHaveBeenCalledTimes(1);
    expect(mocks.apiReadNoteRevision).not.toHaveBeenCalled();

    await advance(15000);
    expect(mocks.apiReadNoteRevision).not.toHaveBeenCalled();

    view.rerender(
      <NoteViewer scope={scope} nodeId={nodeId} noteUid={noteUid} tabId="note-tab" active />,
    );
    await settle();
    expect(mocks.apiReadNoteRevision).toHaveBeenCalledTimes(1);

    await advance(5000);
    expect(mocks.apiReadNoteRevision).toHaveBeenCalledTimes(2);
  });

  it("8. hiding the page pauses polling and showing it probes immediately", async () => {
    await renderViewer();
    expect(mocks.apiReadNoteRevision).toHaveBeenCalledTimes(1);

    await act(async () => {
      setDocumentHidden(true);
    });
    await advance(12000);
    expect(mocks.apiReadNoteRevision).toHaveBeenCalledTimes(1);

    await act(async () => {
      setDocumentHidden(false);
    });
    await settle();
    expect(mocks.apiReadNoteRevision).toHaveBeenCalledTimes(2);

    await advance(5000);
    expect(mocks.apiReadNoteRevision).toHaveBeenCalledTimes(3);
  });

  it("9. keeps a single in-flight probe and discards a stale response after a local save", async () => {
    let resolveFirstProbe: (value: unknown) => void = () => {};
    const firstProbe = new Promise((resolve) => {
      resolveFirstProbe = resolve;
    });
    let revisionCalls = 0;
    mocks.apiReadNoteRevision.mockImplementation(async () => {
      revisionCalls += 1;
      if (revisionCalls === 1) return firstProbe;
      return revisionRecord("R2");
    });

    await renderViewer();
    expect(mocks.apiReadNoteRevision).toHaveBeenCalledTimes(1);

    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    await settle();
    expect(mocks.apiReadNoteRevision).toHaveBeenCalledTimes(1);

    typeEditor("本地保存内容");
    await settle();
    await advance(1000);
    expect(mocks.apiSaveNote).toHaveBeenCalledTimes(1);
    expect(getActiveNoteChatProvider("note-tab")?.getTarget()?.revision).toBe("R2");

    await act(async () => {
      resolveFirstProbe(revisionRecord("R2"));
    });
    await settle();
    expect(mocks.apiReadNote).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("note-editor-value")).toHaveTextContent("本地保存内容");
    expect(screen.getByTestId("note-save-status")).toHaveTextContent("已保存");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await settle();
    expect(mocks.apiReadNoteRevision.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(mocks.apiReadNote).toHaveBeenCalledTimes(1);
  });

  it("10. discards an auto-apply fetch if the user starts typing, turning it into a remote-updated hint", async () => {
    let resolveApply: (value: NoteSnapshot) => void = () => {};
    const applyPromise = new Promise<NoteSnapshot>((resolve) => {
      resolveApply = resolve;
    });
    let notesRead = 0;
    mocks.apiReadNote.mockImplementation(async () => {
      notesRead += 1;
      if (notesRead === 1) return snapshot("R1", "旧内容");
      return applyPromise;
    });
    mocks.apiReadNoteRevision.mockResolvedValue(revisionRecord("R2"));

    await renderViewer();
    expect(mocks.apiReadNote).toHaveBeenCalledTimes(2);
    typeEditor("我开始输入了");
    await settle();

    await act(async () => {
      resolveApply(snapshot("R2", "远端新内容"));
    });
    await settle();

    expect(screen.getByTestId("note-editor-value")).toHaveTextContent("我开始输入了");
    expect(screen.getByTestId("note-remote-updated")).toBeInTheDocument();
    expect(mocks.apiSaveNote).not.toHaveBeenCalled();
    expect(screen.queryByTestId("note-conflict-banner")).not.toBeInTheDocument();
  });

  it("11. blocks saves while an auto-apply GET is in flight and flushes/saves afterwards", async () => {
    let resolveApply: (value: NoteSnapshot) => void = () => {};
    const applyPromise = new Promise<NoteSnapshot>((resolve) => {
      resolveApply = resolve;
    });
    let notesRead = 0;
    mocks.apiReadNote.mockImplementation(async () => {
      notesRead += 1;
      if (notesRead === 1) return snapshot("R1", "旧内容");
      return applyPromise;
    });
    mocks.apiReadNoteRevision.mockResolvedValue(revisionRecord("R2"));
    mocks.apiSaveNote.mockImplementation((_scope, _nodeId, payload: { markdown: string }) =>
      Promise.resolve({ snapshot: snapshot("R3", payload.markdown) }));

    await renderViewer();
    expect(mocks.apiReadNote).toHaveBeenCalledTimes(2);
    typeEditor("并发输入");
    await settle();
    await advance(1000);

    expect(mocks.apiSaveNote).not.toHaveBeenCalled();
    expect(getActiveNoteChatProvider("note-tab")?.getTarget()).toBeNull();

    const provider = getActiveNoteChatProvider("note-tab");
    expect(provider).not.toBeNull();
    const flushPromise = provider!.flush();
    await advance(10);
    expect(mocks.apiSaveNote).not.toHaveBeenCalled();

    await act(async () => {
      resolveApply(snapshot("R2", "远端新内容"));
    });
    await settle();
    await advance(100);
    const flushed = await flushPromise;
    await settle();

    expect(flushed).toBe(true);
    expect(mocks.apiSaveNote).toHaveBeenCalledTimes(1);
    const payload = mocks.apiSaveNote.mock.calls[0]?.[2] as { markdown: string; baseRevision: string };
    expect(payload.markdown).toBe("并发输入");
    expect(payload.baseRevision).toBe("R1");
    expect(getActiveNoteChatProvider("note-tab")?.getTarget()?.revision).toBe("R3");
  });

  it("12. backs off on network errors (5s, 10s, 30s), resets on success, and stops on fatal errors", async () => {
    const callTimes: number[] = [];
    let callNumber = 0;
    const { NoteApiError } = await import("../../services/api/index.js");
    mocks.apiReadNoteRevision.mockImplementation(async () => {
      callNumber += 1;
      callTimes.push(Date.now());
      if (callNumber <= 3) throw new Error("network down");
      if (callNumber === 4) return revisionRecord("R1");
      throw new NoteApiError(404, "NOTE_NOT_FOUND", "gone");
    });

    await renderViewer();
    expect(callTimes).toHaveLength(1);
    expect(screen.getByTestId("note-save-status")).toHaveTextContent("已保存");
    expect(screen.queryByTestId("note-viewer")).toHaveClass("note-viewer");

    await advance(4999);
    expect(callTimes).toHaveLength(1);
    await advance(1);
    expect(callTimes).toHaveLength(2);
    expect(callTimes[1]! - callTimes[0]!).toBe(5000);

    await advance(9999);
    expect(callTimes).toHaveLength(2);
    await advance(1);
    expect(callTimes).toHaveLength(3);
    expect(callTimes[2]! - callTimes[1]!).toBe(10000);

    await advance(29999);
    expect(callTimes).toHaveLength(3);
    await advance(1);
    expect(callTimes).toHaveLength(4);
    expect(callTimes[3]! - callTimes[2]!).toBe(30000);

    await advance(5000);
    expect(callTimes).toHaveLength(5);
    expect(callTimes[4]! - callTimes[3]!).toBe(5000);

    expect(callTimes).toHaveLength(5);
    expect(screen.getByTestId("note-sync-stopped")).toBeInTheDocument();
    expect(screen.getByTestId("note-save-status")).toHaveTextContent("已保存");
    expect(screen.queryByTestId("note-conflict-banner")).not.toBeInTheDocument();

    await advance(30000);
    expect(callTimes).toHaveLength(5);
  });

  it("13. refreshes soft-link notes with the original nodeId and stays read-only", async () => {
    const aliasNodeId = "alias-node";
    const aliasSnap = (revision: string, markdown: string) => snapshot(revision, markdown, {
      nodeId: "target-note",
      linkSourceId: aliasNodeId,
      canWrite: false,
    });
    let notesRead = 0;
    mocks.apiReadNote.mockImplementation(async () => {
      notesRead += 1;
      if (notesRead === 1) return aliasSnap("R1", "引用旧稿");
      if (notesRead === 2) return aliasSnap("R2", "引用新稿");
      return aliasSnap("R3", "引用再新稿");
    });
    mocks.apiReadNoteRevision.mockResolvedValue(revisionRecord("R2"));

    await renderViewer({ nodeId: aliasNodeId });
    expect(mocks.apiReadNote.mock.calls[0]?.[1]).toBe(aliasNodeId);
    expect(screen.getByTestId("note-editor-value")).toHaveTextContent("引用新稿");
    expect(mocks.apiReadNote.mock.calls[1]?.[1]).toBe(aliasNodeId);
    expect(screen.getByTestId("note-readonly")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "开始编辑" })).not.toBeInTheDocument();
    expect(screen.getByTestId("note-editor-input")).toBeDisabled();
    expect(mocks.apiReadNoteRevision.mock.calls[0]?.[1]).toBe(aliasNodeId);

    mocks.apiReadNoteRevision.mockResolvedValue(revisionRecord("R2"));
    const provider = getActiveNoteChatProvider("note-tab");
    await act(async () => {
      expect(await provider!.refreshFromServer!()).toBe(true);
    });
    await settle();
    expect(mocks.apiReadNote.mock.calls[2]?.[1]).toBe(aliasNodeId);
    expect(screen.getByTestId("note-editor-value")).toHaveTextContent("引用再新稿");
    expect(screen.getByTestId("note-readonly")).toBeInTheDocument();
    expect(provider?.getTarget()?.readOnly).toBe(true);
  });

  it("14. preserves a manual read-only choice and forces read-only when the server becomes non-writable", async () => {
    mocks.apiReadNote
      .mockResolvedValueOnce(snapshot("R1", "旧稿"))
      .mockResolvedValue(snapshot("R2", "新稿"));
    mocks.apiReadNoteRevision.mockResolvedValue(revisionRecord("R2"));

    await renderViewer();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "只读" }));
    });
    await settle();
    expect(screen.getByTestId("note-editor-input")).toBeDisabled();
    expect(screen.getByRole("button", { name: "开始编辑" })).toBeInTheDocument();

    // Next remote update still writable: manual read-only must stay.
    mocks.apiReadNote.mockResolvedValue(snapshot("R3", "再新稿"));
    mocks.apiReadNoteRevision.mockResolvedValue(revisionRecord("R3"));
    await advance(5000);
    expect(screen.getByTestId("note-editor-value")).toHaveTextContent("再新稿");
    expect(screen.getByTestId("note-editor-input")).toBeDisabled();
    expect(screen.getByRole("button", { name: "开始编辑" })).toBeInTheDocument();

    // Server becomes non-writable: force read-only and hide the edit toggle.
    mocks.apiReadNote.mockResolvedValue(snapshot("R4", "只读新稿", { canWrite: false }));
    mocks.apiReadNoteRevision.mockResolvedValue(revisionRecord("R4"));
    await advance(5000);
    expect(screen.getByTestId("note-editor-value")).toHaveTextContent("只读新稿");
    expect(screen.getByTestId("note-readonly")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "开始编辑" })).not.toBeInTheDocument();
    expect(screen.getByTestId("note-editor-input")).toBeDisabled();
  });

  it("15. aborts loading latest when preserving the local draft fails", async () => {
    const { NoteApiError } = await import("../../services/api/index.js");
    let notesRead = 0;
    mocks.apiReadNote.mockImplementation(async () => {
      notesRead += 1;
      return notesRead === 1 ? snapshot("R1", "base") : snapshot("R2", "remote");
    });
    mocks.apiReadNoteRevision.mockResolvedValue(revisionRecord("R1"));
    mocks.apiSaveNote.mockRejectedValue(new NoteApiError(409, "NOTE_CONFLICT", "conflict"));

    await renderViewer();
    typeEditor("my dirty line");
    await settle();
    await advance(1000);
    await act(async () => {
      fireEvent.click(screen.getByTestId("note-open-conflict"));
    });
    await settle();
    expect(screen.getByTestId("note-conflict-view")).toBeInTheDocument();

    mocks.writeNoteDraft.mockResolvedValue(false);
    await act(async () => {
      fireEvent.click(screen.getByTestId("note-conflict-load-latest"));
    });
    await settle();

    expect(screen.getByTestId("note-conflict-view")).toBeInTheDocument();
    expect(screen.getByTestId("note-conflict-draft-failed")).toBeInTheDocument();
    expect(screen.getByTestId("note-editor-value")).toHaveTextContent("my dirty line");
    expect(screen.getByTestId("note-save-status")).toHaveTextContent("有两份改动");
    expect(screen.queryByTestId("note-local-draft")).not.toBeInTheDocument();
  });

  it("16. pauses probing while the history panel or conflict page is open and probes on close", async () => {
    const { NoteApiError } = await import("../../services/api/index.js");
    let revisionCalls = 0;
    mocks.apiReadNoteRevision.mockImplementation(async () => {
      revisionCalls += 1;
      return revisionRecord(revisionCalls <= 1 ? "R1" : "R2");
    });

    await renderViewer();
    expect(mocks.apiReadNoteRevision).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "历史" }));
    });
    await settle();
    await advance(15000);
    expect(mocks.apiReadNoteRevision).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(screen.getByTestId("history-close"));
    });
    await settle();
    expect(mocks.apiReadNoteRevision.mock.calls.length).toBeGreaterThanOrEqual(2);

    // Now open the conflict page from a dirty remote-updated banner.
    const beforeInput = mocks.apiReadNoteRevision.mock.calls.length;
    mocks.apiSaveNote.mockRejectedValue(new Error("offline"));
    typeEditor("dirty local");
    await settle();
    await advance(1000);
    await advance(5000);
    expect(screen.getByTestId("note-remote-updated")).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByTestId("note-open-conflict"));
    });
    await settle();
    expect(screen.getByTestId("note-conflict-view")).toBeInTheDocument();
    const callsWithView = mocks.apiReadNoteRevision.mock.calls.length;
    expect(callsWithView).toBeGreaterThan(beforeInput);
    await advance(15000);
    expect(mocks.apiReadNoteRevision).toHaveBeenCalledTimes(callsWithView);

    await act(async () => {
      fireEvent.click(screen.getByTestId("note-conflict-back"));
    });
    await settle();
    expect(mocks.apiReadNoteRevision.mock.calls.length).toBeGreaterThan(callsWithView);
    expect(screen.queryByTestId("note-conflict-view")).not.toBeInTheDocument();
  });

  it("17. clears remoteChanged after save success, reverting to saved content, loading latest, and history restore", async () => {
    let revisionCalls = 0;
    mocks.apiReadNoteRevision.mockImplementation(async () => {
      revisionCalls += 1;
      return revisionRecord(revisionCalls <= 1 ? "R1" : "R2");
    });
    mocks.apiSaveNote.mockRejectedValue(new Error("offline"));

    // (b) Reverting to the saved content clears the hint.
    await renderViewer();
    typeEditor("dirty local");
    await settle();
    await advance(1000);
    await advance(5000);
    expect(screen.getByTestId("note-remote-updated")).toBeInTheDocument();
    typeEditor("## 旧稿\n");
    await settle();
    expect(screen.queryByTestId("note-remote-updated")).not.toBeInTheDocument();

    // (a) Saving successfully clears the hint.
    typeEditor("second dirty");
    await settle();
    await advance(1000);
    await advance(5000);
    expect(screen.getByTestId("note-remote-updated")).toBeInTheDocument();
    mocks.apiSaveNote.mockImplementation((_scope, _nodeId, payload: { markdown: string }) =>
      Promise.resolve({ snapshot: snapshot("R2", payload.markdown) }));
    const saved = await act(async () => getActiveNoteChatProvider("note-tab")!.flush());
    await settle();
    expect(saved).toBe(true);
    expect(screen.queryByTestId("note-remote-updated")).not.toBeInTheDocument();

    // (d) Restoring history clears the hint.
    mocks.historyRestored.value = snapshot("R3", "restored content");
    mocks.apiReadNote.mockResolvedValue(snapshot("R3", "restored content"));
    mocks.apiReadNoteRevision.mockResolvedValue(revisionRecord("R3"));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "历史" }));
    });
    await settle();
    await act(async () => {
      fireEvent.click(screen.getByTestId("history-restore"));
    });
    await settle();
    expect(screen.getByTestId("note-editor-value")).toHaveTextContent("restored content");
    expect(screen.queryByTestId("note-remote-updated")).not.toBeInTheDocument();
  });
});
