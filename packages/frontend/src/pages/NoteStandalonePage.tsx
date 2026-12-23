import { useEffect, useMemo } from "react";
import type { NoteStandaloneLocation } from "../utils/note-standalone-url.js";
import { parseNoteStandaloneParams } from "../utils/note-standalone-url.js";
import { NoteViewer } from "../components/NoteViewer/NoteViewer.js";
import { useTranslation } from "react-i18next";
import "./NoteStandalonePage.css";

function NoteStandaloneInvalid() {
  const { t } = useTranslation();
  useEffect(() => {
    document.title = t("note.badge");
  }, [t]);
  return (
    <div className="note-standalone" data-testid="note-standalone">
      <div
        className="note-standalone-state note-standalone-state-error"
        role="alert"
        data-testid="note-standalone-invalid"
      >
        {t("note.standaloneInvalidLink")}
      </div>
    </div>
  );
}

function NoteStandaloneContent({ location }: { readonly location: NoteStandaloneLocation }) {
  const { scope, nodeId, noteUid } = location;
  return (
    <div className="note-standalone" data-testid="note-standalone">
      <NoteViewer
        scope={scope}
        nodeId={nodeId}
        noteUid={noteUid}
        active
        syncDocumentTitle
      />
    </div>
  );
}

/**
 * Standalone note page (`/note?...`).
 *
 * Opened by TabBar's "open in browser" menu item via `window.open` (Electron
 * forwards http(s) URLs to the system browser). Reuses the full NoteViewer so
 * the note is editable (save, drafts, history, conflict handling, images) in
 * its own browser tab; link-reference notes remain read-only.
 */
export function NoteStandalonePage() {
  const location = useMemo(
    () => parseNoteStandaloneParams(window.location.search),
    [],
  );
  if (!location) return <NoteStandaloneInvalid />;
  return <NoteStandaloneContent location={location} />;
}
