import { describe, it, expect } from "vitest";
import {
  buildNoteSelectionContext,
  buildPageSelectionContext,
  buildWrongbookSelectionContext,
} from "./context-builders.js";
import type { ExtractedDomSelection } from "./dom-selection.js";

const extracted: ExtractedDomSelection = {
  text: "选中的文字",
  truncated: false,
  headingPath: ["第一章"],
  blockTag: "p",
  blockIndex: 0,
  startOffset: 3,
  endOffset: 8,
  prefix: "前",
  suffix: "后",
};

describe("selection context builders", () => {
  it("builds a page context from bridge payload", () => {
    const ctx = buildPageSelectionContext({
      kind: "contextmenu",
      text: "大气压强",
      truncated: false,
      pageTitle: "大气压强",
      location: {
        headingPath: ["大气压强"],
        blockTag: "p",
        blockIndex: 1,
        startOffset: 10,
        endOffset: 14,
        viewportRatio: 0.2,
      },
      point: { x: 1, y: 2 },
    }, "/api/pages/u1/node-a/intro.html", { nodeId: "node-a", fileName: "intro.html" });
    expect(ctx).not.toBeNull();
    expect(ctx!.source).toMatchObject({
      type: "page",
      nodeId: "node-a",
      htmlFile: "intro.html",
      pageTitle: "大气压强",
    });
    expect(ctx!.location.headingPath).toEqual(["大气压强"]);
  });

  it("builds a note context with markdown selection", () => {
    const ctx = buildNoteSelectionContext(
      { nodeId: "area-notes", noteUid: "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced", label: "我的笔记", revision: "r1" },
      extracted,
      { from: 10, to: 15 },
    );
    expect(ctx).not.toBeNull();
    expect(ctx!.source).toMatchObject({ type: "note", noteTitle: "我的笔记", revision: "r1" });
    expect(ctx!.location.markdownSelection).toEqual({ from: 10, to: 15 });
    expect(ctx!.location.headingPath).toEqual(["第一章"]);
  });

  it("builds a wrongbook context with field and heading path", () => {
    const ctx = buildWrongbookSelectionContext(extracted, {
      nodeId: "wb-1",
      entryId: "e1",
      questionIndex: 0,
      questionTitle: "函数 · 第1题",
      field: "explanation",
      headingPath: ["函数", "第1题"],
    });
    expect(ctx).not.toBeNull();
    expect(ctx!.source).toMatchObject({ type: "wrongbook", nodeId: "wb-1", entryId: "e1", questionIndex: 0 });
    expect(ctx!.location.field).toBe("explanation");
    expect(ctx!.location.headingPath).toEqual(["函数", "第1题"]);
  });

  it("returns null when the built context violates the schema", () => {
    const ctx = buildNoteSelectionContext(
      { nodeId: "n", noteUid: "not-a-uuid", label: "t" },
      extracted,
    );
    expect(ctx).toBeNull();
  });
});
