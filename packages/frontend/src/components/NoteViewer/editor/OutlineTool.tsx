import { TextSelection } from "@tiptap/pm/state";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { NoteEditor } from "./note-editor-schema.js";
import { NoteDialog } from "./NoteDialog.js";

function collectHeadings(editor: NoteEditor) {
  const entries: { pos: number; level: number; text: string }[] = [];
  editor.prosemirrorState.doc.descendants((node, pos) => {
    if (node.type.name === "heading") {
      const text = node.textBetween(0, node.content.size, "", (leaf) => leaf.attrs.formula ?? "").trim();
      entries.push({ pos, text, level: Number(node.attrs.level) });
    }
    return !node.isTextblock;
  });
  return entries;
}

export function OutlineTool({ editor }: { readonly editor: NoteEditor }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const entries = open ? collectHeadings(editor) : [];
  return <>
    <button type="button" onClick={() => setOpen(true)}>{t("noteEditor.outline")}</button>
    {open && <NoteDialog title={t("noteEditor.outline")} onClose={() => setOpen(false)}>
      {!entries.length && <p>{t("noteEditor.noHeadings")}</p>}
      <nav className="note-outline">
        {entries.map(({ pos, level, text }) => (
          <button type="button" key={pos} style={{ paddingInlineStart: level * 12 }}
            onClick={(event) => {
              event.currentTarget.closest("dialog")?.close();
              setOpen(false);
              const node = editor.prosemirrorView.nodeDOM(pos);
              if (editor.isEditable) {
                editor.prosemirrorView.dispatch(editor.prosemirrorState.tr.setSelection(
                  TextSelection.create(editor.prosemirrorState.doc, pos + 1),
                ));
                editor.focus();
              }
              if (node instanceof HTMLElement) node.scrollIntoView({ block: "center" });
            }}>{text || t("noteEditor.untitled")}</button>
        ))}
      </nav>
    </NoteDialog>}
  </>;
}
