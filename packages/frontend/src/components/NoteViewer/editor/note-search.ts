import { createExtension } from "@blocknote/core";
import type { Node } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { closeHistory } from "@tiptap/pm/history";
import type { NoteEditor } from "./note-editor-schema.js";

interface Hit { readonly from: number; readonly to: number }

const highlights = new PluginKey<DecorationSet>("note-search");
export const searchExtension = createExtension({
  key: "note-search",
  prosemirrorPlugins: [new Plugin<DecorationSet>({
    key: highlights,
    state: {
      init: () => DecorationSet.empty,
      apply(tr, previous) {
        const update = tr.getMeta(highlights);
        if (update instanceof DecorationSet) return update;
        return tr.docChanged ? DecorationSet.empty : previous;
      },
    },
    props: { decorations: (state) => highlights.getState(state) },
  })],
});

export function findText(doc: Node, query: string) {
  const hits: Hit[] = [];
  if (!query) return hits;
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    // Keep offsets aligned across marks, without matching through a formula or a line break.
    const text = node.textBetween(0, node.content.size, "", "\u0000");
    for (let index = text.indexOf(query); index >= 0; index = text.indexOf(query, index + query.length)) {
      const from = pos + 1 + index;
      hits.push({ from, to: from + query.length });
    }
    return false;
  });
  return hits;
}

export function highlight(editor: NoteEditor, hits: readonly Hit[], index: number) {
  const view = editor.prosemirrorView;
  if (!view || view.isDestroyed) return;
  const marks = hits.map(({ from, to }, i) => Decoration.inline(from, to, {
    class: i === index ? "note-search-hit note-search-current" : "note-search-hit",
  }));
  view.dispatch(view.state.tr.setMeta(highlights, DecorationSet.create(view.state.doc, marks)));
  view.dom.querySelector(".note-search-current")?.scrollIntoView({ block: "center", inline: "nearest" });
}

export function replaceHits(editor: NoteEditor, doc: Node, hits: readonly Hit[], text: string) {
  const view = editor.prosemirrorView;
  if (!editor.isEditable || view.state.doc !== doc || !hits.length) return;
  const tr = closeHistory(view.state.tr);
  for (const { from, to } of [...hits].reverse()) tr.insertText(text, from, to);
  view.dispatch(tr);
}
