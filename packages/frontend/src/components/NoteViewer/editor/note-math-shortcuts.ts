import { createExtension } from "@blocknote/core";
import type { NoteEditor } from "./note-editor-schema.js";

const DISPLAY_MATH_BLOCK_TYPES: ReadonlySet<string> = new Set(["paragraph", "heading"]);

function canUseEditor(editor: NoteEditor): boolean {
  const view = editor.prosemirrorView;
  return Boolean(view) && !view.isDestroyed && view.editable && editor.isEditable;
}

/**
 * Typing `$$` on its own paragraph and pressing Enter starts a display math
 * block: the paragraph becomes an empty `math` block, whose editor UI opens
 * straight into the LaTeX source input.
 *
 * Returns false for every other Enter, leaving BlockNote's default handling in
 * charge.
 */
export function startDisplayMathOnEnter(editor: NoteEditor): boolean {
  if (!canUseEditor(editor)) return false;
  const { state } = editor.prosemirrorView;
  const { selection } = state;
  if (!selection.empty) return false;

  const paragraph = selection.$from.parent;
  if (paragraph.type.name !== "paragraph") return false;
  if (paragraph.textContent.trim() !== "$$") return false;

  const block = editor.getTextCursorPosition().block;
  editor.updateBlock(block, { type: "math", props: { formula: "" } });
  return true;
}

/**
 * Ctrl/⌘+Shift+M: turn the selected text into math.
 *
 * A selection that covers a whole paragraph or heading becomes a display math
 * block; any other selection (a word or phrase inside a block) becomes an
 * inline formula. With nothing selected, an empty display math block is
 * inserted after the current block.
 *
 * Returns false when the selection cannot be converted (code blocks, selections
 * spanning several blocks, read-only editor).
 */
export function convertSelectionToMath(editor: NoteEditor): boolean {
  if (!canUseEditor(editor)) return false;
  const { state } = editor.prosemirrorView;
  const { selection } = state;

  if (selection.empty) {
    return insertEmptyDisplayMathBlock(editor);
  }

  const { $from, $to } = selection;
  if (!$from.sameParent($to)) return false;
  const parent = $from.parent;
  if (!parent.inlineContent || parent.type.spec.code) return false;

  const formula = state.doc.textBetween(selection.from, selection.to).trim();
  if (!formula) return false;

  const wholeBlock = $from.parentOffset === 0 && $to.parentOffset === parent.content.size;
  if (wholeBlock && DISPLAY_MATH_BLOCK_TYPES.has(parent.type.name)) {
    const block = editor.getTextCursorPosition().block;
    editor.updateBlock(block, { type: "math", props: { formula } });
    return true;
  }

  editor.insertInlineContent([{ type: "inlineMath", props: { formula } }], { updateSelection: true });
  return true;
}

function insertEmptyDisplayMathBlock(editor: NoteEditor): boolean {
  const anchor = editor.getTextCursorPosition().block;
  const inserted = anchor.type === "paragraph" && anchor.content.length === 0 && anchor.children.length === 0
    ? editor.updateBlock(anchor, { type: "math", props: { formula: "" } })
    : editor.insertBlocks([{ type: "math", props: { formula: "" } }], anchor, "after")[0];
  if (!inserted) return false;
  editor.setTextCursorPosition(inserted, "start");
  return true;
}

export const mathShortcutExtension = createExtension({
  key: "note-math-shortcuts",
  keyboardShortcuts: {
    Enter: ({ editor, event }) => {
      if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return false;
      return startDisplayMathOnEnter(editor as NoteEditor);
    },
    "Mod-Shift-m": ({ editor }) => convertSelectionToMath(editor as NoteEditor),
    "Ctrl-Shift-m": ({ editor }) => convertSelectionToMath(editor as NoteEditor),
  },
});