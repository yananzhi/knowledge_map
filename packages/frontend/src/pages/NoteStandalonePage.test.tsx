import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import type { NoteSnapshot } from "@knowledge-world/shared";
import { NoteStandalonePage } from "./NoteStandalonePage.js";

const mocks = vi.hoisted(() => ({
  apiReadNote: vi.fn(),
  apiReadNoteAsset: vi.fn(),
}));

vi.mock("../services/api/index.js", () => ({
  apiReadNote: mocks.apiReadNote,
  apiReadNoteAsset: mocks.apiReadNoteAsset,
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

const createObjectURL = vi.fn(() => "blob:mock-1");

function setLocation(search: string): void {
  window.history.replaceState({}, "", `/note${search}`);
}

beforeEach(() => {
  setLocation(`?user=alice&map=map-1&node=area-notes&uid=${UID}`);
  mocks.apiReadNote.mockReset();
  mocks.apiReadNoteAsset.mockReset();
  createObjectURL.mockClear();
  Object.defineProperty(URL, "createObjectURL", {
    value: createObjectURL,
    configurable: true,
    writable: true,
  });
  document.title = "KnowledgeWorld";
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("NoteStandalonePage", () => {
  it("loads the note from URL params and renders title, read-only badge, markdown, table and math", async () => {
    mocks.apiReadNote.mockResolvedValue(snapshot());
    render(<NoteStandalonePage />);

    expect(await screen.findByTestId("note-standalone-title")).toHaveTextContent("面积课笔记");
    expect(mocks.apiReadNote).toHaveBeenCalledWith(
      { userId: "alice", mapId: "map-1" },
      "area-notes",
      UID,
    );
    expect(screen.getByTestId("note-standalone-readonly")).toHaveTextContent("只读");
    const body = screen.getByTestId("note-standalone-body");
    expect(body).toHaveTextContent("正文段落");
    expect(body.querySelector("table")).not.toBeNull();
    expect(body.querySelector(".katex")).not.toBeNull();
    await waitFor(() => {
      expect(document.title).toBe("面积课笔记");
    });
    // Standalone page is strictly read-only: no editor / contenteditable.
    expect(screen.queryByTestId("note-editor")).toBeNull();
    expect(document.querySelector("[contenteditable='true']")).toBeNull();
  });

  it("shows the link-reference read-only label for link notes", async () => {
    mocks.apiReadNote.mockResolvedValue(snapshot({ canWrite: false, linkSourceId: "link-node" }));
    render(<NoteStandalonePage />);

    expect(await screen.findByTestId("note-standalone-readonly")).toHaveTextContent("只读（引用）");
  });

  it("supports legacy location without map parameter (mapId null)", async () => {
    setLocation(`?user=alice&node=area-notes&uid=${UID}`);
    mocks.apiReadNote.mockResolvedValue(snapshot());
    render(<NoteStandalonePage />);

    await screen.findByTestId("note-standalone-title");
    expect(mocks.apiReadNote).toHaveBeenCalledWith(
      { userId: "alice", mapId: null },
      "area-notes",
      UID,
    );
  });

  it("resolves ./assets/ image references through apiReadNoteAsset into an object URL", async () => {
    mocks.apiReadNote.mockResolvedValue(snapshot({
      markdown: "![示意图](./assets/abc123.png)",
    }));
    mocks.apiReadNoteAsset.mockResolvedValue(new Blob(["png"], { type: "image/png" }));
    render(<NoteStandalonePage />);

    const body = await screen.findByTestId("note-standalone-body");
    await waitFor(() => {
      expect(body.querySelector("img")?.getAttribute("src")).toBe("blob:mock-1");
    });
    expect(mocks.apiReadNoteAsset).toHaveBeenCalledWith(
      { userId: "alice", mapId: "map-1" },
      "area-notes",
      UID,
      "abc123.png",
    );
  });

  it("falls back to alt text when the note image cannot be loaded", async () => {
    mocks.apiReadNote.mockResolvedValue(snapshot({
      markdown: "![示意图](./assets/missing.png)",
    }));
    mocks.apiReadNoteAsset.mockRejectedValue(new Error("missing"));
    render(<NoteStandalonePage />);

    const body = await screen.findByTestId("note-standalone-body");
    await waitFor(() => {
      expect(body.querySelector("img")).toBeNull();
      expect(body).toHaveTextContent("示意图");
    });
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
    expect(await screen.findByTestId("note-standalone-title")).toHaveTextContent("面积课笔记");
    expect(mocks.apiReadNote).toHaveBeenCalledTimes(2);
  });
});
