import { createExtension } from "@blocknote/core";
import type { Node } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import i18n from "../../../i18n/index.js";
import { copyNoteText, copyStatus } from "./note-copy.js";

function codeButtons(doc: Node) {
  const buttons: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name === "codeBlock") {
      buttons.push(Decoration.widget(pos, (view, getPos) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "note-copy-code";
        const label = i18n.t("noteEditor.copyCode");
        button.textContent = label;
        button.setAttribute("aria-live", "polite");
        button.onmousedown = (event) => event.preventDefault();
        button.onclick = async () => {
          const start = getPos();
          if (start === undefined) return;
          const current = view.state.doc.nodeAt(start);
          if (current?.type.name !== "codeBlock") return;
          button.textContent = copyStatus(await copyNoteText(current.textContent));
          window.setTimeout(() => { button.textContent = label; }, 2000);
        };
        return button;
      }, { side: -1, key: "note-copy-code", stopEvent: () => true }));
    }
    return !node.isTextblock;
  });
  return DecorationSet.create(doc, buttons);
}

const key = new PluginKey<DecorationSet>("note-code-copy");
export const codeCopyExtension = createExtension({
  key: "note-code-copy",
  prosemirrorPlugins: [new Plugin<DecorationSet>({
    key,
    state: {
      init: (_, state) => codeButtons(state.doc),
      apply: (tr, previous) => tr.docChanged ? codeButtons(tr.doc) : previous,
    },
    props: { decorations: (state) => key.getState(state) },
  })],
});
