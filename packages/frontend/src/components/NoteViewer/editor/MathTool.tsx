import { useState } from "react";
import { useTranslation } from "react-i18next";
import { LatexSourceInput } from "./LatexSourceInput.js";
import { NoteDialog } from "./NoteDialog.js";
import { MathPreview, type NoteEditor } from "./note-editor-schema.js";

export function MathTool({ editor }: { readonly editor: NoteEditor }) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<string | null>(null);
  const [display, setDisplay] = useState(false);
  const anchor = draft === null ? undefined : editor.getTextCursorPosition().block;
  const canInline = anchor?.type === "paragraph" || anchor?.type === "heading";
  const block = display || !canInline;
  return <>
    <button type="button" aria-label={t("noteEditor.insertMath")} onMouseDown={(event) => event.preventDefault()}
      onClick={() => { setDisplay(false); setDraft(""); }}>{t("noteEditor.math")}</button>
    {draft !== null && anchor && <NoteDialog title={t("noteEditor.insertMath")} onClose={() => setDraft(null)}>
      <form onSubmit={(event) => {
        event.preventDefault();
        const formula = draft.trim();
        if (!formula || !editor.isEditable) return;
        if (block) {
          editor.insertBlocks([{ type: "math", props: { formula } }], anchor, "after");
        } else {
          editor.insertInlineContent([{ type: "inlineMath", props: { formula } }]);
        }
        event.currentTarget.closest("dialog")?.close();
        setDraft(null);
        editor.focus();
      }}>
        <label>LaTeX<LatexSourceInput value={draft} onValueChange={setDraft}
          placeholder="x^2 + y^2" required /></label>
        <label className="note-math-mode"><input type="checkbox" checked={block} disabled={!canInline}
          onChange={(event) => setDisplay(event.currentTarget.checked)} />{t("noteEditor.displayMath")}</label>
        <MathPreview formula={draft} displayMode={block} />
        <button type="submit" disabled={!draft.trim()}>{t("noteEditor.insert")}</button>
      </form>
    </NoteDialog>}
  </>;
}
