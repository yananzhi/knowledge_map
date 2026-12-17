import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  NoteHistoryDetail,
  NoteHistoryEntry,
  NoteHistoryPage,
  NoteRestorePreview,
  NoteScope,
  NoteSnapshot,
} from "@knowledge-world/shared";
import {
  apiApplyNoteRestore,
  apiPreviewNoteRestore,
  apiReadNoteHistory,
  apiReadNoteHistoryDetail,
  NoteApiError,
} from "../../services/api/index.js";
import { createNoteRequestId } from "../../services/notes/request-id.js";
import "./NoteHistoryPanel.css";

export interface NoteHistoryPanelProps {
  readonly scope: NoteScope;
  readonly nodeId: string;
  readonly noteUid: string;
  readonly canRestore: boolean;
  readonly onClose: () => void;
  readonly onBeforeRestore: () => Promise<boolean>;
  readonly onRestored: (snapshot: NoteSnapshot) => void;
}

const SOURCE_KEYS: Readonly<Record<NoteHistoryEntry["source"], string>> = {
  manual: "note.sourceManual",
  scheduled: "note.sourceScheduled",
  ai: "note.sourceAi",
  restore: "note.sourceRestore",
  revert: "note.sourceRevert",
  import: "note.sourceImport",
  protect: "note.sourceProtect",
};

export function NoteHistoryPanel({
  scope,
  nodeId,
  noteUid,
  canRestore,
  onClose,
  onBeforeRestore,
  onRestored,
}: NoteHistoryPanelProps) {
  const { t } = useTranslation();
  const [entries, setEntries] = useState<readonly NoteHistoryEntry[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [selectedCommit, setSelectedCommit] = useState<string | null>(null);
  const [detail, setDetail] = useState<NoteHistoryDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");
  const [preview, setPreview] = useState<NoteRestorePreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState("");
  const [message, setMessage] = useState("");

  const loadPage = useCallback(async (cursor: string | null) => {
    setLoading(true);
    setError("");
    try {
      const page: NoteHistoryPage = await apiReadNoteHistory(scope, nodeId, noteUid, cursor);
      setEntries((current) => (cursor === null ? page.entries : [...current, ...page.entries]));
      setNextCursor(page.nextCursor);
    } catch (err) {
      setError(t("note.historyError", { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setLoading(false);
    }
  }, [nodeId, noteUid, scope, t]);

  useEffect(() => {
    void loadPage(null);
  }, [loadPage]);

  const selectEntry = useCallback(async (commit: string) => {
    setSelectedCommit(commit);
    setDetail(null);
    setPreview(null);
    setRestoreError("");
    setDetailError("");
    setDetailLoading(true);
    try {
      const loaded = await apiReadNoteHistoryDetail(scope, nodeId, noteUid, commit);
      setDetail(loaded);
    } catch (err) {
      setDetailError(t("note.historyError", { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setDetailLoading(false);
    }
  }, [nodeId, noteUid, scope, t]);

  const startPreview = useCallback(async () => {
    if (!detail || previewing) return;
    setPreviewing(true);
    setRestoreError("");
    try {
      const ready = await onBeforeRestore();
      if (!ready) {
        setRestoreError(t("note.saveFailed"));
        return;
      }
      const next = await apiPreviewNoteRestore(scope, nodeId, { noteUid, commit: detail.commit });
      setPreview(next);
    } catch (err) {
      setRestoreError(err instanceof Error ? err.message : String(err));
    } finally {
      setPreviewing(false);
    }
  }, [detail, nodeId, noteUid, onBeforeRestore, previewing, scope, t]);

  const confirmRestore = useCallback(async () => {
    if (!preview || restoring) return;
    setRestoring(true);
    setRestoreError("");
    try {
      const result = await apiApplyNoteRestore(scope, nodeId, {
        requestId: createNoteRequestId(),
        noteUid,
        baseRevision: preview.currentRevision,
        commit: preview.commit,
        previewToken: preview.previewToken,
        message: message.trim(),
      });
      onRestored(result.snapshot);
    } catch (err) {
      if (err instanceof NoteApiError && (err.code === "PREVIEW_STALE" || err.code === "NOTE_CONFLICT")) {
        setPreview(null);
      }
      setRestoreError(err instanceof Error ? err.message : String(err));
    } finally {
      setRestoring(false);
    }
  }, [message, nodeId, noteUid, onRestored, preview, restoring, scope]);

  return (
    <div className="note-history-overlay" role="presentation">
      <aside className="note-history-panel" role="dialog" aria-modal="true" aria-label={t("note.historyTitle")}>
        <header className="note-history-header">
          <h2>{t("note.historyTitle")}</h2>
          <button type="button" onClick={onClose}>{t("note.historyClose")}</button>
        </header>
        <div className="note-history-body">
          <div className="note-history-list">
            {loading && entries.length === 0 && <p role="status">{t("note.historyLoading")}</p>}
            {error && <p role="alert">{error}</p>}
            {!loading && entries.length === 0 && !error && <p>{t("note.historyEmpty")}</p>}
            {entries.map((entry) => (
              <button
                key={entry.commit}
                type="button"
                data-testid="note-history-item"
                className={entry.commit === selectedCommit ? "note-history-item selected" : "note-history-item"}
                onClick={() => void selectEntry(entry.commit)}
              >
                <span className="note-history-time">{new Date(entry.time).toLocaleString()}</span>
                <span className="note-history-summary">
                  {t(SOURCE_KEYS[entry.source])} · {entry.summary}
                </span>
              </button>
            ))}
            {nextCursor && (
              <button type="button" onClick={() => void loadPage(nextCursor)} disabled={loading}>
                {t("note.historyLoadMore")}
              </button>
            )}
          </div>
          <div className="note-history-detail">
            {detailLoading && <p role="status">{t("note.historyDetailLoading")}</p>}
            {detailError && <p role="alert">{detailError}</p>}
            {!detail && !detailLoading && (
              <p className="note-history-hint">{t("note.historyPreview")}</p>
            )}
            {detail && (
              <>
                <div className="note-history-detail-meta">
                  <strong>{new Date(detail.time).toLocaleString()}</strong>
                  <span>{t(SOURCE_KEYS[detail.source])}</span>
                  <span>{detail.summary}</span>
                </div>
                {!detail.canRestore && (
                  <p className="note-history-warning" role="alert">{t("note.historyMissingImages")}</p>
                )}
                <pre className="note-history-markdown" data-testid="note-history-markdown">{detail.markdown}</pre>
                {detail.assets.length > 0 && (
                  <p className="note-history-assets">{detail.assets.length} image(s)</p>
                )}
                {!preview && canRestore && detail.canRestore && (
                  <button
                    type="button"
                    className="note-history-primary"
                    onClick={() => void startPreview()}
                    disabled={previewing}
                  >
                    {previewing ? t("note.historyLoading") : t("note.historyRestore")}
                  </button>
                )}
                {preview && (
                  <div className="note-history-restore" data-testid="note-restore-preview">
                    <p>{t("note.historyRestoreExplain")}</p>
                    <label>
                      <span>{t("note.historyMessage")}</span>
                      <input
                        type="text"
                        value={message}
                        maxLength={120}
                        onChange={(event) => setMessage(event.currentTarget.value)}
                      />
                    </label>
                    {restoreError && <p role="alert">{restoreError}</p>}
                    <div className="note-history-restore-actions">
                      <button type="button" onClick={() => { setPreview(null); setRestoreError(""); }} disabled={restoring}>
                        {t("note.historyRestoreCancel")}
                      </button>
                      <button
                        type="button"
                        className="note-history-primary"
                        onClick={() => void confirmRestore()}
                        disabled={restoring}
                      >
                        {restoring ? t("note.historyRestoring") : t("note.historyRestoreConfirm")}
                      </button>
                    </div>
                  </div>
                )}
                {restoreError && !preview && <p role="alert">{restoreError}</p>}
              </>
            )}
          </div>
        </div>
      </aside>
    </div>
  );
}
