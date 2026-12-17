import { useTranslation } from "react-i18next";
import type { NoteEditor } from "./note-editor-schema.js";
import { NoteDialog } from "./NoteDialog.js";

export function TableDialog({ editor, onClose }: { readonly editor: NoteEditor; readonly onClose: () => void }) {
  const { t } = useTranslation();
  return (
    <NoteDialog title={t("noteEditor.insertTable")} onClose={onClose}>
      <form onSubmit={(event) => {
        event.preventDefault();
        if (!editor.isEditable) return;
        const data = new FormData(event.currentTarget);
        const height = Number(data.get("rows"));
        const width = Number(data.get("columns"));
        const anchor = editor.getTextCursorPosition().block;
        const rows = Array.from({ length: height }, () => ({ cells: Array<string>(width).fill("") }));
        const table = { type: "table", content: { type: "tableContent", rows } } as const;
        const inserted = anchor.type === "paragraph" && !anchor.content.length && !anchor.children.length
          ? editor.updateBlock(anchor, table)
          : editor.insertBlocks([table], anchor, "after")[0];
        editor.setTextCursorPosition(inserted, "start");
        event.currentTarget.closest("dialog")?.close();
        onClose();
      }}>
        <label>{t("noteEditor.rows")}<input name="rows" type="number" min={1} max={100} defaultValue={2} required /></label>
        <label>{t("noteEditor.columns")}<input name="columns" type="number" min={1} max={30} defaultValue={3} required /></label>
        <button type="submit">{t("noteEditor.insert")}</button>
      </form>
    </NoteDialog>
  );
}
