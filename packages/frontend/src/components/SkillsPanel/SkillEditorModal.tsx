/**
 * SkillEditorModal.tsx — M10 用户 Skill 编辑器（决策 D2：600px Modal，移动端全屏）。
 *
 * 三字段（name / description / instructions）+ 前端预校验 + 保存 + 未保存离开确认。
 * 红线（M10 §7.2-1/11）：纯文本节点渲染（禁 dangerouslySetInnerHTML）；
 * 布局两端都要可用（isMobile → 全屏 + 底部固定按钮条）。
 *
 * 红线（定位）：本弹框必须 `createPortal` 到 `document.body`，**不得**留在调用方子树里。
 * 调用方 `SettingsPanel` 根节点带 `transform: translateX(...)`（滑入动画），而 CSS 下
 * transform 会成为后代 `position: fixed` 的**包含块**：弹框的 `top/left: 50%` 会相对
 * 380px 宽的面板居中，而不是相对视口（实测 1440x900 下弹框 x=-62，左侧 62px 出屏）；
 * `overflow: auto` 的滚动容器还会把它裁掉。portal 是把包含块还给视口的唯一稳妥做法
 * （改 transform 会牺牲滑入动画）。回归见 `SkillsSection.test.tsx`。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useIsMobile } from "../../contexts/DeviceContext.js";
import {
  SKILL_DESCRIPTION_MAX_CHARS,
  SKILL_INSTRUCTIONS_MAX_CHARS,
  SKILL_SYSTEM_INSTRUCTIONS_MAX_CHARS,
  SKILL_TITLE_MAX_CHARS,
  buildSkillMarkdown,
  draftKind,
  validateDraft,
  type SkillDraft,
  type SkillLoadKind,
} from "./skills-helpers.js";
import { SkillsApiError, hasBlockingFindings, type SkillReviewResult } from "../../services/api/skills.js";
import { SkillReviewBox } from "./SkillReviewBox.js";

export type EditorMode = "create" | "edit";

export interface SkillEditorModalProps {
  open: boolean;
  mode: EditorMode;
  /** 初始草稿（编辑时预填原文；新建时 id 为空、title 为空）。 */
  initial: SkillDraft;
  t: (key: string, options?: Record<string, unknown>) => string;
  onCancel: () => void;
  /** 保存：草稿 + 组装好的 SKILL.md 全文（父组件决定 POST 还是 PUT）。 */
  onSave: (draft: SkillDraft, raw: string) => Promise<void>;
  /** 显式审核：只由底部"审核"键调用；保存键永远直存不调它。缺席 ⇒ 不渲染审核键。 */
  onReview?: (draft: SkillDraft) => Promise<SkillReviewResult>;
}

const MONO = "ui-monospace, Menlo, Consolas, monospace";

export function SkillEditorModal(props: SkillEditorModalProps) {
  const { open, mode, initial, t, onCancel, onSave, onReview } = props;
  const isMobile = useIsMobile();
  const [draft, setDraft] = useState<SkillDraft>(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  /** 类型步的未提交选择（新建流程；无默认选中，逼用户想一次）。 */
  const [pendingKind, setPendingKind] = useState<SkillLoadKind | null>(null);
  /** 审核态：结论 / 审核中 / 审核错误 / 已审过的草稿快照（改稿后保存键自动回到跳过文案）。 */
  const [review, setReview] = useState<SkillReviewResult | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [reviewedKey, setReviewedKey] = useState<string | null>(null);
  /** 审核框显隐：返回修改/关闭只藏框不丢结论，保存键文案才保得住（改稿才清）。 */
  const [reviewVisible, setReviewVisible] = useState(false);
  const titleRef = useRef<HTMLInputElement | null>(null);

  /** 新建且未定类型 ⇒ 类型步；一旦 draft.kind 落定（或编辑态）⇒ 表单。 */
  const showTypeStep = mode === "create" && draft.kind === undefined;

  useEffect(() => {
    if (!open) return;
    setDraft(initial);
    setError(null);
    setSaving(false);
    setConfirmDiscard(false);
    setPendingKind(null);
    setReview(null);
    setReviewing(false);
    setReviewError(null);
    setReviewedKey(null);
    setReviewVisible(false);
    // 焦点管理：打开聚焦「名称」（编辑直达表单；新建先类型步，无名称可聚，靠下个 effect）
    const timer = setTimeout(() => titleRef.current?.focus(), 0);
    return () => clearTimeout(timer);
  }, [open, initial]);

  // 类型步 → 表单步切换后聚焦「名称」
  useEffect(() => {
    if (!open || showTypeStep) return;
    const timer = setTimeout(() => titleRef.current?.focus(), 0);
    return () => clearTimeout(timer);
  }, [open, showTypeStep]);

  const dirty = useMemo(
    () =>
      draft.title !== initial.title ||
      draft.description !== initial.description ||
      draft.instructions !== initial.instructions ||
      (draft.kind ?? null) !== (initial.kind ?? null),
    [draft, initial],
  );

  const effectiveKind = draftKind(draft);

  const fieldError = validateDraft(draft);
  const canSave = fieldError === null && !saving && !reviewing;

  const commitKind = useCallback(() => {
    if (!pendingKind) return;
    const kind = pendingKind;
    setDraft((d) => ({ ...d, kind }));
  }, [pendingKind]);

  /** 草稿快照键：已审标记只对当前内容有效，改稿后保存键自动回到跳过文案。 */
  const draftKey = JSON.stringify([draft.title, draft.description, draft.instructions, draft.kind ?? null]);

  const doSave = useCallback(async () => {
    setSaving(true);
    setError(null);
    try {
      await onSave(draft, buildSkillMarkdown(draft));
    } catch (err) {
      if (err instanceof SkillsApiError && err.status === 403) {
        setError(t("settings.skills.conflictBuiltin"));
      } else if (err instanceof SkillsApiError && err.status === 409) {
        setError(t("settings.skills.conflictBuiltin"));
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
      // 草稿永不因请求失败而丢（M10 §5 关键点）
    } finally {
      setSaving(false);
    }
  }, [draft, onSave, t]);

  /** 显式审核：只看结论不落盘；干净/拦保存都展示，接口挂了只报错不存。 */
  const doReview = useCallback(async () => {
    if (!onReview || validateDraft(draft) !== null) return;
    setReviewing(true);
    setReviewError(null);
    try {
      const result = await onReview(draft);
      setReview(result);
      setReviewedKey(draftKey);
      setReviewVisible(true);
    } catch (err) {
      setReviewError(err instanceof Error ? err.message : String(err));
      setReviewedKey(null);
      setReviewVisible(true);
    } finally {
      setReviewing(false);
    }
  }, [draft, draftKey, onReview]);

  /** 坚持保存：审核框内的确认落盘（底部保存键同样直存，此处只是关框再存）。 */
  const forceSave = useCallback(async () => {
    setReview(null);
    setReviewVisible(false);
    await doSave();
  }, [doSave]);

  // 改稿后旧结论作废（已审标记按快照比对：改稿后 reviewedKey 对不上，保存键自动回到跳过文案）
  useEffect(() => {
    setReview(null);
    setReviewError(null);
    setReviewVisible(false);
  }, [draftKey]);

  const requestClose = useCallback(() => {
    if (dirty) setConfirmDiscard(true);
    else onCancel();
  }, [dirty, onCancel]);

  // 已审过当前草稿 ⇒ 保存键不再是"跳过"：通过显示"保存"，拦保存显示"直接保存"
  const reviewed = reviewedKey === draftKey;
  const saveLabel = !onReview || !reviewed
    ? t("settings.skills.skipReviewSave")
    : review && hasBlockingFindings(review)
      ? t("settings.skills.directSave")
      : t("common.save");
  const canReview = onReview !== undefined && fieldError === null && !saving && !reviewing;
  const showReviewBox = reviewVisible && (review !== null || reviewError !== null);
  const reviewBlocking = review !== null && hasBlockingFindings(review);

  // Esc 关闭 / Ctrl(Cmd)+S 直接保存（与底部保存键一致，不触发审核）
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        e.preventDefault();
        requestClose();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        if (canSave) void doSave();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, requestClose, doSave, canSave]);

  if (!open) return null;

  const title = mode === "create" ? t("settings.skills.new") : t("settings.skills.actionEdit");
  const bodyPad = isMobile ? "12px 16px 12px" : "16px 20px";

  return createPortal(
    <>
      <div
        role="presentation"
        onClick={requestClose}
        style={{ position: "fixed", inset: 0, backgroundColor: "rgba(0,0,0,0.3)", zIndex: 200 }}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="skill-editor-title"
        data-testid="skill-editor-dialog"
        style={{
          position: "fixed",
          top: isMobile ? 0 : "50%",
          left: isMobile ? 0 : "50%",
          transform: isMobile ? undefined : "translate(-50%, -50%)",
          width: isMobile ? "100%" : 600,
          height: isMobile ? "100%" : "80vh",
          maxHeight: isMobile ? undefined : "80vh",
          backgroundColor: "#fff",
          borderRadius: isMobile ? 0 : 8,
          boxShadow: isMobile ? "none" : "0 4px 24px rgba(0,0,0,0.2)",
          zIndex: 201,
          display: "flex",
          flexDirection: "column",
        }}
      >
        <div style={{ padding: "12px 16px", borderBottom: "1px solid #e0e0e0", display: "flex", alignItems: "center" }}>
          <div id="skill-editor-title" style={{ flex: 1, fontSize: 14, fontWeight: 600, color: "#333" }}>{title}</div>
          <button type="button" aria-label={t("common.close")} onClick={requestClose}
            style={{ background: "none", border: "none", fontSize: 18, cursor: "pointer", color: "#666" }}>×</button>
        </div>

        <div style={{ flex: 1, overflowY: "auto", padding: bodyPad }}>
          {error && (
            <div style={{ marginBottom: 12, padding: "8px 10px", background: "#fdecea", color: "#d9534f", borderRadius: 4, fontSize: 12 }}>
              {error}
            </div>
          )}

          {showTypeStep ? (
            <KindStep pending={pendingKind} onPick={setPendingKind} t={t} />
          ) : (
            <>
          {/* 类型行：新建=已选展示+重选；编辑=可切换（切换走重校验，PUT 新 kind 生效） */}
          {mode === "create" ? (
            <div style={{ fontSize: 12, color: "#666", marginBottom: 4 }}>
              {t("settings.skills.kindLabel")}：
              {effectiveKind === "system" ? t("settings.skills.kindSystem") : t("settings.skills.kindOnDemand")} Skill
              <button
                type="button"
                data-testid="skill-kind-reselect"
                onClick={() => { setPendingKind(null); setDraft((d) => ({ ...d, kind: undefined })); }}
                style={{ marginLeft: 8, background: "none", border: "none", color: "#4a90d9", cursor: "pointer", fontSize: 12 }}
              >
                {t("settings.skills.reselectType")}
              </button>
            </div>
          ) : (
            <div role="radiogroup" aria-label={t("settings.skills.kindLabel")} style={{ display: "flex", gap: 12, fontSize: 12, color: "#666", marginBottom: 4 }}>
              <span>{t("settings.skills.kindLabel")}：</span>
              <label>
                <input
                  type="radio"
                  name="skill-kind"
                  data-testid="skill-kind-system"
                  checked={effectiveKind === "system"}
                  onChange={() => setDraft((d) => ({ ...d, kind: "system" as const }))}
                />{" "}
                {t("settings.skills.kindSystem")} Skill
              </label>
              <label>
                <input
                  type="radio"
                  name="skill-kind"
                  data-testid="skill-kind-ondemand"
                  checked={effectiveKind === "on-demand"}
                  onChange={() => setDraft((d) => ({ ...d, kind: "on-demand" as const }))}
                />{" "}
                {t("settings.skills.kindOnDemand")} Skill
              </label>
            </div>
          )}
          {/* 名称（展示名，任意字符；不再强制 kebab、不再实时改写用户输入） */}
          <label style={{ display: "block", fontSize: 12, color: "#666", marginBottom: 4 }} htmlFor="skill-title-input">
            {t("settings.skills.nameLabel")}
            <span style={{ float: "right", color: "#999" }}>
              {draft.title.length} / {SKILL_TITLE_MAX_CHARS}
            </span>
          </label>
          <input
            id="skill-title-input"
            ref={titleRef}
            value={draft.title}
            onChange={(e) => setDraft((d) => ({ ...d, title: e.target.value }))}
            placeholder={t("settings.skills.namePlaceholder")}
            style={{
              width: "100%", padding: "6px 8px", fontSize: 13, borderRadius: 4,
              border: `1px solid ${fieldError === "title" && draft.title.length > 0 ? "#d9534f" : "#ccc"}`,
              boxSizing: "border-box",
            }}
          />
          <div style={{ fontSize: 12, color: "#999", marginTop: 4 }}>
            {draft.title.trim().length === 0 ? t("settings.skills.nameRequired") : t("settings.skills.nameHint")}
          </div>
          {/* Skill ID：系统生成/不可改，只是让升级用户找得到磁盘上的目录 */}
          <div style={{ fontSize: 12, color: "#999", marginTop: 2 }}>
            {draft.id.trim().length > 0
              ? t("settings.skills.idLine", { id: draft.id })
              : t("settings.skills.idPending")}
          </div>

          {/* description：仅按需有；系统无此字段（切换回来时内存文本仍在） */}
          {effectiveKind === "on-demand" && (
          <>
          {/* description */}
          <label style={{ display: "block", fontSize: 12, color: "#666", margin: "14px 0 4px" }} htmlFor="skill-desc-input">
            {t("settings.skills.descLabel")}
            <span style={{ float: "right", color: "#999" }}>
              {draft.description.length} / {SKILL_DESCRIPTION_MAX_CHARS}
            </span>
          </label>
          <textarea
            id="skill-desc-input"
            value={draft.description}
            rows={2}
            onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))}
            style={{
              width: "100%", padding: "6px 8px", fontSize: 13, borderRadius: 4, resize: "vertical",
              border: "1px solid #ccc", boxSizing: "border-box", fontFamily: "inherit",
            }}
          />
          <div style={{ fontSize: 12, color: "#999", marginTop: 4 }}>{t("settings.skills.descHint")}</div>
          </>
          )}

          {/* instructions */}
          <label style={{ display: "block", fontSize: 12, color: "#666", margin: "14px 0 4px" }} htmlFor="skill-instructions-input">
            {t("settings.skills.instructionsLabel")}
            <span style={{ float: "right", color: "#999" }}>
              {draft.instructions.length} / {effectiveKind === "system" ? SKILL_SYSTEM_INSTRUCTIONS_MAX_CHARS : SKILL_INSTRUCTIONS_MAX_CHARS}
            </span>
          </label>
          <textarea
            id="skill-instructions-input"
            value={draft.instructions}
            onChange={(e) => setDraft((d) => ({ ...d, instructions: e.target.value }))}
            onKeyDown={(e) => {
              // Tab 插入两空格（不跳焦点）— M10-UI §4.4
              if (e.key !== "Tab") return;
              e.preventDefault();
              const el = e.currentTarget;
              const start = el.selectionStart;
              const end = el.selectionEnd;
              const next = `${draft.instructions.slice(0, start)}  ${draft.instructions.slice(end)}`;
              setDraft((d) => ({ ...d, instructions: next }));
              requestAnimationFrame(() => { el.selectionStart = el.selectionEnd = start + 2; });
            }}
            style={{
              width: "100%", minHeight: isMobile ? 160 : "40vh", padding: "8px", fontSize: 13,
              borderRadius: 4, resize: "vertical", border: "1px solid #ccc", boxSizing: "border-box",
              fontFamily: MONO, lineHeight: 1.5,
            }}
          />
          <div style={{ fontSize: 12, color: "#999", marginTop: 4 }}>
            {effectiveKind === "system" ? t("settings.skills.instructionsHintSystem") : t("settings.skills.instructionsHint")}
          </div>
          {showReviewBox && (
            <div data-testid="skill-review-box" style={{ marginTop: 12, padding: "10px 12px", border: `1px solid ${reviewBlocking ? "#f0c8c6" : "#e0e0e0"}`, borderRadius: 6, background: reviewBlocking ? "#fdf7f7" : "#fafafa" }}>
              <div style={{ fontSize: 13, fontWeight: 600, color: "#333", marginBottom: 4 }}>
                {reviewError
                  ? t("settings.skills.reviewFailed")
                  : reviewBlocking
                    ? t("settings.skills.reviewTitle")
                    : t("settings.skills.reviewCheckTitle")}
              </div>
              {reviewError ? (
                <div style={{ fontSize: 12, color: "#d9534f" }}>{reviewError}</div>
              ) : (
                review && <SkillReviewBox result={review} t={t} />
              )}
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 8 }}>
                {reviewBlocking ? (
                  <>
                    <button type="button" data-testid="skill-review-back" onClick={() => setReviewVisible(false)}
                      style={{ background: "#f0f0f0", border: "none", borderRadius: 4, padding: "4px 10px", fontSize: 13, cursor: "pointer" }}>
                      {t("settings.skills.reviewBackToEdit")}
                    </button>
                    <button type="button" data-testid="skill-review-force-save" onClick={() => void forceSave()}
                      style={{ background: "#d9534f", color: "#fff", border: "none", borderRadius: 4, padding: "4px 10px", fontSize: 13, cursor: "pointer" }}>
                      {t("settings.skills.reviewForceSave")}
                    </button>
                  </>
                ) : (
                  <button type="button" data-testid="skill-review-close"
                    onClick={() => setReviewVisible(false)}
                    style={{ background: "#f0f0f0", border: "none", borderRadius: 4, padding: "4px 10px", fontSize: 13, cursor: "pointer" }}>
                    {t("common.close")}
                  </button>
                )}
              </div>
            </div>
          )}
            </>
          )}
        </div>

        <div
          style={{
            padding: "10px 16px", borderTop: "1px solid #e0e0e0", display: "flex",
            justifyContent: "flex-end", gap: 8,
          }}
        >
          <button type="button" onClick={requestClose}
            style={{ background: "#f0f0f0", border: "none", borderRadius: 4, padding: "4px 10px", fontSize: 13, cursor: "pointer" }}>
            {t("common.cancel")}
          </button>
          {showTypeStep ? (
            <button
              type="button"
              data-testid="skill-kind-next"
              disabled={pendingKind === null}
              onClick={commitKind}
              style={{
                background: pendingKind ? "#4a90d9" : "#b9d4ec", color: "#fff", border: "none",
                borderRadius: 4, padding: "6px 12px", fontSize: 13, cursor: pendingKind ? "pointer" : "not-allowed",
              }}
            >
              {t("settings.skills.nextStep")}
            </button>
          ) : (
            <>
              {onReview && (
                <button
                  type="button"
                  data-testid="skill-editor-review"
                  disabled={!canReview}
                  onClick={() => void doReview()}
                  style={{
                    background: canReview ? "#fff" : "#f5f5f5", color: canReview ? "#4a90d9" : "#999",
                    border: "1px solid #4a90d9", borderRadius: 4, padding: "6px 12px", fontSize: 13,
                    cursor: canReview ? "pointer" : "not-allowed",
                  }}
                >
                  {reviewing ? t("settings.skills.reviewChecking") : t("settings.skills.reviewAction")}
                </button>
              )}
              <button
                type="button"
                data-testid="skill-editor-save"
                disabled={!canSave}
                onClick={() => void doSave()}
                style={{
                  background: canSave ? "#4a90d9" : "#b9d4ec", color: "#fff", border: "none",
                  borderRadius: 4, padding: "6px 12px", fontSize: 13, cursor: canSave ? "pointer" : "not-allowed",
                }}
              >
                {saving ? t("settings.skills.saving") : saveLabel}
              </button>
            </>
          )}
        </div>
      </div>

      {confirmDiscard && (
        <>
          <div role="presentation" style={{ position: "fixed", inset: 0, backgroundColor: "rgba(0,0,0,0.3)", zIndex: 202 }} />
          <div
            role="dialog"
            aria-modal="true"
            style={{
              position: "fixed", top: isMobile ? 0 : "50%", left: isMobile ? 0 : "50%",
              transform: isMobile ? undefined : "translate(-50%, -50%)", width: isMobile ? "100%" : 360,
              background: "#fff", borderRadius: isMobile ? 0 : 8, padding: 16, zIndex: 203,
              boxShadow: "0 4px 24px rgba(0,0,0,0.2)",
            }}
          >
            <div style={{ fontSize: 13, marginBottom: 12 }}>{t("settings.skills.discardChanges")}</div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button type="button" onClick={() => setConfirmDiscard(false)}
                style={{ background: "#f0f0f0", border: "none", borderRadius: 4, padding: "4px 10px", fontSize: 13, cursor: "pointer" }}>
                {t("common.cancel")}
              </button>
              <button type="button" onClick={() => { setConfirmDiscard(false); onCancel(); }}
                style={{ background: "#d9534f", color: "#fff", border: "none", borderRadius: 4, padding: "6px 12px", fontSize: 13, cursor: "pointer" }}>
                {t("common.confirm")}
              </button>
            </div>
          </div>
        </>
      )}
    </>,
    document.body,
  );
}

/** 新建第一步：类型二选一（S7）。无默认选中；选卡片只是待定，点下一步才落定。 */
function KindStep({
  pending,
  onPick,
  t,
}: {
  pending: SkillLoadKind | null;
  onPick: (kind: SkillLoadKind) => void;
  t: (key: string, options?: Record<string, unknown>) => string;
}) {
  const card = (
    kind: SkillLoadKind,
    testid: string,
    titleKey: "settings.skills.kindSystem" | "settings.skills.kindOnDemand",
    descKey: "settings.skills.kindSystemDesc" | "settings.skills.kindOnDemandDesc",
  ) => (
    <button
      key={kind}
      type="button"
      data-testid={testid}
      aria-pressed={pending === kind}
      onClick={() => onPick(kind)}
      style={{
        display: "block", width: "100%", textAlign: "left", padding: "10px 12px",
        border: `1px solid ${pending === kind ? "#4a90d9" : "#e0e0e0"}`,
        borderRadius: 6, background: pending === kind ? "#eef4fb" : "#fff",
        cursor: "pointer", marginBottom: 8, boxSizing: "border-box",
      }}
    >
      <div style={{ fontSize: 13, fontWeight: 600, color: "#333" }}>{t(titleKey)} Skill</div>
      <div style={{ fontSize: 12, color: "#999", marginTop: 2 }}>{t(descKey)}</div>
    </button>
  );
  return (
    <div>
      <div style={{ fontSize: 13, fontWeight: 600, color: "#333", marginBottom: 8 }}>
        {t("settings.skills.kindQuestion")}
      </div>
      {card("system", "skill-kind-system", "settings.skills.kindSystem", "settings.skills.kindSystemDesc")}
      {card("on-demand", "skill-kind-ondemand", "settings.skills.kindOnDemand", "settings.skills.kindOnDemandDesc")}
    </div>
  );
}
