import { useState } from "react";
import { useTranslation } from "react-i18next";
import { SelectionPromptsPutBodySchema, defaultSelectionPrompts, type SelectionPrompt } from "@knowledge-world/shared";
import { apiPutSelectionPrompts } from "../../services/api/selection-prompts.js";

interface SelectionPresetManagerProps {
  userId: string;
  initialPresets: readonly SelectionPrompt[];
  onSaved: (prompts: SelectionPrompt[]) => void;
  onCancel: () => void;
}

let presetIdCounter = 0;

function nextPresetId(): string {
  presetIdCounter += 1;
  return `p-${Date.now().toString(36)}-${presetIdCounter}`;
}

export function SelectionPresetManager({
  userId,
  initialPresets,
  onSaved,
  onCancel,
}: SelectionPresetManagerProps) {
  const { t } = useTranslation();
  const [rows, setRows] = useState<SelectionPrompt[]>(() => initialPresets.map((p) => ({ ...p })));
  const [error, setError] = useState<string>("");
  const [saving, setSaving] = useState(false);

  const updateRow = (index: number, patch: Partial<SelectionPrompt>) => {
    setRows((prev) => prev.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  };

  const handleSave = async () => {
    const cleaned = rows.map((row) => ({
      id: row.id,
      label: row.label.trim(),
      prompt: row.prompt.trim(),
    }));
    const parsed = SelectionPromptsPutBodySchema.safeParse({ prompts: cleaned });
    if (!parsed.success) {
      setError(t("selection.manageInvalid"));
      return;
    }
    setSaving(true);
    setError("");
    try {
      const res = await apiPutSelectionPrompts(userId, parsed.data.prompts);
      onSaved(res.prompts);
    } catch (err) {
      setError(t("selection.manageSaveFailed"));
      console.warn("[SelectionPresetManager] save failed:", err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="selection-manager" data-testid="selection-manager">
      <div className="selection-manager-header">
        <span className="selection-manager-title">{t("selection.manageTitle")}</span>
        <button type="button" className="selection-link-button" onClick={onCancel} data-testid="selection-manage-cancel">
          {t("selection.manageCancel")}
        </button>
      </div>
      <div className="selection-manager-list" data-testid="selection-manage-list">
        {rows.map((row, index) => (
          <div className="selection-manager-row" key={row.id} data-testid={`selection-manage-row-${index}`}>
            <div className="selection-manager-row-fields">
              <input
                type="text"
                className="selection-manager-input"
                value={row.label}
                maxLength={20}
                placeholder={t("selection.manageLabelPlaceholder")}
                data-testid={`selection-manage-label-${index}`}
                onChange={(e) => updateRow(index, { label: e.target.value })}
              />
              <textarea
                className="selection-manager-textarea"
                value={row.prompt}
                maxLength={500}
                rows={2}
                placeholder={t("selection.managePromptPlaceholder")}
                data-testid={`selection-manage-prompt-${index}`}
                onChange={(e) => updateRow(index, { prompt: e.target.value })}
              />
            </div>
            <button
              type="button"
              className="selection-link-button selection-danger"
              data-testid={`selection-manage-delete-${index}`}
              onClick={() => setRows((prev) => prev.filter((_, i) => i !== index))}
            >
              {t("selection.manageDelete")}
            </button>
          </div>
        ))}
      </div>
      {error && (
        <div className="selection-error" role="alert" data-testid="selection-manage-error">
          {error}
        </div>
      )}
      <div className="selection-manager-actions">
        <button
          type="button"
          className="selection-secondary-button"
          data-testid="selection-manage-add"
          onClick={() => setRows((prev) => [...prev, { id: nextPresetId(), label: "", prompt: "" }])}
          disabled={rows.length >= 20}
        >
          {t("selection.manageAdd")}
        </button>
        <button
          type="button"
          className="selection-secondary-button"
          data-testid="selection-manage-restore"
          onClick={() => setRows(defaultSelectionPrompts())}
        >
          {t("selection.manageRestore")}
        </button>
        <button
          type="button"
          className="selection-primary-button"
          data-testid="selection-manage-save"
          onClick={() => { void handleSave(); }}
          disabled={saving}
        >
          {saving ? t("selection.manageSaving") : t("selection.manageSave")}
        </button>
      </div>
    </div>
  );
}
