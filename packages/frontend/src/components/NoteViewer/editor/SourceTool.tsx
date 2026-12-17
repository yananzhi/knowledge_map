import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { NoteEditorAdapter, NoteMarkdownReadResult } from "./note-editor-adapter.js";
import { NoteDialog } from "./NoteDialog.js";
import { copyNoteText, copyStatus } from "./note-copy.js";

export function SourceTool({ adapter }: { readonly adapter: NoteEditorAdapter }) {
  const { t } = useTranslation();
  const [snapshot, setSnapshot] = useState<NoteMarkdownReadResult | null>(null);
  const [status, setStatus] = useState("");
  return <>
    <button type="button" aria-label={t("noteEditor.source")} onClick={() => {
      setStatus("");
      setSnapshot(adapter.readMarkdown());
    }}>Markdown</button>
    {snapshot && <NoteDialog title={t("noteEditor.source")} onClose={() => setSnapshot(null)}>
      {snapshot.status === "blocked" ? <p role="alert">{snapshot.reason}</p> : <>
        <textarea className="note-source" readOnly value={snapshot.markdown} spellCheck={false}
          aria-label={t("noteEditor.source")} />
        <button type="button" onClick={async () => {
          setStatus(copyStatus(await copyNoteText(snapshot.markdown)));
        }}>{t("noteEditor.copyAll")}</button>
        <span role="status">{status}</span>
      </>}
    </NoteDialog>}
  </>;
}
