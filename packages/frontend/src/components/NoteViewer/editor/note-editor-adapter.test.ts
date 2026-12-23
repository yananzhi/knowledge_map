import { describe, expect, it } from "vitest";
import type { NoteBlock, NoteEditor, NotePartialBlock } from "./note-editor-schema.js";
import { BlockNoteMarkdownAdapter } from "./note-editor-adapter.js";

function fakeBlock(id: string, type: string, text: string, props: Record<string, unknown> = {}): NoteBlock {
  return {
    id,
    type,
    props,
    content: [{ type: "text", text, styles: {} }],
    children: [],
  } as unknown as NoteBlock;
}

function createFakeEditor() {
  let current: NotePartialBlock[] = [fakeBlock("initial", "paragraph", "") as unknown as NotePartialBlock];
  const replaced: NotePartialBlock[] = [];
  let sequence = 0;
  const editor = {
    get document() {
      return current;
    },
    tryParseMarkdownToBlocks(markdown: string): NoteBlock[] {
      const trimmed = markdown.trim();
      if (trimmed.startsWith("## ")) {
        return [fakeBlock(`h-${++sequence}`, "heading", trimmed.slice(3), { level: 2 })];
      }
      if (trimmed.startsWith("- ")) {
        return trimmed.split("\n").map((line) => fakeBlock(`li-${++sequence}`, "bulletListItem", line.replace(/^- /, "")));
      }
      if (trimmed.startsWith("|")) {
        const rows = trimmed
          .split("\n")
          .filter((line) => !/^\|\s*-+/.test(line))
          .map((line) => ({
            cells: line.split("|").slice(1, -1).map((cell) => [{ type: "text", text: cell.trim(), styles: {} }]),
          }));
        return [{
          id: `table-${++sequence}`,
          type: "table",
          props: {},
          content: { type: "tableContent", columnWidths: [], rows },
          children: [],
        } as unknown as NoteBlock];
      }
      return [fakeBlock(`p-${++sequence}`, "paragraph", trimmed)];
    },
    transact(fn: (tr: { setMeta: (key: string, value: unknown) => void }) => void) {
      fn({ setMeta() {} });
    },
    replaceBlocks(_ids: string[], blocks: NotePartialBlock[]) {
      replaced.splice(0, replaced.length, ...blocks);
      current = blocks;
    },
    blocksToMarkdownLossy() {
      return "";
    },
  };
  return { editor: editor as unknown as NoteEditor, replaced };
}

function hasInlineMath(block: NotePartialBlock, formula: string): boolean {
  const content = (block as { content?: unknown }).content;
  if (!Array.isArray(content)) return false;
  return content.some((item) => (
    typeof item === "object"
    && item !== null
    && (item as { type?: string }).type === "inlineMath"
    && (item as { props?: { formula?: string } }).props?.formula === formula
  ));
}

function findAllBlocks(blocks: readonly NotePartialBlock[], predicate: (block: NotePartialBlock) => boolean): NotePartialBlock[] {
  const out: NotePartialBlock[] = [];
  for (const block of blocks) {
    if (predicate(block)) out.push(block);
    const children = (block as { children?: NotePartialBlock[] }).children;
    if (Array.isArray(children)) out.push(...findAllBlocks(children, predicate));
  }
  return out;
}

describe("BlockNoteMarkdownAdapter math support", () => {
  it("renders single-line display math as a math block and inline math inside list items without protecting the list", () => {
    const markdown = [
      "## 度规与度规分量",
      "",
      "$$ds^2 = g_{\\mu\\nu}\\,dx^\\mu dx^\\nu$$",
      "",
      "- **ds² 是坐标不变量**，换坐标只是改变写法",
      "- 每点局部都有**惯性系**，可通过换坐标使该点处 $g_{\\mu\\nu}=(-1,1,1,1)$",
      "",
    ].join("\n");
    const { editor, replaced } = createFakeEditor();
    const adapter = new BlockNoteMarkdownAdapter(editor);

    adapter.loadMarkdown(markdown);

    expect(findAllBlocks(replaced, (block) => block.type === "protectedMarkdown")).toEqual([]);
    const mathBlocks = findAllBlocks(replaced, (block) => block.type === "math");
    expect(mathBlocks).toHaveLength(1);
    expect((mathBlocks[0] as { props?: { formula?: string } }).props?.formula)
      .toBe("ds^2 = g_{\\mu\\nu}\\,dx^\\mu dx^\\nu");

    const lists = findAllBlocks(replaced, (block) => block.type === "bulletListItem");
    expect(lists).toHaveLength(2);
    expect(lists.some((block) => hasInlineMath(block, "g_{\\mu\\nu}=(-1,1,1,1)"))).toBe(true);
    // 不允许把 $$...$$ 拆成带孤立 $ 文本的行内公式
    const strayDollar = findAllBlocks(replaced, (block) => {
      const content = (block as { content?: unknown }).content;
      return Array.isArray(content) && content.some((item) => (
        typeof item === "object"
        && item !== null
        && (item as { type?: string }).type === "text"
        && (item as { text?: string }).text === "$"
      ));
    });
    expect(strayDollar).toEqual([]);
  });

  it("keeps a GFM table with inline math editable instead of protecting it", () => {
    const markdown = [
      "| 对象 | 公式 |",
      "| --- | --- |",
      "| 度规 | $g_{\\mu\\nu}$ |",
      "",
    ].join("\n");
    const { editor, replaced } = createFakeEditor();
    const adapter = new BlockNoteMarkdownAdapter(editor);

    adapter.loadMarkdown(markdown);

    expect(findAllBlocks(replaced, (block) => block.type === "protectedMarkdown")).toEqual([]);
    const tables = findAllBlocks(replaced, (block) => block.type === "table");
    expect(tables).toHaveLength(1);
    expect(JSON.stringify(tables[0])).toContain('"inlineMath"');
    expect(JSON.stringify(tables[0])).toContain("g_{\\\\mu\\\\nu}");
  });
});
