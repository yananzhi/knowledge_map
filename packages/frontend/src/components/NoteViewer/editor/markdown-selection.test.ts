import { describe, expect, it } from "vitest";
import {
  mapVisibleSelectionToMarkdown,
  type EditorSelectionBlock,
} from "./markdown-selection.js";

function blocks(...texts: string[]): EditorSelectionBlock[] {
  return texts.map((text) => ({ text, mappable: true }));
}

describe("mapVisibleSelectionToMarkdown", () => {
  it("maps a paragraph selection to the exact UTF-16 source range", () => {
    const markdown = "## 公式\n\n原文甲：底乘高\n";
    const mapped = mapVisibleSelectionToMarkdown(
      markdown,
      blocks("公式", "原文甲：底乘高"),
      { startBlock: 1, startOffset: 4, endBlock: 1, endOffset: 7 },
    );
    expect(mapped).toEqual({ status: "mapped", from: 11, to: 14, text: "底乘高" });
    expect(markdown.slice(11, 14)).toBe("底乘高");
  });

  it("keeps duplicate paragraphs in editor order", () => {
    const markdown = "## A\n\n相同\n\n## B\n\n相同\n";
    const editorBlocks = blocks("A", "相同", "B", "相同");
    expect(mapVisibleSelectionToMarkdown(
      markdown,
      editorBlocks,
      { startBlock: 1, startOffset: 0, endBlock: 1, endOffset: 2 },
    )).toEqual({ status: "mapped", from: 6, to: 8, text: "相同" });
    expect(mapVisibleSelectionToMarkdown(
      markdown,
      editorBlocks,
      { startBlock: 3, startOffset: 0, endBlock: 3, endOffset: 2 },
    )).toEqual({ status: "mapped", from: 16, to: 18, text: "相同" });
  });

  it("maps a selection inside emphasis without including its delimiters", () => {
    const markdown = "前缀 **底乘高** 后缀";
    const mapped = mapVisibleSelectionToMarkdown(
      markdown,
      blocks("前缀 底乘高 后缀"),
      { startBlock: 0, startOffset: 3, endBlock: 0, endOffset: 6 },
    );
    expect(mapped).toEqual({ status: "mapped", from: 5, to: 8, text: "底乘高" });
  });

  it("maps a sentence spanning inline links and inline code to a contiguous source range", () => {
    const markdown = "[底乘高](https://example.com) 与 `npm test`。";
    const editorBlocks = blocks("底乘高 与 npm test。");
    expect(mapVisibleSelectionToMarkdown(
      markdown,
      editorBlocks,
      { startBlock: 0, startOffset: 0, endBlock: 0, endOffset: 3 },
    )).toEqual({ status: "mapped", from: 1, to: 4, text: "底乘高" });
    expect(mapVisibleSelectionToMarkdown(
      markdown,
      editorBlocks,
      { startBlock: 0, startOffset: 6, endBlock: 0, endOffset: 14 },
    )).toEqual({ status: "mapped", from: 30, to: 38, text: "npm test" });
  });

  it("maps a multi-block selection from the start block into the end block", () => {
    const markdown = "第一段内容\n\n第二段内容\n";
    const mapped = mapVisibleSelectionToMarkdown(
      markdown,
      blocks("第一段内容", "第二段内容"),
      { startBlock: 0, startOffset: 2, endBlock: 1, endOffset: 3 },
    );
    expect(mapped).toEqual({
      status: "mapped",
      from: 2,
      to: 10,
      text: "段内容\n\n第二段",
    });
  });

  it("maps a selection inside a fenced code block", () => {
    const markdown = "```text\n底乘高\n  两个前导空格\n```\n";
    const codeText = "底乘高\n  两个前导空格";
    const mapped = mapVisibleSelectionToMarkdown(
      markdown,
      blocks(codeText),
      { startBlock: 0, startOffset: 6, endBlock: 0, endOffset: 12 },
    );
    expect(mapped).toEqual({ status: "mapped", from: 14, to: 20, text: "两个前导空格" });
  });

  it("expands a selection boundary that would split a surrogate pair", () => {
    const mapped = mapVisibleSelectionToMarkdown(
      "A😀B",
      blocks("A😀B"),
      { startBlock: 0, startOffset: 1, endBlock: 0, endOffset: 2 },
    );
    expect(mapped).toEqual({ status: "mapped", from: 1, to: 3, text: "😀" });
  });

  it("expands a selection boundary that would split a combining sequence", () => {
    const mapped = mapVisibleSelectionToMarkdown(
      "e\u0301x",
      blocks("e\u0301x"),
      { startBlock: 0, startOffset: 0, endBlock: 0, endOffset: 1 },
    );
    expect(mapped).toEqual({ status: "mapped", from: 0, to: 2, text: "e\u0301" });
  });

  it("blocks when a block cannot be aligned to the current Markdown", () => {
    expect(mapVisibleSelectionToMarkdown(
      "第一段\n\n第二段\n",
      blocks("第一段", "不存在的第三段"),
      { startBlock: 1, startOffset: 0, endBlock: 1, endOffset: 3 },
    )).toEqual({ status: "blocked", reason: "selection block could not be aligned to the current Markdown" });
  });

  it("blocks when a selection block is marked unmappable", () => {
    const editorBlocks: EditorSelectionBlock[] = [
      { text: "第一段", mappable: true },
      { text: "", mappable: false },
    ];
    expect(mapVisibleSelectionToMarkdown(
      "第一段\n\n第二段\n",
      editorBlocks,
      { startBlock: 1, startOffset: 0, endBlock: 1, endOffset: 0 },
    )).toEqual({
      status: "blocked",
      reason: "selection is empty or reversed",
    });
    expect(mapVisibleSelectionToMarkdown(
      "第一段\n\n第二段\n",
      editorBlocks,
      { startBlock: 0, startOffset: 0, endBlock: 1, endOffset: 0 },
    )).toEqual({
      status: "blocked",
      reason: "selection starts or ends in a block that cannot be mapped to Markdown",
    });
  });
});
