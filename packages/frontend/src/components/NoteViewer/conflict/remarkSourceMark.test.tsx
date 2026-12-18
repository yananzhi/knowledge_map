import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import { rehypeWrapMathMarks, remarkSourceMark } from "./remarkSourceMark.js";
import { MarkdownDiffPreview } from "./MarkdownDiffPreview.js";
import { analyzeNoteConflict } from "../../../services/notes/note-conflict-diff.js";

const SAMPLE = [
  "# 标题", // 1
  "", // 2
  "第一段正文", // 3
  "", // 4
  "- 列表一", // 5
  "- 列表二", // 6
  "", // 7
  "| A | B |", // 8
  "| --- | --- |", // 9
  "| 1 | 2 |", // 10
  "", // 11
  "```ts", // 12
  "const x = 1;", // 13
  "```", // 14
  "", // 15
  "$$", // 16
  "x^2", // 17
  "$$", // 18
  "", // 19
  "不命中的结尾段", // 20
].join("\n");

describe("remarkSourceMark", () => {
  it("marks matching headings, paragraphs, list items, tables, code and math blocks with source lines", () => {
    const annotations = [
      { groupId: "conflict-1", kind: "conflict" as const, startLine: 1, endLine: 3 },
      { groupId: "local-2", kind: "local-only" as const, startLine: 5, endLine: 6 },
      { groupId: "remote-3", kind: "remote-only" as const, startLine: 8, endLine: 10 },
      { groupId: "conflict-4", kind: "conflict" as const, startLine: 12, endLine: 14 },
      { groupId: "remote-5", kind: "remote-only" as const, startLine: 16, endLine: 18 },
    ];
    const { container } = render(
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath, [remarkSourceMark, { annotations }]]}
        rehypePlugins={[rehypeWrapMathMarks, rehypeKatex]}
      >
        {SAMPLE}
      </ReactMarkdown>,
    );

    const heading = container.querySelector("h1");
    expect(heading).toHaveAttribute("data-md-start", "1");
    expect(heading).toHaveAttribute("data-md-end", "1");
    expect(heading).toHaveAttribute("data-mark-ids", "conflict-1");
    expect(heading).toHaveClass("note-diff-block", "note-diff-conflict");

    const paragraphs = [...container.querySelectorAll("p")];
    const markedParagraph = paragraphs.find((p) => p.textContent === "第一段正文");
    expect(markedParagraph).toHaveAttribute("data-md-start", "3");
    expect(markedParagraph).toHaveAttribute("data-mark-ids", "conflict-1");
    const cleanParagraph = paragraphs.find((p) => p.textContent === "不命中的结尾段");
    expect(cleanParagraph).not.toHaveAttribute("data-mark-ids");
    expect(cleanParagraph).not.toHaveClass("note-diff-block");

    const items = [...container.querySelectorAll("li")];
    expect(items[0]).toHaveAttribute("data-md-start", "5");
    expect(items[0]).toHaveAttribute("data-mark-ids", "local-2");
    expect(items[0]).toHaveClass("note-diff-local");
    expect(items[1]).toHaveAttribute("data-mark-ids", "local-2");

    const table = container.querySelector("table");
    expect(table).toHaveAttribute("data-md-start", "8");
    expect(table).toHaveAttribute("data-md-end", "10");
    expect(table).toHaveAttribute("data-mark-ids", "remote-3");
    expect(table).toHaveClass("note-diff-remote");

    const code = container.querySelector("pre code");
    expect(code).toHaveAttribute("data-md-start", "12");
    expect(code).toHaveAttribute("data-md-end", "14");
    expect(code).toHaveAttribute("data-mark-ids", "conflict-4");

    const math = container.querySelector(".note-diff-block[data-mark-ids='remote-5']");
    expect(math).not.toBeNull();
    expect(math).toHaveAttribute("data-md-start", "16");
  });

  it("merges multiple hit ids with spaces and prioritizes conflict class", () => {
    const annotations = [
      { groupId: "local-1", kind: "local-only" as const, startLine: 3, endLine: 3 },
      { groupId: "conflict-2", kind: "conflict" as const, startLine: 3, endLine: 3 },
      { groupId: "remote-3", kind: "remote-only" as const, startLine: 3, endLine: 3 },
    ];
    const { container } = render(
      <ReactMarkdown remarkPlugins={[remarkGfm, remarkMath, [remarkSourceMark, { annotations }]]}>
        {"# 标题\n\n第一段正文\n"}
      </ReactMarkdown>,
    );
    const paragraph = [...container.querySelectorAll("p")].find((p) => p.textContent === "第一段正文");
    expect(paragraph).toHaveAttribute("data-mark-ids", "local-1 conflict-2 remote-3");
    expect(paragraph).toHaveClass("note-diff-block", "note-diff-conflict");
    expect(paragraph).not.toHaveClass("note-diff-local");
  });

  it("marks active groups and supports clicking a marked block to select its group", () => {
    const analysis = analyzeNoteConflict({
      base: "A\nB\nC\n",
      local: "A\nB-local\nC\n",
      remote: "A\nB-remote\nC\n",
    });
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    const onSelect = vi.fn();
    const { container } = render(
      <MarkdownDiffPreview
        markdown={analysis.local}
        annotations={analysis.localAnnotations}
        activeGroupId="conflict-1"
        onSelectGroup={onSelect}
      />,
    );
    const marked = container.querySelector("[data-mark-ids~='conflict-1']");
    expect(marked).not.toBeNull();
    expect(marked).toHaveClass("note-diff-active");
    fireEvent.click(marked!);
    expect(onSelect).toHaveBeenCalledWith("conflict-1");
    void screen;
  });
});
