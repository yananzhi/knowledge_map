import { useEditorState } from "@blocknote/react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { NoteDialog } from "./NoteDialog.js";
import type { NoteEditor } from "./note-editor-schema.js";

function validLink(url: string) {
  return /^(https?:\/\/|mailto:)/i.test(url) && !/\s/.test(url) && URL.canParse(url);
}

export function LinkTool({ editor }: { readonly editor: NoteEditor }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState(false);
  const enabled = useEditorState({ editor, selector: () => {
    const { $from, $to } = editor.prosemirrorState.selection;
    return $from.sameParent($to) && $from.parent.inlineContent && !$from.parent.type.spec.code
      && !editor.getActiveStyles().code;
  } });
  const { from, to, empty } = editor.prosemirrorState.selection;
  const current = open ? editor.getLinkMarkAtPos(from) : undefined;
  const link = current && to <= current.to ? current : undefined;
  const close = () => {
    setError(false);
    setOpen(false);
    requestAnimationFrame(() => editor.focus());
  };
  return <>
    <button type="button" disabled={!enabled} onMouseDown={(event) => event.preventDefault()}
      onClick={() => setOpen(true)}>{t("noteEditor.link")}</button>
    {open && <NoteDialog title={t("noteEditor.link")} onClose={close}>
      <form onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const url = String(data.get("url")).trim();
        if (!validLink(url)) { setError(true); return; }
        if (link) editor.editLink(url, link.text, link.from);
        else editor.createLink(url, empty ? String(data.get("label")).trim() || url : undefined);
        close();
      }}>
        <label>{t("noteEditor.href")}<input name="url" required defaultValue={link?.href}
          placeholder="https://" onChange={() => setError(false)} /></label>
        {error && <span role="alert">{t("noteEditor.badLink")}</span>}
        {!link && empty && <label>{t("noteEditor.linkText")}<input name="label" /></label>}
        <button type="submit">{t("noteEditor.apply")}</button>
        {link && <button type="button" onClick={() => { editor.deleteLink(link.from); close(); }}>
          {t("noteEditor.unlink")}
        </button>}
      </form>
    </NoteDialog>}
  </>;
}
