import { describe, expect, it } from "vitest";
import { BlockNoteEditor } from "@blocknote/core";
import { TextSelection } from "@tiptap/pm/state";
import type { NoteEditor } from "./note-editor-schema.js";
import { noteEditorSchema } from "./note-editor-schema.js";
import { BlockNoteMarkdownAdapter } from "./note-editor-adapter.js";
import { convertSelectionToMath, startDisplayMathOnEnter } from "./note-math-shortcuts.js";

function createLoadedEditor(markdown: string): { editor: NoteEditor; exportMarkdown: () => string } {
  const editor = BlockNoteEditor.create({ schema: noteEditorSchema }) as NoteEditor;
  const adapter = new BlockNoteMarkdownAdapter(editor);
  adapter.loadMarkdown(markdown);
  return {
    editor,
    exportMarkdown: () => {
      const result = adapter.readMarkdown();
      if (result.status !== "ready") throw new Error(result.reason);
      return result.markdown;
    },
  };
}

function findTextStart(editor: NoteEditor, text: string): number {
  const { doc } = editor.prosemirrorState;
  let found = -1;
  doc.descendants((node, pos) => {
    if (found < 0 && node.isText && node.text) {
      const index = node.text.indexOf(text);
      if (index >= 0) found = pos + index;
    }
    return found < 0;
  });
  if (found < 0) throw new Error(`Text not found: ${text}`);
  return found;
}

function placeCursor(editor: NoteEditor, text: string, offset: number): void {
  const pos = findTextStart(editor, text) + offset;
  editor.prosemirrorView.dispatch(
    editor.prosemirrorState.tr.setSelection(TextSelection.create(editor.prosemirrorState.doc, pos)),
  );
}

function selectText(editor: NoteEditor, text: string): void {
  const from = findTextStart(editor, text);
  editor.prosemirrorView.dispatch(
    editor.prosemirrorState.tr.setSelection(
      TextSelection.create(editor.prosemirrorState.doc, from, from + text.length),
    ),
  );
}

function setParagraphContent(editor: NoteEditor, content: string): void {
  const block = editor.document[0];
  if (!block) throw new Error("Editor has no blocks");
  editor.updateBlock(block, { content });
}

describe("startDisplayMathOnEnter", () => {
  it("turns a paragraph containing only $$ into an empty display math block", () => {
    const { editor } = createLoadedEditor("正文段落");
    setParagraphContent(editor, "$$");
    placeCursor(editor, "$$", 2);

    expect(startDisplayMathOnEnter(editor)).toBe(true);
    expect(editor.document).toHaveLength(1);
    expect(editor.document[0]?.type).toBe("math");
    expect((editor.document[0]?.props as { formula: string }).formula).toBe("");
  });

  it("accepts surrounding whitespace around $$", () => {
    const { editor } = createLoadedEditor("正文段落");
    setParagraphContent(editor, "  $$  ");
    placeCursor(editor, "$$", 2);

    expect(startDisplayMathOnEnter(editor)).toBe(true);
    expect(editor.document[0]?.type).toBe("math");
  });

  it("leaves Enter on any other paragraph text to BlockNote's default handling", () => {
    const plain = createLoadedEditor("正文段落");
    placeCursor(plain.editor, "正文段落", 2);
    expect(startDisplayMathOnEnter(plain.editor)).toBe(false);
    expect(plain.editor.document[0]?.type).toBe("paragraph");

    const prefixed = createLoadedEditor("正文段落");
    setParagraphContent(prefixed.editor, "$$x");
    placeCursor(prefixed.editor, "$$x", 3);
    expect(startDisplayMathOnEnter(prefixed.editor)).toBe(false);
    expect(prefixed.editor.document[0]?.type).toBe("paragraph");

    const suffixed = createLoadedEditor("正文段落");
    setParagraphContent(suffixed.editor, "x$$");
    placeCursor(suffixed.editor, "x$$", 3);
    expect(startDisplayMathOnEnter(suffixed.editor)).toBe(false);
    expect(suffixed.editor.document[0]?.type).toBe("paragraph");
  });

  it("does nothing while the paragraph text is selected", () => {
    const { editor } = createLoadedEditor("正文段落");
    setParagraphContent(editor, "$$");
    selectText(editor, "$$");

    expect(startDisplayMathOnEnter(editor)).toBe(false);
    expect(editor.document[0]?.type).toBe("paragraph");
  });

  it("does not convert inside a heading or a code block", () => {
    const heading = createLoadedEditor("# $$");
    placeCursor(heading.editor, "$$", 2);
    expect(startDisplayMathOnEnter(heading.editor)).toBe(false);
    expect(heading.editor.document[0]?.type).toBe("heading");

    const code = createLoadedEditor("```\n$$\n```");
    placeCursor(code.editor, "$$", 2);
    expect(startDisplayMathOnEnter(code.editor)).toBe(false);
    expect(code.editor.document[0]?.type).not.toBe("math");
  });
});

describe("convertSelectionToMath", () => {
  it("turns a word selection into an inline formula", () => {
    const { editor, exportMarkdown } = createLoadedEditor("公式甲是 a^2+b^2 结束");
    selectText(editor, "a^2+b^2");

    expect(convertSelectionToMath(editor)).toBe(true);

    const paragraph = editor.document[0];
    expect(paragraph?.type).toBe("paragraph");
    expect(paragraph?.content.map((item) => item.type)).toEqual(["text", "inlineMath", "text"]);
    const inlineMath = paragraph?.content[1] as { type: string; props: { formula: string } } | undefined;
    expect(inlineMath?.props.formula).toBe("a^2+b^2");
    expect(exportMarkdown()).toBe("公式甲是 $a^2+b^2$ 结束\n");
  });

  it("trims the selected text before storing the formula", () => {
    const { editor } = createLoadedEditor("前   x^2   后");
    selectText(editor, "   x^2   ");

    expect(convertSelectionToMath(editor)).toBe(true);
    const inlineMath = editor.document[0]?.content.find((item) => item.type === "inlineMath");
    expect((inlineMath as { props: { formula: string } } | undefined)?.props.formula).toBe("x^2");
  });

  it("turns a whole-paragraph selection into a display math block", () => {
    const { editor, exportMarkdown } = createLoadedEditor("a^2+b^2");
    selectText(editor, "a^2+b^2");

    expect(convertSelectionToMath(editor)).toBe(true);
    expect(editor.document).toHaveLength(1);
    expect(editor.document[0]?.type).toBe("math");
    expect((editor.document[0]?.props as { formula: string }).formula).toBe("a^2+b^2");
    expect(exportMarkdown()).toBe("$$\na^2+b^2\n$$\n");
  });

  it("turns a whole-heading selection into a display math block", () => {
    const { editor } = createLoadedEditor("## 欧拉公式");
    selectText(editor, "欧拉公式");

    expect(convertSelectionToMath(editor)).toBe(true);
    expect(editor.document[0]?.type).toBe("math");
    expect((editor.document[0]?.props as { formula: string }).formula).toBe("欧拉公式");
  });

  it("turns a partial selection inside a heading into an inline formula", () => {
    const { editor } = createLoadedEditor("# 前缀 欧拉 后缀");
    selectText(editor, "欧拉");

    expect(convertSelectionToMath(editor)).toBe(true);
    expect(editor.document[0]?.type).toBe("heading");
    const inlineMath = editor.document[0]?.content.find((item) => item.type === "inlineMath");
    expect((inlineMath as { props: { formula: string } } | undefined)?.props.formula).toBe("欧拉");
  });

  it("leaves leading and trailing text of a partial paragraph selection intact", () => {
    const { editor } = createLoadedEditor("前面 中间 后面");
    selectText(editor, "中间");

    expect(convertSelectionToMath(editor)).toBe(true);
    const content = editor.document[0]?.content ?? [];
    expect(content.map((item) => item.type)).toEqual(["text", "inlineMath", "text"]);
    expect(content[0]?.type === "text" ? content[0].text : "").toBe("前面 ");
    expect(content[2]?.type === "text" ? content[2].text : "").toBe(" 后面");
    expect(editor.document[0]?.type).toBe("paragraph");
  });

  it("inserts an empty display math block after the current block when nothing is selected", () => {
    const { editor, exportMarkdown } = createLoadedEditor("正文段落");
    placeCursor(editor, "正文段落", 2);

    expect(convertSelectionToMath(editor)).toBe(true);
    expect(editor.document.map((block) => block.type)).toEqual(["paragraph", "math"]);
    expect((editor.document[1]?.props as { formula: string }).formula).toBe("");
    expect(editor.getTextCursorPosition().block.type).toBe("math");
    expect(exportMarkdown()).toBe("正文段落\n\n$$\n\n$$\n");
  });

  it("replaces an empty paragraph in place when nothing is selected", () => {
    const { editor } = createLoadedEditor("");
    expect(editor.document).toHaveLength(1);
    expect(editor.document[0]?.type).toBe("paragraph");

    expect(convertSelectionToMath(editor)).toBe(true);
    expect(editor.document.map((block) => block.type)).toEqual(["math"]);
    expect(editor.getTextCursorPosition().block.type).toBe("math");
  });

  it("refuses selections inside a code block", () => {
    const { editor } = createLoadedEditor("```\nconst a = 1;\n```");
    selectText(editor, "const a = 1;");

    expect(convertSelectionToMath(editor)).toBe(false);
    expect(editor.document[0]?.type).not.toBe("math");
    const codeBlock = editor.document[0];
    expect((codeBlock?.props as { language?: string } | undefined)?.language).toBeDefined();
  });

  it("refuses selections that span several blocks", () => {
    const { editor } = createLoadedEditor("第一段文字\n\n第二段文字");
    const { doc } = editor.prosemirrorState;
    const from = findTextStart(editor, "第一段文字") + 1;
    const to = findTextStart(editor, "第二段文字") + 2;
    editor.prosemirrorView.dispatch(
      editor.prosemirrorState.tr.setSelection(TextSelection.create(doc, from, to)),
    );

    expect(convertSelectionToMath(editor)).toBe(false);
    expect(editor.document.map((block) => block.type)).toEqual(["paragraph", "paragraph"]);
    expect(editor.document[0]?.content.map((item) => item.type)).toEqual(["text"]);
    expect(editor.document[1]?.content.map((item) => item.type)).toEqual(["text"]);
  });

  it("refuses a whitespace-only selection", () => {
    const { editor } = createLoadedEditor("前    后");
    selectText(editor, "    ");

    expect(convertSelectionToMath(editor)).toBe(false);
    expect(editor.document[0]?.content.map((item) => item.type)).toEqual(["text"]);
  });

  it("does nothing in a read-only editor", () => {
    const { editor } = createLoadedEditor("公式甲是 a^2 结束");
    selectText(editor, "a^2");
    editor.isEditable = false;

    expect(convertSelectionToMath(editor)).toBe(false);
    expect(editor.document[0]?.content.map((item) => item.type)).toEqual(["text"]);
  });
});