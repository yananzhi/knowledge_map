import { useState } from "react";
import { useTranslation } from "react-i18next";
import { MathDialog } from "./MathDialog.js";
import type { NoteBlock, NoteEditor } from "./note-editor-schema.js";

export function MathTool({ editor }: { readonly editor: NoteEditor }) {
  const { t } = useTranslation();
  const [anchor, setAnchor] = useState<NoteBlock | null>(null);

  const close = () => {
    setAnchor(null);
    editor.focus();
  };

  return <>
    <button type="button" aria-label={t("noteEditor.insertMath")} aria-haspopup="dialog"
      title={`${t("noteEditor.insertMath")} · ${t("noteEditor.shortcuts.mathBlock")} ($$ + Enter)`}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => setAnchor(editor.getTextCursorPosition().block)}>
      {t("noteEditor.math")}
    </button>
    {anchor && <MathDialog
      kind="insert"
      canInline={anchor.type === "paragraph" || anchor.type === "heading"}
      onCancel={close}
      onApply={(formula, display) => {
        if (editor.isEditable && editor.getBlock(anchor.id)) {
          if (display) {
            editor.insertBlocks([{ type: "math", props: { formula } }], anchor, "after");
          } else {
            editor.insertInlineContent([{ type: "inlineMath", props: { formula } }]);
          }
        }
        close();
      }}
    />}
  </>;
}
