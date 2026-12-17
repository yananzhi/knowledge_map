import type {
  NoteMergeChoice,
  NoteMergeResolution,
  NoteProposalConflict,
} from "@knowledge-world/shared";
import { useTranslation } from "react-i18next";
import type { NoteProposalResolutions } from "../../services/notes/note-proposal-resolution.js";

export interface NoteProposalConflictReviewProps {
  readonly conflicts: readonly NoteProposalConflict[];
  readonly resolutions: NoteProposalResolutions;
  readonly disabled: boolean;
  readonly onChange: (conflictId: string, resolution: NoteMergeResolution) => void;
  readonly onConfirm: () => void;
  readonly onRecompare: () => void;
  readonly onDefer: () => void;
  readonly onDismiss: () => void;
}

const CHOICES: readonly { value: NoteMergeChoice; labelKey: string }[] = [
  { value: "keep_current", labelKey: "chat.noteProposalChoiceKeepCurrent" },
  { value: "take_proposal", labelKey: "chat.noteProposalChoiceTakeProposal" },
  { value: "keep_both", labelKey: "chat.noteProposalChoiceKeepBoth" },
  { value: "manual", labelKey: "chat.noteProposalChoiceManual" },
];

function ConflictBlock({
  role,
  label,
  value,
}: {
  readonly role: "base" | "current" | "proposed";
  readonly label: string;
  readonly value: string;
}) {
  return (
    <div data-testid={`note-proposal-conflict-${role}`} style={{ marginTop: 4 }}>
      <div style={{ fontSize: 11, color: "#6b8195" }}>{label}</div>
      <pre
        style={{
          margin: "2px 0 0",
          padding: "4px 6px",
          borderRadius: 4,
          backgroundColor: "#f5f8fb",
          whiteSpace: "pre-wrap",
          wordBreak: "break-word",
          fontFamily: "inherit",
          fontSize: 12,
        }}
      >
        {value}
      </pre>
    </div>
  );
}

export function NoteProposalConflictReview({
  conflicts,
  resolutions,
  disabled,
  onChange,
  onConfirm,
  onRecompare,
  onDefer,
  onDismiss,
}: NoteProposalConflictReviewProps) {
  const { t } = useTranslation();
  if (conflicts.length === 0) return null;

  return (
    <div data-testid="note-proposal-conflicts" style={{ marginTop: 6 }}>
      <div style={{ fontWeight: 600, marginBottom: 4 }}>
        {t("chat.noteProposalConflictsTitle", { count: conflicts.length })}
      </div>
      {conflicts.map((conflict, index) => {
        const selected = resolutions[conflict.id]?.choice ?? "keep_current";
        const manualMarkdown = resolutions[conflict.id]?.markdown ?? conflict.current;
        return (
          <div
            key={conflict.id}
            data-testid="note-proposal-conflict"
            data-conflict-id={conflict.id}
            style={{
              marginBottom: 6,
              padding: 6,
              border: "1px solid #e1e8ef",
              borderRadius: 4,
            }}
          >
            <div style={{ fontSize: 11, color: "#6b8195" }}>
              {t("chat.noteProposalConflictIndex", { index: index + 1 })}
            </div>
            <ConflictBlock
              role="base"
              label={t("chat.noteProposalConflictBase")}
              value={conflict.base}
            />
            <ConflictBlock
              role="current"
              label={t("chat.noteProposalConflictCurrent")}
              value={conflict.current}
            />
            <ConflictBlock
              role="proposed"
              label={t("chat.noteProposalConflictProposed")}
              value={conflict.proposed}
            />
            <div
              role="radiogroup"
              aria-label={t("chat.noteProposalConflictIndex", { index: index + 1 })}
              style={{ display: "flex", gap: 10, flexWrap: "wrap", marginTop: 6 }}
            >
              {CHOICES.map((choice) => (
                <label
                  key={choice.value}
                  style={{ display: "flex", alignItems: "center", gap: 4 }}
                >
                  <input
                    type="radio"
                    name={`note-proposal-conflict-${conflict.id}`}
                    value={choice.value}
                    checked={selected === choice.value}
                    disabled={disabled}
                    data-testid={`note-proposal-choice-${choice.value}`}
                    onChange={() => {
                      if (choice.value === "manual") {
                        onChange(conflict.id, {
                          choice: "manual",
                          markdown: manualMarkdown,
                        });
                      } else {
                        onChange(conflict.id, { choice: choice.value });
                      }
                    }}
                  />
                  <span>{t(choice.labelKey)}</span>
                </label>
              ))}
            </div>
            {selected === "manual" && (
              <label style={{ display: "block", marginTop: 6 }}>
                <span style={{ display: "block", fontSize: 11, color: "#6b8195" }}>
                  {t("chat.noteProposalManualLabel")}
                </span>
                <textarea
                  value={manualMarkdown}
                  disabled={disabled}
                  data-testid={`note-proposal-manual-${conflict.id}`}
                  onChange={(event) => onChange(conflict.id, {
                    choice: "manual",
                    markdown: event.target.value,
                  })}
                  style={{
                    boxSizing: "border-box",
                    width: "100%",
                    minHeight: 60,
                    marginTop: 2,
                    padding: 6,
                    border: "1px solid #c6d7e6",
                    borderRadius: 4,
                    fontFamily: "inherit",
                    fontSize: 12,
                  }}
                />
              </label>
            )}
          </div>
        );
      })}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 8 }}>
        <button
          type="button"
          data-testid="note-proposal-recompare"
          onClick={onRecompare}
          disabled={disabled}
          style={{
            padding: "2px 8px",
            border: "1px solid #c6d7e6",
            borderRadius: 4,
            backgroundColor: "#fff",
            color: "#45657f",
            fontSize: 12,
            cursor: disabled ? "default" : "pointer",
          }}
        >
          {t("chat.noteProposalRecompare")}
        </button>
        <button
          type="button"
          data-testid="note-proposal-defer"
          onClick={onDefer}
          disabled={disabled}
          style={{
            padding: "2px 8px",
            border: "1px solid #c6d7e6",
            borderRadius: 4,
            backgroundColor: "#fff",
            color: "#45657f",
            fontSize: 12,
            cursor: disabled ? "default" : "pointer",
          }}
        >
          {t("chat.noteProposalDefer")}
        </button>
        <button
          type="button"
          data-testid="note-proposal-dismiss"
          onClick={onDismiss}
          disabled={disabled}
          style={{
            padding: "2px 8px",
            border: "1px solid #e2c4c4",
            borderRadius: 4,
            backgroundColor: "#fff8f8",
            color: "#9a4a4a",
            fontSize: 12,
            cursor: disabled ? "default" : "pointer",
          }}
        >
          {t("chat.noteProposalDismiss")}
        </button>
        <button
          type="button"
          data-testid="note-proposal-confirm"
          onClick={onConfirm}
          disabled={disabled}
          style={{
            padding: "2px 8px",
            border: "1px solid #a9c6df",
            borderRadius: 4,
            backgroundColor: "#eef6fd",
            color: "#2f5b7f",
            fontSize: 12,
            cursor: disabled ? "default" : "pointer",
          }}
        >
          {t("chat.noteProposalConfirm")}
        </button>
      </div>
    </div>
  );
}
