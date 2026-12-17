import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { closeHistory } from "@tiptap/pm/history";
import { TextSelection, type Command } from "@tiptap/pm/state";
import { addColumn, addRow, deleteColumn, deleteRow, isInTable, selectedRect, TableMap } from "@tiptap/pm/tables";
import type { NoteEditor } from "./note-editor-schema.js";
import "./table-tools.css";

function insert(editor: NoteEditor, axis: "row" | "column", append: boolean) {
  const view = editor.prosemirrorView;
  if (!editor.isEditable || !isInTable(view.state)) return;
  const rect = selectedRect(view.state);
  const row = axis === "row" ? (append ? rect.map.height : rect.bottom) : rect.top;
  const column = axis === "column" ? (append ? rect.map.width : rect.right) : rect.left;
  const tr = closeHistory(view.state.tr);
  if (axis === "row") addRow(tr, rect, row);
  else addColumn(tr, rect, column);
  const table = tr.doc.nodeAt(rect.tableStart - 1);
  if (!table) return;
  const pos = rect.tableStart + TableMap.get(table).positionAt(row, column, table);
  tr.setSelection(TextSelection.near(tr.doc.resolve(pos + 1)));
  view.dispatch(tr.scrollIntoView());
  view.focus();
}

export function TableTools({ editor }: { readonly editor: NoteEditor }) {
  const { t } = useTranslation();
  const [target, setTarget] = useState<HTMLElement | null>(null);
  useEffect(() => {
    function refresh() {
      const view = editor.prosemirrorView;
      const node = isInTable(view.state)
        ? view.nodeDOM(selectedRect(view.state).tableStart - 1) : null;
      setTarget(node instanceof HTMLElement ? node.querySelector<HTMLElement>(".table-widgets-container") : null);
    }
    refresh();
    const selection = editor.onSelectionChange(refresh);
    const changes = editor.onChange(refresh);
    return () => { selection(); changes(); };
  }, [editor]);
  if (!target || !isInTable(editor.prosemirrorState)) return null;
  const remove = (command: Command) => {
    const view = editor.prosemirrorView;
    if (editor.isEditable && isInTable(view.state)) {
      command(view.state, (tr) => view.dispatch(closeHistory(tr)));
      view.focus();
    }
  };
  return createPortal(
    <div contentEditable={false} className="note-table-tools" onMouseDown={(event) => event.preventDefault()}>
      <button type="button" className="note-table-add-row" aria-label={t("noteEditor.addRow")}
        title={t("noteEditor.addRow")} onClick={() => insert(editor, "row", true)}>+</button>
      <button type="button" className="note-table-add-col" aria-label={t("noteEditor.addColumn")}
        title={t("noteEditor.addColumn")} onClick={() => insert(editor, "column", true)}>+</button>
      <button type="button" onClick={() => insert(editor, "row", false)}>{t("noteEditor.rowAfter")}</button>
      <button type="button" onClick={() => insert(editor, "column", false)}>{t("noteEditor.columnAfter")}</button>
      <button type="button" aria-label={t("noteEditor.deleteRow")}
        onClick={() => remove(deleteRow)}>{t("noteEditor.shortDeleteRow")}</button>
      <button type="button" aria-label={t("noteEditor.deleteColumn")}
        onClick={() => remove(deleteColumn)}>{t("noteEditor.shortDeleteColumn")}</button>
    </div>, target,
  );
}
