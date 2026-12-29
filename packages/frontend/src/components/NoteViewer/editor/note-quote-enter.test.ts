import { describe, expect, it } from "vitest";
import { BlockNoteEditor } from "@blocknote/core";
import { TextSelection } from "@tiptap/pm/state";
import type { NoteEditor } from "./note-editor-schema.js";
import { noteEditorSchema } from "./note-editor-schema.js";
import { BlockNoteMarkdownAdapter } from "./note-editor-adapter.js";
import { continueQuoteOnEnter } from "./note-quote-enter.js";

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

function placeCursor(editor: NoteEditor, text: string, offset: number): void {
  const { doc } = editor.prosemirrorState;
  let found = -1;
  doc.descendants((node, pos) => {
    if (found < 0 && node.isText && node.text) {
      const index = node.text.indexOf(text);
      if (index >= 0) found = pos + index + offset;
    }
    return found < 0;
  });
  if (found < 0) throw new Error(`Text not found: ${text}`);
  editor.prosemirrorView.dispatch(
    editor.prosemirrorState.tr.setSelection(TextSelection.create(doc, found)),
  );
}

describe("continueQuoteOnEnter", () => {
  it("splits a single-paragraph quote into one richQuote holding both halves and puts the caret at the second half", () => {
    const { editor, exportMarkdown } = createLoadedEditor("> 前半后半");

    placeCursor(editor, "后半", 0);
    expect(continueQuoteOnEnter(editor)).toBe(true);

    expect(editor.document).toHaveLength(1);
    expect(editor.document[0]?.type).toBe("richQuote");
    expect(editor.document[0]?.children?.map((child) => child.type)).toEqual(["paragraph", "paragraph"]);
    expect(exportMarkdown()).toBe("> 前半\n>\n> 后半\n");

    const selection = editor.prosemirrorState.selection;
    expect(selection.empty).toBe(true);
    expect(selection.$from.parent.type.name).toBe("paragraph");
    expect(selection.$from.parent.textContent).toBe("后半");
    expect(selection.$from.parentOffset).toBe(0);
  });

  it("leaves Enter at the start or end of the quote to BlockNote's default handling", () => {
    const atEnd = createLoadedEditor("> 前半后半");
    placeCursor(atEnd.editor, "后半", 2);
    expect(continueQuoteOnEnter(atEnd.editor)).toBe(false);
    expect(atEnd.editor.document[0]?.type).toBe("quote");

    const atStart = createLoadedEditor("> 前半后半");
    placeCursor(atStart.editor, "前半", 0);
    expect(continueQuoteOnEnter(atStart.editor)).toBe(false);
    expect(atStart.editor.document[0]?.type).toBe("quote");
  });

  it("ignores Enter outside a quote", () => {
    const { editor } = createLoadedEditor("正文段落");
    placeCursor(editor, "正文段落", 2);
    expect(continueQuoteOnEnter(editor)).toBe(false);
    expect(editor.document[0]?.type).toBe("paragraph");
  });
});