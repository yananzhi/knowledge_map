import { createExtension } from "@blocknote/core";
import { TextSelection } from "@tiptap/pm/state";
import type { NoteEditor } from "./note-editor-schema.js";
import { createBlockId } from "./note-block-id.js";

const QUOTE_TYPE = "quote";

/**
 * Enter in the middle of a single-paragraph quote (`quote` block) would split
 * it into a quote block followed by a plain paragraph outside the quote.
 * Instead, turn the quote into one multi-block quote (`richQuote`) whose two
 * paragraphs hold the text before and after the caret, so both halves stay in
 * the same quote.
 *
 * Returns false for every other Enter (start/end of the quote, empty quote,
 * non-empty selection), leaving BlockNote's default handling in charge.
 */
export function continueQuoteOnEnter(editor: NoteEditor): boolean {
  const view = editor.prosemirrorView;
  if (!view || view.isDestroyed || !view.editable) return false;

  const { state } = view;
  const { selection } = state;
  if (!selection.empty) return false;

  const { $from } = selection;
  const quoteNode = $from.parent;
  if (quoteNode.type.name !== QUOTE_TYPE) return false;

  const offset = $from.parentOffset;
  if (offset <= 0 || offset >= quoteNode.content.size) return false;

  const containerDepth = $from.depth - 1;
  if (containerDepth < 1) return false;
  const containerNode = $from.node(containerDepth);
  if (containerNode.type.name !== "blockContainer") return false;

  const { schema } = state;
  const paragraphBefore = schema.nodes.paragraph.create(undefined, quoteNode.content.cut(0, offset));
  const paragraphAfter = schema.nodes.paragraph.create(undefined, quoteNode.content.cut(offset));
  const firstContainer = schema.nodes.blockContainer.create(
    { ...containerNode.attrs, id: createBlockId() },
    paragraphBefore,
  );
  const secondContainer = schema.nodes.blockContainer.create(
    { ...containerNode.attrs, id: createBlockId() },
    paragraphAfter,
  );
  const richQuoteNode = schema.nodes.richQuote.create();
  const groupNode = schema.nodes.blockGroup.create(undefined, [firstContainer, secondContainer]);

  const contentStart = $from.before(containerDepth) + 1;
  const contentEnd = $from.before(containerDepth) + containerNode.nodeSize - 1;
  // richQuote + blockGroup open token + first container + second container open token + paragraph open token.
  const secondParagraphStart = contentStart + richQuoteNode.nodeSize + 1 + firstContainer.nodeSize + 1 + 1;

  const tr = state.tr.replaceWith(contentStart, contentEnd, [richQuoteNode, groupNode]);
  tr.setSelection(TextSelection.create(tr.doc, secondParagraphStart)).scrollIntoView();
  view.dispatch(tr);
  return true;
}

export const quoteEnterExtension = createExtension({
  key: "note-quote-enter",
  keyboardShortcuts: {
    Enter: ({ editor, event }) => {
      if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return false;
      return continueQuoteOnEnter(editor as NoteEditor);
    },
  },
});