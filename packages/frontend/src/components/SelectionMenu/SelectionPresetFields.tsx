import type { RefObject } from "react";
import { useTranslation } from "react-i18next";
import {
  SELECTION_PROMPT_LABEL_MAX,
  SELECTION_PROMPT_TEXT_MAX,
  type SelectionPrompt,
} from "@knowledge-world/shared";
import { SelectionIcon } from "./SelectionIcons.js";

export type PresetFieldErrorCode = "labelRequired" | "labelDuplicate" | "promptRequired";

export interface PresetRowErrors {
  label?: "labelRequired" | "labelDuplicate";
  prompt?: "promptRequired";
}

export interface SelectionPresetFieldsProps {
  idPrefix: string;
  row: SelectionPrompt;
  index: number;
  errors?: PresetRowErrors;
  disabled: boolean;
  labelInputRef: RefObject<HTMLInputElement | null>;
  promptInputRef: RefObject<HTMLTextAreaElement | null>;
  onChange: (patch: Partial<Pick<SelectionPrompt, "label" | "prompt">>) => void;
}

export function SelectionPresetFields({
  idPrefix,
  row,
  index,
  errors,
  disabled,
  labelInputRef,
  promptInputRef,
  onChange,
}: SelectionPresetFieldsProps) {
  const { t } = useTranslation();
  const labelError = errors?.label;
  const promptError = errors?.prompt;
  const labelErrorText = labelError === "labelDuplicate"
    ? t("selection.manageErrLabelDuplicate")
    : labelError === "labelRequired"
      ? t("selection.manageErrLabelRequired")
      : "";
  const promptErrorText = promptError === "promptRequired" ? t("selection.manageErrPromptRequired") : "";
  const labelId = `${idPrefix}-label`;
  const promptId = `${idPrefix}-prompt`;
  const labelErrorId = `${idPrefix}-label-error`;
  const promptErrorId = `${idPrefix}-prompt-error`;

  return (
    <>
      <div className="selection-pm-field">
        <div className="selection-pm-field-head">
          <label className="selection-pm-field-label" htmlFor={labelId}>{t("selection.manageLabelField")}</label>
          <span className="selection-pm-counter">{row.label.length} / {SELECTION_PROMPT_LABEL_MAX}</span>
        </div>
        <input
          ref={labelInputRef}
          id={labelId}
          type="text"
          className={labelError ? "selection-pm-input is-error" : "selection-pm-input"}
          value={row.label}
          maxLength={SELECTION_PROMPT_LABEL_MAX}
          placeholder={t("selection.manageLabelPlaceholder")}
          data-testid={`selection-manage-label-${index}`}
          aria-invalid={labelError ? true : undefined}
          aria-describedby={labelError ? labelErrorId : undefined}
          readOnly={disabled}
          onChange={(e) => onChange({ label: e.target.value })}
        />
        {labelError ? (
          <span id={labelErrorId} className="selection-pm-field-err" data-testid="selection-manage-label-error">
            {labelErrorText}
          </span>
        ) : (
          <span className="selection-pm-field-hint">{t("selection.manageLabelHint")}</span>
        )}
      </div>

      <div className="selection-pm-field">
        <div className="selection-pm-field-head">
          <label className="selection-pm-field-label" htmlFor={promptId}>{t("selection.managePromptField")}</label>
          <span className="selection-pm-counter">{row.prompt.length} / {SELECTION_PROMPT_TEXT_MAX}</span>
        </div>
        <textarea
          ref={promptInputRef}
          id={promptId}
          className={promptError ? "selection-pm-input selection-pm-textarea is-error" : "selection-pm-input selection-pm-textarea"}
          value={row.prompt}
          maxLength={SELECTION_PROMPT_TEXT_MAX}
          rows={4}
          placeholder={t("selection.managePromptPlaceholder")}
          data-testid={`selection-manage-prompt-${index}`}
          aria-invalid={promptError ? true : undefined}
          aria-describedby={promptError ? promptErrorId : undefined}
          readOnly={disabled}
          onChange={(e) => onChange({ prompt: e.target.value })}
        />
        {promptError ? (
          <span id={promptErrorId} className="selection-pm-field-err" data-testid="selection-manage-prompt-error">
            {promptErrorText}
          </span>
        ) : (
          <span className="selection-pm-field-hint">{t("selection.managePromptHint")}</span>
        )}
      </div>

      <div className="selection-pm-preview-card" data-testid="selection-manage-preview">
        <div className="selection-pm-preview-kicker">
          <SelectionIcon name="spark" />
          {t("selection.managePreviewTitle")}
        </div>
        <div className="selection-pm-preview-chip">
          <span>{row.label.trim() || t("selection.managePreviewEmptyLabel")}</span>
          <SelectionIcon name="arrowRight" />
        </div>
        <div className={row.prompt.trim() ? "selection-pm-preview-prompt" : "selection-pm-preview-prompt is-empty"}>
          {row.prompt.trim() || t("selection.managePreviewEmptyPrompt")}
        </div>
        <div className="selection-pm-preview-when">
          <SelectionIcon name="pin" />
          {t("selection.managePreviewRef")}
        </div>
      </div>
    </>
  );
}
