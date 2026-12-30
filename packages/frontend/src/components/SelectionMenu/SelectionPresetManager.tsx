import {
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
  type Ref,
} from "react";
import { useTranslation } from "react-i18next";
import {
  SELECTION_PROMPTS_MAX_COUNT,
  SelectionPromptsPutBodySchema,
  defaultSelectionPrompts,
  type SelectionPrompt,
} from "@knowledge-world/shared";
import { apiPutSelectionPrompts } from "../../services/api/selection-prompts.js";
import { SelectionIcon } from "./SelectionIcons.js";
import { SelectionPresetFields, type PresetRowErrors } from "./SelectionPresetFields.js";
import "./SelectionPresetManager.css";

export interface SelectionPresetManagerHandle {
  /** 处理 Esc：保存中忽略；移动端编辑页返回列表页；其余关闭管理弹窗（回到原菜单/弹层）。 */
  handleEscape: () => void;
}

export interface SelectionPresetManagerProps {
  isMobile: boolean;
  keyboardOffset?: number;
  userId: string;
  initialPresets: readonly SelectionPrompt[];
  onSaved: (prompts: SelectionPrompt[]) => void;
  onCancel: () => void;
  ref?: Ref<SelectionPresetManagerHandle>;
}

interface ValidationResult {
  errors: Record<string, PresetRowErrors>;
  invalidCount: number;
  hasDuplicate: boolean;
  firstInvalidIndex: number;
}

let presetIdCounter = 0;

function nextPresetId(): string {
  presetIdCounter += 1;
  return `p-${Date.now().toString(36)}-${presetIdCounter}`;
}

function signatureOf(list: readonly SelectionPrompt[]): string {
  return JSON.stringify(list.map((item) => ({ id: item.id, label: item.label, prompt: item.prompt })));
}

function validateRows(rows: readonly SelectionPrompt[]): ValidationResult {
  const errors: Record<string, PresetRowErrors> = {};
  const labelCounts = new Map<string, number>();
  for (const row of rows) {
    const label = row.label.trim();
    if (label) labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
  }
  let invalidCount = 0;
  let hasDuplicate = false;
  let firstInvalidIndex = -1;
  rows.forEach((row, index) => {
    const rowErrors: PresetRowErrors = {};
    const label = row.label.trim();
    const prompt = row.prompt.trim();
    if (!label) {
      rowErrors.label = "labelRequired";
    } else if ((labelCounts.get(label) ?? 0) > 1) {
      rowErrors.label = "labelDuplicate";
      hasDuplicate = true;
    }
    if (!prompt) rowErrors.prompt = "promptRequired";
    if (rowErrors.label || rowErrors.prompt) {
      errors[row.id] = rowErrors;
      invalidCount += 1;
      if (firstInvalidIndex === -1) firstInvalidIndex = index;
    }
  });
  return { errors, invalidCount, hasDuplicate, firstInvalidIndex };
}

export function SelectionPresetManager({
  isMobile,
  keyboardOffset = 0,
  userId,
  initialPresets,
  onSaved,
  onCancel,
  ref,
}: SelectionPresetManagerProps) {
  const { t } = useTranslation();
  const idPrefix = useId();
  const [rows, setRows] = useState<SelectionPrompt[]>(() => initialPresets.map((item) => ({ ...item })));
  const [baseline] = useState(() => signatureOf(initialPresets));
  const [selectedId, setSelectedId] = useState<string | null>(() => initialPresets[0]?.id ?? null);
  const [mobileView, setMobileView] = useState<"list" | "edit">("list");
  const [errors, setErrors] = useState<Record<string, PresetRowErrors>>({});
  const [topError, setTopError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const aliveRef = useRef(true);
  const focusFieldRef = useRef<"label" | "prompt" | null>(null);
  const labelInputRef = useRef<HTMLInputElement>(null);
  const promptInputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  const dirty = signatureOf(rows) !== baseline;
  const editingIndex = rows.findIndex((row) => row.id === selectedId);
  const effectiveIndex = editingIndex >= 0 ? editingIndex : 0;
  const editingRow = editingIndex >= 0 ? rows[editingIndex] : undefined;
  const currentErrors = editingRow ? errors[editingRow.id] : undefined;

  // 校验失败 / 新增条目后，把焦点移到需要处理的字段。
  useEffect(() => {
    const field = focusFieldRef.current;
    if (!field) return;
    if (isMobile && mobileView !== "edit") return;
    if (!editingRow) return;
    const target = field === "label" ? labelInputRef.current : promptInputRef.current;
    if (!target) return;
    focusFieldRef.current = null;
    try {
      target.focus({ preventScroll: true });
    } catch {
      target.focus();
    }
    target.scrollIntoView?.({ block: "nearest" });
  }, [isMobile, mobileView, selectedId, rows, errors, editingRow]);

  const handleCancel = useCallback(() => {
    if (savingRef.current) return;
    onCancel();
  }, [onCancel]);

  const handleBackToList = useCallback(() => {
    if (savingRef.current) return;
    setMobileView("list");
    setTopError(null);
  }, []);

  const handleEscape = useCallback(() => {
    if (savingRef.current) return;
    if (isMobile && mobileView === "edit") {
      handleBackToList();
      return;
    }
    onCancel();
  }, [handleBackToList, isMobile, mobileView, onCancel]);

  useImperativeHandle(ref, () => ({ handleEscape }));

  const updateRow = useCallback((id: string, patch: Partial<Pick<SelectionPrompt, "label" | "prompt">>) => {
    if (savingRef.current) return;
    setRows((prev) => prev.map((row) => (row.id === id ? { ...row, ...patch } : row)));
    setTopError(null);
    if ("label" in patch) {
      setErrors((prev) => {
        const current = prev[id];
        if (!current?.label) return prev;
        const hadDuplicate = current.label === "labelDuplicate";
        const next: Record<string, PresetRowErrors> = {};
        for (const [rowId, rowErrors] of Object.entries(prev)) {
          const copy: PresetRowErrors = { ...rowErrors };
          if (rowId === id) delete copy.label;
          if (hadDuplicate && copy.label === "labelDuplicate") delete copy.label;
          if (copy.label || copy.prompt) next[rowId] = copy;
        }
        return next;
      });
    }
    if ("prompt" in patch) {
      setErrors((prev) => {
        const current = prev[id];
        if (!current?.prompt) return prev;
        const copy: PresetRowErrors = { ...current };
        delete copy.prompt;
        const next = { ...prev };
        if (copy.label || copy.prompt) next[id] = copy;
        else delete next[id];
        return next;
      });
    }
  }, []);

  const handleAdd = useCallback(() => {
    if (savingRef.current || rows.length >= SELECTION_PROMPTS_MAX_COUNT) return;
    const newRow: SelectionPrompt = { id: nextPresetId(), label: "", prompt: "" };
    setRows((prev) => [...prev, newRow]);
    setSelectedId(newRow.id);
    setErrors({});
    setTopError(null);
    focusFieldRef.current = "label";
    if (isMobile) setMobileView("edit");
  }, [isMobile, rows.length]);

  const handleDelete = useCallback((id: string) => {
    if (savingRef.current) return;
    const index = rows.findIndex((row) => row.id === id);
    if (index === -1) return;
    const next = rows.filter((row) => row.id !== id);
    const nextSelected = next[Math.min(index, next.length - 1)]?.id ?? null;
    setRows(next);
    setSelectedId(nextSelected);
    setErrors((prev) => {
      if (!prev[id]) return prev;
      const copy = { ...prev };
      delete copy[id];
      return copy;
    });
    setTopError(null);
    if (isMobile) {
      setMobileView("list");
    } else if (nextSelected) {
      focusFieldRef.current = "label";
    }
  }, [isMobile, rows]);

  const handleMove = useCallback((id: string, offset: -1 | 1) => {
    if (savingRef.current) return;
    setRows((prev) => {
      const index = prev.findIndex((row) => row.id === id);
      const target = index + offset;
      if (index === -1 || target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      const [moved] = next.splice(index, 1);
      if (moved) next.splice(target, 0, moved);
      return next;
    });
    setTopError(null);
  }, []);

  const handleRestore = useCallback(() => {
    if (savingRef.current) return;
    const defaults = defaultSelectionPrompts();
    setRows(defaults);
    setErrors({});
    setTopError(null);
    if (!defaults.some((item) => item.id === selectedId)) {
      setSelectedId(defaults[0]?.id ?? null);
    }
    if (isMobile) setMobileView("list");
  }, [isMobile, selectedId]);

  const handleSave = useCallback(async () => {
    if (savingRef.current) return;
    if (rows.length === 0) {
      setErrors({});
      setTopError(t("selection.manageEmptySaveHint"));
      return;
    }
    const validation = validateRows(rows);
    if (validation.invalidCount > 0) {
      setErrors(validation.errors);
      setTopError(
        validation.hasDuplicate
          ? t("selection.manageSummaryDuplicate")
          : t("selection.manageSummaryInvalid", { count: validation.invalidCount }),
      );
      const currentId = editingRow?.id ?? null;
      const currentRowErrors = currentId ? validation.errors[currentId] : undefined;
      const targetIndex = currentRowErrors ? effectiveIndex : validation.firstInvalidIndex;
      const targetRow = rows[targetIndex];
      if (targetRow) {
        const targetErrors = validation.errors[targetRow.id];
        focusFieldRef.current = targetErrors?.label ? "label" : targetErrors?.prompt ? "prompt" : "label";
        setSelectedId(targetRow.id);
        if (isMobile) setMobileView("edit");
      }
      return;
    }
    const cleaned = rows.map((row) => ({
      id: row.id,
      label: row.label.trim(),
      prompt: row.prompt.trim(),
    }));
    const parsed = SelectionPromptsPutBodySchema.safeParse({ prompts: cleaned });
    if (!parsed.success) {
      setErrors({});
      setTopError(t("selection.manageInvalid"));
      return;
    }
    setErrors({});
    setTopError(null);
    savingRef.current = true;
    setSaving(true);
    try {
      const res = await apiPutSelectionPrompts(userId, parsed.data.prompts);
      if (!aliveRef.current) return;
      onSaved(res.prompts);
    } catch (err) {
      console.warn("[SelectionPresetManager] save failed:", err instanceof Error ? err.message : String(err));
      if (aliveRef.current) setTopError(t("selection.manageSaveFailed"));
    } finally {
      savingRef.current = false;
      if (aliveRef.current) setSaving(false);
    }
  }, [editingRow?.id, effectiveIndex, isMobile, onSaved, rows, t, userId]);

  const selectItem = useCallback((id: string) => {
    if (savingRef.current) return;
    setSelectedId(id);
    setTopError(null);
  }, []);

  const openMobileEdit = useCallback((id: string) => {
    if (savingRef.current) return;
    setSelectedId(id);
    setMobileView("edit");
    setTopError(null);
  }, []);

  const handleRowChange = useCallback((id: string, patch: Partial<Pick<SelectionPrompt, "label" | "prompt">>) => {
    updateRow(id, patch);
  }, [updateRow]);

  const errorBanner = topError ? (
    <div className="selection-pm-banner" role="alert" data-testid="selection-manage-error">
      <SelectionIcon name="warning" />
      <span>{topError}</span>
    </div>
  ) : null;

  const saveLabel = saving ? t("selection.manageSaving") : t("selection.manageSave");
  const atLimit = rows.length >= SELECTION_PROMPTS_MAX_COUNT;
  const rootStyle = isMobile && keyboardOffset > 0 ? { bottom: keyboardOffset } : undefined;
  const rowErrorText = (rowErrors: PresetRowErrors): string => {
    if (rowErrors.label === "labelDuplicate") return t("selection.manageErrLabelDuplicate");
    if (rowErrors.label === "labelRequired") return t("selection.manageErrLabelRequired");
    return t("selection.manageErrPromptRequired");
  };
  const previewLabel = editingRow?.label.trim() || t("selection.manageUntitled");

  const fieldBlock = editingRow ? (
    <div className="selection-pm-form">
      <SelectionPresetFields
        idPrefix={`${idPrefix}-${editingRow.id}`}
        row={editingRow}
        index={effectiveIndex}
        errors={currentErrors}
        disabled={saving}
        labelInputRef={labelInputRef}
        promptInputRef={promptInputRef}
        onChange={(patch) => handleRowChange(editingRow.id, patch)}
      />
    </div>
  ) : null;

  if (isMobile) {
    const isEditing = mobileView === "edit" && !!editingRow;
    return (
      <div
        className="selection-pm-overlay selection-pm-mobile"
        style={rootStyle}
        data-testid="selection-manager"
        role="dialog"
        aria-modal="true"
        aria-label={t("selection.manageTitle")}
      >
        {isEditing && editingRow ? (
          <>
            <div className="selection-pm-mhead selection-pm-mhead-edit">
              <button
                type="button"
                className="selection-pm-icon-button"
                data-testid="selection-manage-back"
                aria-label={t("selection.manageBackToList")}
                disabled={saving}
                onClick={handleBackToList}
              >
                <SelectionIcon name="arrowLeft" />
              </button>
              <span className="selection-pm-mtitle">{t("selection.manageEditTitle")}</span>
              <button
                type="button"
                className="selection-pm-icon-button is-danger"
                data-testid={`selection-manage-delete-${effectiveIndex}`}
                aria-label={t("selection.manageDelete")}
                disabled={saving}
                onClick={() => handleDelete(editingRow.id)}
              >
                <SelectionIcon name="trash" />
              </button>
            </div>
            <div className="selection-pm-mbody">
              <p className="selection-pm-mcontext">
                {t("selection.manageEditing")} · {t("selection.manageCount", { current: effectiveIndex + 1, total: rows.length })}
              </p>
              {errorBanner}
              {fieldBlock}
            </div>
            <div className="selection-pm-mfoot">
              <button
                type="button"
                className="selection-pm-cancel"
                data-testid="selection-manage-back-footer"
                disabled={saving}
                onClick={handleBackToList}
              >
                {t("selection.manageBackToList")}
              </button>
              <button
                type="button"
                className="selection-pm-save"
                data-testid="selection-manage-save"
                disabled={saving}
                onClick={() => { void handleSave(); }}
              >
                {saveLabel}
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="selection-pm-mhead">
              <button
                type="button"
                className="selection-pm-icon-button"
                data-testid="selection-manage-close"
                aria-label={t("selection.close")}
                disabled={saving}
                onClick={handleCancel}
              >
                <SelectionIcon name="x" />
              </button>
              <span className="selection-pm-mtitle">{t("selection.manageTitle")}</span>
              <span className="selection-pm-mcount">{rows.length} / {SELECTION_PROMPTS_MAX_COUNT}</span>
            </div>
            <div className="selection-pm-mbody">
              <p className="selection-pm-mdesc">{t("selection.manageMobileDesc")}</p>
              {errorBanner}
              <div className="selection-pm-mlist" data-testid="selection-manage-list">
                {rows.map((row, index) => {
                  const rowErrors = errors[row.id];
                  return (
                    <button
                      key={row.id}
                      type="button"
                      className={row.id === selectedId ? "selection-pm-mcard is-selected" : "selection-pm-mcard"}
                      data-testid={`selection-manage-item-${index}`}
                      disabled={saving}
                      onClick={() => openMobileEdit(row.id)}
                    >
                      <span className="selection-pm-mcard-num">{index + 1}</span>
                      <span className="selection-pm-mcard-main">
                        <span className="selection-pm-mcard-label">
                          {row.label.trim() || t("selection.manageUntitled")}
                        </span>
                        <span className="selection-pm-mcard-prompt">
                          {row.prompt.trim() || t("selection.managePreviewEmptyPrompt")}
                        </span>
                        {rowErrors && (
                          <span className="selection-pm-row-err">
                            <span className="selection-pm-err-dot" />
                            {rowErrorText(rowErrors)}
                          </span>
                        )}
                      </span>
                      <SelectionIcon name="chevronRight" className="selection-pm-mcard-chevron" />
                    </button>
                  );
                })}
              </div>
              {rows.length === 0 && (
                <div className="selection-pm-empty selection-pm-empty-mobile" data-testid="selection-manage-empty">
                  <h3>{t("selection.manageEmptyTitle")}</h3>
                  <p>{t("selection.manageEmptyDesc")}</p>
                </div>
              )}
              <button
                type="button"
                className="selection-pm-add selection-pm-add-mobile"
                data-testid="selection-manage-add"
                disabled={atLimit || saving}
                onClick={handleAdd}
              >
                <SelectionIcon name="plus" />
                {atLimit ? t("selection.manageAddDisabled") : t("selection.manageAdd")}
              </button>
              <button
                type="button"
                className="selection-pm-restore selection-pm-restore-mobile"
                data-testid="selection-manage-restore"
                disabled={saving}
                onClick={handleRestore}
              >
                <SelectionIcon name="rotateCcw" />
                {t("selection.manageRestore")}
              </button>
            </div>
            <div className="selection-pm-mfoot">
              <button
                type="button"
                className="selection-pm-cancel"
                data-testid="selection-manage-cancel"
                disabled={saving}
                onClick={handleCancel}
              >
                {t("selection.manageCancel")}
              </button>
              <button
                type="button"
                className="selection-pm-save"
                data-testid="selection-manage-save"
                disabled={saving}
                onClick={() => { void handleSave(); }}
              >
                {saveLabel}
              </button>
            </div>
          </>
        )}
      </div>
    );
  }

  return (
    <div
      className="selection-pm-overlay"
      data-testid="selection-manager"
      role="dialog"
      aria-modal="true"
      aria-label={t("selection.manageTitle")}
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) handleCancel();
      }}
    >
      <div className="selection-pm-card">
        <div className="selection-pm-head">
          <span className="selection-pm-head-icon">
            <SelectionIcon name="sliders" />
          </span>
          <div className="selection-pm-head-main">
            <h2 className="selection-pm-title">{t("selection.manageTitle")}</h2>
            <p className="selection-pm-subtitle">{t("selection.manageSubtitle")}</p>
          </div>
          <button
            type="button"
            className="selection-pm-icon-button"
            data-testid="selection-manage-close"
            aria-label={t("selection.close")}
            disabled={saving}
            onClick={handleCancel}
          >
            <SelectionIcon name="x" />
          </button>
        </div>

        <div className="selection-pm-body">
          <aside className="selection-pm-side">
            <div className="selection-pm-side-head">
              <span className="selection-pm-side-title">{t("selection.manageTags")}</span>
              <span className="selection-pm-side-count">{rows.length} / {SELECTION_PROMPTS_MAX_COUNT}</span>
            </div>
            <div className="selection-pm-list" data-testid="selection-manage-list">
              {rows.map((row, index) => {
                const rowErrors = errors[row.id];
                const active = row.id === selectedId;
                return (
                  <button
                    key={row.id}
                    type="button"
                    className={active ? "selection-pm-item is-selected" : "selection-pm-item"}
                    data-testid={`selection-manage-item-${index}`}
                    disabled={saving}
                    onClick={() => selectItem(row.id)}
                  >
                    <span className="selection-pm-item-title">
                      {row.label.trim() || t("selection.manageUntitled")}
                    </span>
                    <span className="selection-pm-item-sub">
                      {row.prompt.trim() || t("selection.managePreviewEmptyPrompt")}
                    </span>
                    {rowErrors && (
                      <span className="selection-pm-row-err">
                        <span className="selection-pm-err-dot" />
                        {rowErrorText(rowErrors)}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              className="selection-pm-add"
              data-testid="selection-manage-add"
              disabled={atLimit || saving}
              onClick={handleAdd}
            >
              <SelectionIcon name="plus" />
              {atLimit ? t("selection.manageAddDisabled") : t("selection.manageAdd")}
            </button>
            <div className="selection-pm-side-foot">
              <button
                type="button"
                className="selection-pm-restore"
                data-testid="selection-manage-restore"
                disabled={saving}
                onClick={handleRestore}
              >
                <SelectionIcon name="rotateCcw" />
                {t("selection.manageRestore")}
              </button>
              <p className="selection-pm-sync">
                <SelectionIcon name="spark" />
                <span>{t("selection.manageSyncNote")}</span>
              </p>
            </div>
          </aside>

          <section className="selection-pm-main">
            {errorBanner}
            {editingRow ? (
              <>
                <div className="selection-pm-edit-head">
                  <div className="selection-pm-edit-title-wrap">
                    <span className="selection-pm-editing-kicker">{t("selection.manageEditing")}</span>
                    <h3 className="selection-pm-editing-title">
                      {previewLabel}
                      <span className="selection-pm-editing-index">
                        · {t("selection.manageCount", { current: effectiveIndex + 1, total: rows.length })}
                      </span>
                    </h3>
                  </div>
                  <div className="selection-pm-tools">
                    <button
                      type="button"
                      className="selection-pm-tool"
                      data-testid="selection-manage-up"
                      aria-label={t("selection.manageMoveUp")}
                      title={t("selection.manageMoveUp")}
                      disabled={effectiveIndex === 0 || saving}
                      onClick={() => handleMove(editingRow.id, -1)}
                    >
                      <SelectionIcon name="arrowUp" />
                    </button>
                    <button
                      type="button"
                      className="selection-pm-tool"
                      data-testid="selection-manage-down"
                      aria-label={t("selection.manageMoveDown")}
                      title={t("selection.manageMoveDown")}
                      disabled={effectiveIndex === rows.length - 1 || saving}
                      onClick={() => handleMove(editingRow.id, 1)}
                    >
                      <SelectionIcon name="arrowDown" />
                    </button>
                    <button
                      type="button"
                      className="selection-pm-tool is-danger"
                      data-testid={`selection-manage-delete-${effectiveIndex}`}
                      aria-label={t("selection.manageDelete")}
                      title={t("selection.manageDelete")}
                      disabled={saving}
                      onClick={() => handleDelete(editingRow.id)}
                    >
                      <SelectionIcon name="trash" />
                    </button>
                  </div>
                </div>
                {fieldBlock}
              </>
            ) : (
              <div className="selection-pm-empty" data-testid="selection-manage-empty">
                <span className="selection-pm-empty-icon">
                  <SelectionIcon name="spark" />
                </span>
                <h3>{t("selection.manageEmptyTitle")}</h3>
                <p>{t("selection.manageEmptyDesc")}</p>
                <button
                  type="button"
                  className="selection-pm-empty-add"
                  data-testid="selection-manage-empty-add"
                  disabled={saving || atLimit}
                  onClick={handleAdd}
                >
                  <SelectionIcon name="plus" />
                  {t("selection.manageAdd")}
                </button>
              </div>
            )}
          </section>
        </div>

        <footer className="selection-pm-foot">
          <div className="selection-pm-status">
            <span className={dirty ? "selection-pm-dot is-dirty" : "selection-pm-dot"} />
            {dirty ? t("selection.manageDirty") : t("selection.manageClean")}
          </div>
          <div className="selection-pm-actions">
            <button
              type="button"
              className="selection-pm-cancel"
              data-testid="selection-manage-cancel"
              disabled={saving}
              onClick={handleCancel}
            >
              {t("selection.manageCancel")}
            </button>
            <button
              type="button"
              className="selection-pm-save"
              data-testid="selection-manage-save"
              disabled={saving}
              onClick={() => { void handleSave(); }}
            >
              {saveLabel}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
