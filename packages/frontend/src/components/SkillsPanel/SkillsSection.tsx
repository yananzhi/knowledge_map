/**
 * SkillsSection.tsx — Skill 管理面板的**内容体**：列表 + 行内 ⋯ 菜单 + 删除确认 + 编辑器。
 *
 * 壳层在 `SkillsPanel`（左侧栏独立入口）；本文件不管面板边框/标题/关闭按钮。
 *
 * 决策落地：D1 维持内置保护（后端仍拒绝用户占用内置名）· **内置进列表（S6 反转展示）**：
 * 内置区只显名称 + i18n 通用标签 + 查看 + 开关（"查看"只读展示 description/instructions 原文，
 * 无编辑/删除入口；原 D3「复制为我的」保持移除）· D4/D5（name 展示/只读）沿用 ·
 * D6 不展示项目级（接口仍返回，此处过滤）· D7 不做预览 · D8 不做试运行 · D9 上限见 skills-helpers。
 *
 * 生效语义（M10-UI §3.4 三处一致）：列表行「生效中 · 改动下一轮对话生效」；
 * 保存 toast「已保存，下一轮对话生效」；编辑器内常驻提示。
 */
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useIsMobile } from "../../contexts/DeviceContext.js";
import { getUserId } from "../../services/config.js";
import {
  apiCreateSkill,
  apiDeleteSkill,
  apiListSkills,
  apiReadSkill,
  apiReviewSkill,
  apiSetSkillEnabled,
  apiWriteSkill,
  type SkillDetail,
  type SkillListEntry,
  type SkillReviewResult,
  type SkillSystemUsage,
} from "../../services/api/skills.js";
import { draftKind, parseSkillMarkdownLoose, type SkillDraft } from "./skills-helpers.js";
import { SkillEditorModal, type EditorMode } from "./SkillEditorModal.js";
import { BuiltinSkillViewModal } from "./BuiltinSkillViewModal.js";
import { SkillReviewBox } from "./SkillReviewBox.js";

const EMPTY_DRAFT: SkillDraft = { id: "", title: "", description: "", instructions: "" };

interface EditorState {
  mode: EditorMode;
  initial: SkillDraft;
}

interface SkillsSectionProps {
  /**
   * 「用对话创建」入口（可选）：由 Layout 提供 —— 关面板 + 把一句固定话术预填进聊天输入框。
   * 缺席时不渲染该按钮（保持 SkillsSection 可在测试/其它容器里独立渲染）。
   */
  onCreateByChat?: () => void;
}

export function SkillsSection({ onCreateByChat }: SkillsSectionProps = {}) {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const userId = getUserId();

  const [skills, setSkills] = useState<SkillListEntry[]>([]);
  const [userRootMissing, setUserRootMissing] = useState(false);
  const [systemUsage, setSystemUsage] = useState<SkillSystemUsage | null>(null);
  const [systemLastChanged, setSystemLastChanged] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [disableBuiltinTarget, setDisableBuiltinTarget] = useState<string | null>(null);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  /** S16 行内"检查"结论（标题 + 结果；null=未打开）。 */
  const [checkTarget, setCheckTarget] = useState<{ title: string; result: SkillReviewResult } | null>(null);
  const [checking, setChecking] = useState(false);
  /**
   * 需求1：内置行只读查看（entry + 异步拉到的全文；detail null=加载中）。
   * 只读展示 description/instructions 原文，无编辑入口。
   */
  const [viewBuiltin, setViewBuiltin] = useState<{ entry: SkillListEntry; detail: SkillDetail | null } | null>(null);

  const reload = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const result = await apiListSkills(userId);
      setSkills(result.skills);
      setUserRootMissing(result.userRootMissing);
      setSystemUsage(result.systemUsage);
      setSystemLastChanged(result.systemLastChanged);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [userId]);

  useEffect(() => { void reload(); }, [reload]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 3000);
    return () => clearTimeout(timer);
  }, [toast]);

  // D6：不展示项目级（终端用户无法操作它；开发者在 Debug 页看）。
  // S6：内置（ts-builtin）进独立内置区 —— 名称 + i18n 通用标签 + 查看（只读原文）+ 开关。
  const mine = skills.filter((s) => s.source === "user-file");
  const builtins = skills.filter((s) => s.source === "ts-builtin");

  /** i18n 查表（缺 key 回落，避免未来新增内置时界面冒生 key）。 */
  const builtinLabel = (name: string, fallback: string): string => {
    const key = `settings.skills.builtinLabel_${name}`;
    const text = t(key);
    return text === key ? fallback : text;
  };
  const builtinEffect = (name: string): string => {
    const key = `settings.skills.builtinEffect_${name}`;
    const text = t(key);
    return text === key ? name : text;
  };

  const openCreate = useCallback(() => {
    setMenuFor(null);
    // 新建：draft.id 为空 ⇒ 前端不写 name，ID 由服务端生成并盖章
    setEditor({ mode: "create", initial: EMPTY_DRAFT });
  }, []);

  const openEdit = useCallback(async (entry: SkillListEntry) => {
    setMenuFor(null);
    try {
      const detail: SkillDetail = await apiReadSkill(userId, entry.name, "user-file");
      setEditor({
        mode: "edit",
        initial: parseSkillMarkdownLoose(detail.raw),
      });
    } catch (err) {
      setToast(err instanceof Error ? err.message : String(err));
    }
  }, [userId]);

  const save = useCallback(async (draft: SkillDraft, raw: string) => {
    if (!editor) return;
    if (editor.mode === "edit") {
      // PUT 的 name 是 Skill ID（不可改）；展示名的改动就在 raw 的 title 里
      await apiWriteSkill(userId, draft.id, raw);
    } else {
      // 新建只送展示名 —— ID 由服务端推导
      await apiCreateSkill(userId, { title: draft.title, raw });
    }
    setEditor(null);
    setToast(t("settings.skills.saveSuccess"));
    await reload();
  }, [editor, reload, t, userId]);

  /** S16：编辑器保存前审核（与行内"检查"共用同一接口）。 */
  const reviewDraft = useCallback(async (draft: SkillDraft): Promise<SkillReviewResult> => {
    return apiReviewSkill(userId, {
      kind: draftKind(draft),
      title: draft.title,
      description: draft.description,
      instructions: draft.instructions,
    });
  }, [userId]);

  /** S16：行内"检查"——读全文后跑审核，结果进内联面板（只读，不落盘）。 */
  const runCheck = useCallback(async (entry: SkillListEntry) => {
    setMenuFor(null);
    setChecking(true);
    try {
      const detail: SkillDetail = await apiReadSkill(userId, entry.name, "user-file");
      const result = await apiReviewSkill(userId, {
        kind: entry.kind,
        title: detail.title,
        description: detail.description,
        instructions: detail.instructions,
      });
      setCheckTarget({ title: detail.title, result });
    } catch (err) {
      setToast(err instanceof Error ? err.message : String(err));
    } finally {
      setChecking(false);
    }
  }, [userId]);

  const confirmDelete = useCallback(async () => {
    if (!deleteTarget) return;
    try {
      await apiDeleteSkill(userId, deleteTarget);
      setToast(t("settings.skills.deleteSuccess"));
    } catch (err) {
      setToast(err instanceof Error ? err.message : String(err));
    } finally {
      setDeleteTarget(null);
      await reload();
    }
  }, [deleteTarget, reload, t, userId]);

  const toggleUser = useCallback(async (entry: SkillListEntry) => {
    setMenuFor(null);
    try {
      await apiSetSkillEnabled(userId, entry.name, entry.reason === "disabled");
      setToast(t("settings.skills.toggleSuccess"));
    } catch (err) {
      setToast(err instanceof Error ? err.message : String(err));
    } finally {
      await reload();
    }
  }, [reload, t, userId]);

  const toggleBuiltin = useCallback((entry: SkillListEntry) => {
    // 停用走危险确认；启用直接执行
    if (entry.reason !== "disabled") {
      setDisableBuiltinTarget(entry.name);
      return;
    }
    void (async () => {
      try {
        await apiSetSkillEnabled(userId, entry.name, true);
        setToast(t("settings.skills.toggleSuccess"));
      } catch (err) {
        setToast(err instanceof Error ? err.message : String(err));
      } finally {
        await reload();
      }
    })();
  }, [reload, t, userId]);

  const confirmDisableBuiltin = useCallback(async () => {
    if (!disableBuiltinTarget) return;
    try {
      await apiSetSkillEnabled(userId, disableBuiltinTarget, false);
      setToast(t("settings.skills.toggleSuccess"));
    } catch (err) {
      setToast(err instanceof Error ? err.message : String(err));
    } finally {
      setDisableBuiltinTarget(null);
      await reload();
    }
  }, [disableBuiltinTarget, reload, t, userId]);

  /** 需求1：打开内置查看（先占位进框，再异步读全文；失败 toast 并关框）。 */
  const openBuiltinView = useCallback(async (entry: SkillListEntry) => {
    setViewBuiltin({ entry, detail: null });
    try {
      const detail: SkillDetail = await apiReadSkill(userId, entry.name, "ts-builtin");
      setViewBuiltin({ entry, detail });
    } catch (err) {
      setViewBuiltin(null);
      setToast(err instanceof Error ? err.message : String(err));
    }
  }, [userId]);

  return (
    <div>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 8, marginBottom: 8 }}>
        {onCreateByChat && (
          <button
            type="button"
            onClick={onCreateByChat}
            style={{ background: "#f0f0f0", color: "#333", border: "1px solid #e0e0e0", borderRadius: 4, padding: "6px 12px", fontSize: 13, cursor: "pointer" }}
          >
            {t("settings.skills.createByChat")}
          </button>
        )}
        <button
          type="button"
          onClick={openCreate}
          style={{ background: "#4a90d9", color: "#fff", border: "none", borderRadius: 4, padding: "6px 12px", fontSize: 13, cursor: "pointer" }}
        >
          ＋ {t("settings.skills.new")}
        </button>
      </div>

      {systemUsage && (
        <div data-testid="system-usage-bar" style={{ fontSize: 12, color: "#666", marginBottom: 8 }}>
          {t("settings.skills.usageBar", { count: systemUsage.count, countCap: systemUsage.countCap, chars: systemUsage.chars })}
          {systemUsage.chars > systemUsage.warnChars && (
            <span style={{ color: "#d9534f" }}>{t("settings.skills.usageWarn")}</span>
          )}
          {systemUsage.count > 0 && systemLastChanged && (
            <span style={{ marginLeft: 8, color: "#999" }}>
              {t("settings.skills.lastChanged", { time: new Date(systemLastChanged).toLocaleString() })}
            </span>
          )}
        </div>
      )}

      {loadError && (
        <div style={{ padding: "8px 10px", background: "#fdecea", color: "#d9534f", borderRadius: 4, fontSize: 12, marginBottom: 8 }}>
          {t("settings.skills.loadFailed")}：{loadError}
          <button type="button" onClick={() => void reload()}
            style={{ marginLeft: 8, background: "none", border: "none", color: "#4a90d9", cursor: "pointer", fontSize: 12 }}>
            {t("settings.skills.retry")}
          </button>
        </div>
      )}

      <div style={{ border: "1px solid #e0e0e0", borderRadius: 6, overflow: "hidden" }}>
        {mine.map((entry) => (
          <SkillRow
            key={`mine-${entry.name}`}
            entry={entry}
            badge={t("settings.skills.sourceMine")}
            isMobile={isMobile}
            t={t}
            menuOpen={menuFor === `mine-${entry.name}`}
            onToggleMenu={() => setMenuFor((cur) => (cur === `mine-${entry.name}` ? null : `mine-${entry.name}`))}
            actions={[
              {
                label: entry.reason === "disabled"
                  ? t("settings.skills.actionEnable")
                  : t("settings.skills.actionDisable"),
                onClick: () => void toggleUser(entry),
                testid: `skill-toggle-${entry.name}`,
              },
              { label: t("settings.skills.actionEdit"), onClick: () => void openEdit(entry) },
              {
                label: t("settings.skills.actionCheck"),
                onClick: () => void runCheck(entry),
                testid: `skill-check-${entry.name}`,
              },
              {
                label: t("settings.skills.actionDelete"),
                danger: true,
                onClick: () => { setMenuFor(null); setDeleteTarget(entry.name); },
              },
            ]}
          />
        ))}
        {mine.length === 0 && (
          <div style={{ padding: "12px", fontSize: 12, color: "#999", background: "#fafafa" }}>
            {t("settings.skills.empty")}
          </div>
        )}
        {userRootMissing && mine.length === 0 && null}
      </div>

      {deleteTarget && (
        <div style={{ marginTop: 8, padding: "10px 12px", border: "1px solid #f0c8c6", borderRadius: 6, background: "#fdf7f7" }}>
          <div style={{ fontSize: 12, color: "#333", marginBottom: 8 }}>
            {t("settings.skills.deleteConfirm", { name: deleteTarget })}
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" onClick={() => setDeleteTarget(null)}
              style={{ background: "#f0f0f0", border: "none", borderRadius: 4, padding: "4px 10px", fontSize: 13, cursor: "pointer" }}>
              {t("common.cancel")}
            </button>
            <button type="button" onClick={() => void confirmDelete()}
              style={{ background: "#d9534f", color: "#fff", border: "none", borderRadius: 4, padding: "4px 10px", fontSize: 13, cursor: "pointer" }}>
              {t("common.delete")}
            </button>
          </div>
        </div>
      )}

      {builtins.length > 0 && (
        <div data-testid="builtin-section" style={{ marginTop: 12 }}>
          <div style={{ fontSize: 12, color: "#999", marginBottom: 4 }}>{t("settings.skills.builtinSection")}</div>
          <div style={{ border: "1px solid #e0e0e0", borderRadius: 6, overflow: "hidden" }}>
            {builtins.map((entry) => (
              <BuiltinRow
                key={`builtin-${entry.name}`}
                entry={entry}
                label={builtinLabel(entry.name, entry.title)}
                t={t}
                onToggle={() => toggleBuiltin(entry)}
                onView={() => void openBuiltinView(entry)}
              />
            ))}
          </div>
        </div>
      )}

      {disableBuiltinTarget && (
        <div data-testid="disable-builtin-confirm" style={{ marginTop: 8, padding: "10px 12px", border: "1px solid #f0c8c6", borderRadius: 6, background: "#fdf7f7" }}>
          <div style={{ fontSize: 13, fontWeight: 600, color: "#333", marginBottom: 6 }}>
            {t("settings.skills.disableBuiltinTitle", { name: disableBuiltinTarget })}
          </div>
          <div style={{ fontSize: 12, color: "#666", marginBottom: 8 }}>
            {t("settings.skills.disableBuiltinBody", { effect: builtinEffect(disableBuiltinTarget) })}
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" onClick={() => setDisableBuiltinTarget(null)}
              style={{ background: "#f0f0f0", border: "none", borderRadius: 4, padding: "4px 10px", fontSize: 13, cursor: "pointer" }}>
              {t("common.cancel")}
            </button>
            <button type="button" onClick={() => void confirmDisableBuiltin()}
              style={{ background: "#d9534f", color: "#fff", border: "none", borderRadius: 4, padding: "4px 10px", fontSize: 13, cursor: "pointer" }}>
              {t("settings.skills.actionDisable")}
            </button>
          </div>
        </div>
      )}

      {toast && (
        <div style={{ marginTop: 8, fontSize: 12, color: "#4a90d9" }} role="status">{toast}</div>
      )}
      {loading && <div style={{ marginTop: 8, fontSize: 12, color: "#999" }}>{t("common.loading")}</div>}

      {checkTarget && (
        <div data-testid="skill-review-panel" style={{ marginTop: 8, padding: "10px 12px", border: "1px solid #e0e0e0", borderRadius: 6, background: "#fafafa" }}>
          <div style={{ fontSize: 13, fontWeight: 600, color: "#333", marginBottom: 4 }}>
            {t("settings.skills.reviewCheckTitle")}：{checkTarget.title}
          </div>
          <SkillReviewBox result={checkTarget.result} t={t} />
          <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 8 }}>
            <button type="button" onClick={() => setCheckTarget(null)}
              style={{ background: "#f0f0f0", border: "none", borderRadius: 4, padding: "4px 10px", fontSize: 13, cursor: "pointer" }}>
              {t("common.close")}
            </button>
          </div>
        </div>
      )}
      {checking && <div style={{ marginTop: 8, fontSize: 12, color: "#999" }}>{t("settings.skills.reviewChecking")}</div>}

      <SkillEditorModal
        open={editor !== null}
        mode={editor?.mode ?? "create"}
        initial={editor?.initial ?? EMPTY_DRAFT}
        t={t}
        onCancel={() => setEditor(null)}
        onSave={save}
        onReview={reviewDraft}
      />
      {viewBuiltin && (
        <BuiltinSkillViewModal
          label={builtinLabel(viewBuiltin.entry.name, viewBuiltin.entry.title)}
          detail={viewBuiltin.detail}
          t={t}
          onClose={() => setViewBuiltin(null)}
        />
      )}
    </div>
  );
}

interface RowAction {
  label: string;
  onClick: () => void;
  danger?: boolean;
  testid?: string;
}

function SkillRow({
  entry,
  badge,
  t,
  isMobile,
  menuOpen,
  onToggleMenu,
  actions,
}: {
  entry: SkillListEntry;
  badge: string;
  t: (key: string, options?: Record<string, unknown>) => string;
  isMobile: boolean;
  menuOpen: boolean;
  onToggleMenu: () => void;
  actions: RowAction[];
}) {
  // 停用与被顶掉互斥展示：停用是用户意图（灰显+已停用），被顶掉才是警告。
  const disabled = entry.reason === "disabled";
  const shadowed = !entry.effective && !disabled;
  const statusLine = disabled
    ? `${t("settings.skills.disabledBadge")} · ${t("settings.skills.takesEffectNextTurn")}`
    : undefined;
  return (
    <div data-testid={`skill-row-${entry.name}`} style={{ borderBottom: "1px solid #f0f0f0", padding: "10px 12px", position: "relative" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <div style={{ flex: 1, fontSize: 13, color: disabled ? "#999" : "#333", wordBreak: "break-all" }}>
          {entry.title}
          {/* 展示名与 ID 不同时才露 ID：让用户找得到磁盘上的目录，又不喧宾夺主 */}
          {entry.title !== entry.name && (
            <span style={{ marginLeft: 6, fontSize: 11, color: "#bbb" }}>{entry.name}</span>
          )}
        </div>
        <span
          data-testid={`skill-kind-${entry.name}`}
          style={{
            fontSize: 11, padding: "1px 6px", borderRadius: 3,
            background: entry.kind === "system" ? "#e8f5e9" : "#eef4fb",
            color: entry.kind === "system" ? "#2e7d32" : "#4a90d9",
          }}
        >
          {entry.kind === "system" ? t("settings.skills.kindSystem") : t("settings.skills.kindOnDemand")}
        </span>
        <span style={{ fontSize: 11, padding: "1px 6px", borderRadius: 3, background: "#eef4fb", color: "#4a90d9" }}>
          {badge}
        </span>
        {disabled && <span style={{ fontSize: 11, color: "#999" }}>{t("settings.skills.disabledBadge")}</span>}
        {shadowed && <span style={{ fontSize: 11, color: "#d9534f" }}>⚠️</span>}
        <button
          type="button"
          aria-label={`${entry.name} actions`}
          onClick={onToggleMenu}
          style={{ background: "none", border: "none", cursor: "pointer", color: "#666", fontSize: 14, padding: "0 4px" }}
        >
          ⋯
        </button>
      </div>
      <div style={{ fontSize: 12, color: "#666", marginTop: 4, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: isMobile ? "normal" : "nowrap" }}>
        {shadowed ? t("settings.skills.shadowedByBuiltin") : entry.description}
      </div>
      <div style={{ fontSize: 12, color: shadowed ? "#d9534f" : "#999", marginTop: 2 }}>
        {statusLine ?? (shadowed
          ? (entry.reason ?? t("settings.skills.shadowedByBuiltin"))
          : `${t("settings.skills.effective")} · ${t("settings.skills.takesEffectNextTurn")}`)}
        {entry.oversized && <span style={{ marginLeft: 6, color: "#d9534f" }}>oversized</span>}
      </div>
      {menuOpen && (
        <div style={{ position: "absolute", right: 8, top: 30, background: "#fff", border: "1px solid #e0e0e0", borderRadius: 4, boxShadow: "0 2px 8px rgba(0,0,0,0.12)", zIndex: 5 }}>
          {actions.map((a) => (
            <button
              key={a.label}
              type="button"
              data-testid={a.testid}
              onClick={a.onClick}
              style={{
                display: "block", width: "100%", textAlign: "left", background: "none", border: "none",
                padding: "6px 12px", fontSize: 12, cursor: "pointer", color: a.danger ? "#d9534f" : "#333",
              }}
            >
              {a.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * 内置行（S6 + 需求1）：只读开关行 + "查看"入口。
 * "查看"只读展示 description/instructions 原文（BuiltinSkillViewModal），无编辑/删除入口。
 */
function BuiltinRow({
  entry,
  label,
  t,
  onToggle,
  onView,
}: {
  entry: SkillListEntry;
  label: string;
  t: (key: string, options?: Record<string, unknown>) => string;
  onToggle: () => void;
  onView: () => void;
}) {
  const disabled = entry.reason === "disabled";
  return (
    <div data-testid={`builtin-row-${entry.name}`} style={{ borderBottom: "1px solid #f0f0f0", padding: "8px 12px" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <div style={{ flex: 1, fontSize: 13, color: disabled ? "#999" : "#333" }}>
          {label}
          <span style={{ marginLeft: 6, fontSize: 11, color: "#bbb" }}>{entry.name}</span>
        </div>
        <span style={{ fontSize: 11, padding: "1px 6px", borderRadius: 3, background: "#f0f0f0", color: "#888" }}>
          {t("settings.skills.builtinReadonly")}
        </span>
        {disabled && <span style={{ fontSize: 11, color: "#999" }}>{t("settings.skills.disabledBadge")}</span>}
        <button
          type="button"
          data-testid={`builtin-view-${entry.name}`}
          onClick={onView}
          style={{
            background: "none", border: "1px solid #e0e0e0", borderRadius: 4,
            padding: "2px 8px", fontSize: 12, cursor: "pointer", color: "#4a90d9",
          }}
        >
          {t("settings.skills.actionView")}
        </button>
        <button
          type="button"
          data-testid={`builtin-toggle-${entry.name}`}
          onClick={onToggle}
          style={{
            background: "none", border: "1px solid #e0e0e0", borderRadius: 4,
            padding: "2px 8px", fontSize: 12, cursor: "pointer", color: disabled ? "#4a90d9" : "#666",
          }}
        >
          {disabled ? t("settings.skills.actionEnable") : t("settings.skills.actionDisable")}
        </button>
      </div>
    </div>
  );
}
