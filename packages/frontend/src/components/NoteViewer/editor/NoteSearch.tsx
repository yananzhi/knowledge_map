import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { findText, highlight, replaceHits } from "./note-search.js";
import type { NoteEditor } from "./note-editor-schema.js";

interface Props {
  readonly editor: NoteEditor;
  readonly readOnly: boolean;
  readonly onClose: () => void;
}

export function NoteSearch({ editor, readOnly, onClose }: Props) {
  const { t } = useTranslation();
  const [doc, setDoc] = useState(editor.prosemirrorState.doc);
  const [query, setQuery] = useState("");
  const [replacement, setReplacement] = useState("");
  const [position, setPosition] = useState(0);
  const hits = useMemo(() => findText(doc, query), [doc, query]);
  const index = hits.length ? position % hits.length : 0;
  const move = (by: number) => setPosition(index + by + hits.length);

  useEffect(() => {
    const unsubscribe = editor.onChange(() => setDoc(editor.prosemirrorState.doc));
    return () => { unsubscribe(); highlight(editor, [], 0); };
  }, [editor]);
  useEffect(() => {
    if (doc === editor.prosemirrorState.doc) highlight(editor, hits, index);
  }, [editor, doc, hits, index]);

  return <div className="note-search" role="search" onKeyDown={(event) => {
    if (event.key === "Escape") { event.stopPropagation(); onClose(); }
    if (event.key === "Enter" && event.target instanceof HTMLInputElement && !event.nativeEvent.isComposing) {
      event.preventDefault();
      move(event.shiftKey ? -1 : 1);
    }
  }}>
    <input autoFocus value={query} aria-label={t("noteEditor.findText")} placeholder={t("noteEditor.findText")}
      onChange={(event) => { setQuery(event.currentTarget.value); setPosition(0); }} />
    <output>{hits.length ? index + 1 : 0}/{hits.length}</output>
    <button type="button" aria-label={t("noteEditor.prevHit")} onClick={() => move(-1)} disabled={!hits.length}>↑</button>
    <button type="button" aria-label={t("noteEditor.nextHit")} onClick={() => move(1)} disabled={!hits.length}>↓</button>
    {!readOnly && <>
      <input value={replacement} aria-label={t("noteEditor.replaceWith")} placeholder={t("noteEditor.replaceWith")}
        onChange={(event) => setReplacement(event.currentTarget.value)} />
      <button type="button" disabled={!hits.length}
        onClick={() => replaceHits(editor, doc, [hits[index]], replacement)}>{t("noteEditor.replace")}</button>
      <button type="button" disabled={!hits.length}
        onClick={() => replaceHits(editor, doc, hits, replacement)}>{t("noteEditor.replaceAll")}</button>
    </>}
    <button type="button" aria-label={t("noteEditor.helpClose")} onClick={onClose}>×</button>
  </div>;
}
