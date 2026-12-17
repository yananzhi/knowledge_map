import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { NoteCreateResult, NoteScope } from "@knowledge-world/shared";
import { apiCreateNote, NoteApiError } from "../../services/api/index.js";
import { createNoteRequestId } from "../../services/notes/request-id.js";
import "./NoteCreateDialog.css";

export interface NoteCreateDialogProps {
  readonly scope: NoteScope;
  readonly parentId: string;
  readonly parentLabel: string;
  readonly onCreated: (result: NoteCreateResult) => void;
  readonly onCancel: () => void;
}

export function NoteCreateDialog({ scope, parentId, parentLabel, onCreated, onCancel }: NoteCreateDialogProps) {
  const { t } = useTranslation();
  const [label, setLabel] = useState(t("note.defaultName"));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [suggestedLabel, setSuggestedLabel] = useState<string | null>(null);
  const requestIdRef = useRef(createNoteRequestId());
  const inputRef = useRef<HTMLInputElement | null>(null);
  const confirmedRef = useRef(false);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) {
        event.preventDefault();
        if (!confirmedRef.current) onCancel();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, onCancel]);

  const submit = async (name: string = label) => {
    const trimmed = name.trim();
    if (!trimmed) {
      setError(t("note.createBlank"));
      return;
    }
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await apiCreateNote(scope, {
        parentId,
        label: trimmed,
        requestId: requestIdRef.current,
      });
      confirmedRef.current = true;
      onCreated(result);
    } catch (err) {
      if (err instanceof NoteApiError && err.code === "DUPLICATE_LABEL" && err.suggestedLabel) {
        setSuggestedLabel(err.suggestedLabel);
        setError(t("note.createDuplicate", { suggested: err.suggestedLabel }));
      } else {
        setError(t("note.createFailed", { error: err instanceof Error ? err.message : String(err) }));
      }
      setBusy(false);
    }
  };

  const useSuggested = () => {
    if (suggestedLabel === null) return;
    setLabel(suggestedLabel);
    setSuggestedLabel(null);
    setError("");
    requestIdRef.current = createNoteRequestId();
  };

  return (
    <div className="note-create-backdrop" role="presentation" onClick={() => { if (!busy) onCancel(); }}>
      <div
        className="note-create-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="note-create-title"
        onClick={(event) => event.stopPropagation()}
      >
        <h2 id="note-create-title">{t("note.createTitle")}</h2>
        <p className="note-create-position">{t("note.createPosition", { path: parentLabel || "根" })}</p>
        <label className="note-create-label">
          <span>{t("note.createTitle")}</span>
          <input
            ref={inputRef}
            type="text"
            value={label}
            maxLength={160}
            placeholder={t("note.createNamePlaceholder")}
            disabled={busy}
            onChange={(event) => {
              setLabel(event.currentTarget.value);
              setSuggestedLabel(null);
              setError("");
              requestIdRef.current = createNoteRequestId();
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                if (!event.nativeEvent.isComposing) void submit();
              }
            }}
          />
        </label>
        {error && (
          <p className="note-create-error" role="alert">
            {error}
            {suggestedLabel !== null && (
              <button type="button" className="note-create-suggest" onClick={useSuggested}>
                {t("note.useSuggested")}
              </button>
            )}
          </p>
        )}
        <div className="note-create-actions">
          <button type="button" onClick={onCancel} disabled={busy}>{t("note.createCancel")}</button>
          <button type="button" className="note-create-primary" onClick={() => void submit()} disabled={busy}>
            {t("note.createConfirm")}
          </button>
        </div>
      </div>
    </div>
  );
}
