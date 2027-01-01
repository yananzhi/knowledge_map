import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { apiGetProfile, apiPatchStudent } from "../../services/api/index.js";
import { getUserId } from "../../services/config.js";
import { getCurrentMapId, registerMapSwitchGuard } from "../../services/map-scope.js";
import { useIsMobile } from "../../contexts/DeviceContext.js";
import { confirmDialog } from "../AppDialog/index.js";
import { PinButton } from "../Layout/PinButton.js";
import type { KnowledgePointNode, UserProfile } from "@knowledge-world/shared";

interface ProfilePanelProps {
  open: boolean;
  onClose: () => void;
  pinned?: boolean;
  onPinnedChange?: (v: boolean) => void;
  onDirtyChange?: (dirty: boolean) => void;
}

export function ProfilePanel(props: ProfilePanelProps) {
  // 画像按用户、地图隔离，旧作用域的在途请求也不能更新新面板。
  const userId = getUserId();
  const scopeKey = JSON.stringify([userId, getCurrentMapId()]);
  return <UserProfilePanel key={scopeKey} {...props} userId={userId} />;
}

/**
 * ProfilePanel — 学习画像展示面板（L2：student + 学科统计 + 概念树 mastery 徽标 + 可编辑学生信息）。
 *
 * 数据：open 时 `apiGetProfile(getUserId(), { depth: 2 })`（B2 首次访问后端自动 reconcile 生成）。
 * 编辑：学生信息区“编辑”→ 表单（学段/年级/偏好难度/自我描述 500 字）→ PATCH /api/profile/:userId/student。
 * 展示：student 字段优先，缺的用 inferred_student 补位并打 AI推断 徽章。
 */
function UserProfilePanel({
  open, onClose, pinned, onPinnedChange, onDirtyChange, userId,
}: ProfilePanelProps & { userId: string }) {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const [profile, setProfile] = useState<Partial<UserProfile> | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);

  const [editing, setEditing] = useState(false);
  const [formLevel, setFormLevel] = useState("");
  const [formGrade, setFormGrade] = useState("");
  const [formDiff, setFormDiff] = useState("");
  const [formDesc, setFormDesc] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const student = profile?.student;
  const dirty = editing && (
    formLevel !== (student?.level ?? "") ||
    formGrade !== (student?.grade ?? "") ||
    formDiff !== (student?.preferred_difficulty ?? "") ||
    formDesc !== (student?.self_description ?? "")
  );

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  useEffect(() => {
    if (!dirty) return;
    // 切图会重载整个页面；隐藏侧面板时草稿也需要保护。
    return registerMapSwitchGuard(() => confirmDialog({
      title: t("appDialog.unsavedTitle"),
      message: t("profile.discardOnMapSwitch"),
      tone: "danger",
    }));
  }, [dirty, t]);

  useEffect(() => {
    // 只在重新打开时读取；恢复编辑时保留原始值、草稿及保存失败提示。
    if (!open || editing) return;
    let cancelled = false;
    setLoading(true);
    setError(false);
    setProfile(null);
    apiGetProfile(userId, { depth: 2 })
      .then((p) => {
        if (cancelled) return;
        setProfile(p);
        setLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setError(true);
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // 退出编辑已持有最新的保存结果或取消前的原值，无需再次请求。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, userId]);

  const startEdit = (): void => {
    setFormLevel(student?.level ?? "");
    setFormGrade(student?.grade ?? "");
    setFormDiff(student?.preferred_difficulty ?? "");
    setFormDesc(student?.self_description ?? "");
    setSaveError(null);
    setEditing(true);
  };

  const handleSave = async (): Promise<void> => {
    setSaving(true);
    setSaveError(null);
    const patch: Record<string, unknown> = {};
    const trimmedGrade = formGrade.trim();
    const trimmedDesc = formDesc.trim();
    if (formLevel) patch.level = formLevel;
    if (trimmedGrade) patch.grade = trimmedGrade;
    if (formDiff) patch.preferred_difficulty = formDiff;
    if (trimmedDesc) patch.self_description = trimmedDesc;
    // 空表单不发请求：patch 全空直接关闭编辑态，不写盘
    if (Object.keys(patch).length === 0) {
      setEditing(false);
      setSaving(false);
      return;
    }
    try {
      const updated = await apiPatchStudent(userId, patch);
      setProfile(updated);
      setEditing(false);
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const masteryLabel = (m: string | undefined): { label: string; color: string } => {
    switch (m) {
      case "mastered": return { label: t("profile.mastered"), color: "#2e7d32" };
      case "learning": return { label: t("profile.learning"), color: "#1976d2" };
      case "weak": return { label: t("profile.weak"), color: "#e65100" };
      default: return { label: t("profile.unassessed"), color: "#999" };
    }
  };

  const renderNode = (n: KnowledgePointNode, depth = 0): React.ReactNode => {
    const badge = masteryLabel(n.mastery);
    return (
      <div key={n.name} style={{ paddingLeft: depth * 14 }}>
        <span style={{ fontSize: 13, color: "#333" }}>{n.name}</span>
        <span
          style={{
            marginLeft: 6,
            fontSize: 11,
            color: badge.color,
            border: `1px solid ${badge.color}`,
            borderRadius: 3,
            padding: "0 4px",
          }}
        >
          {badge.label}
        </span>
        {n.children.length > 0 && (
          <div>{n.children.map((c) => renderNode(c, depth + 1))}</div>
        )}
      </div>
    );
  };

  const inferred = (profile as UserProfile | null)?.inferred_student as UserProfile["inferred_student"] | undefined;
  const displayLevel = student?.level ?? inferred?.level;
  const displayGrade = student?.grade ?? inferred?.grade;
  const displayDiff = student?.preferred_difficulty ?? inferred?.preferred_difficulty;
  const displayDesc = student?.self_description ?? inferred?.self_description;
  const isInferred = (field: "level" | "grade" | "diff" | "desc"): boolean => {
    if (field === "level") return !student?.level && !!inferred?.level;
    if (field === "grade") return !student?.grade && !!inferred?.grade;
    if (field === "diff") return !student?.preferred_difficulty && !!inferred?.preferred_difficulty;
    return !student?.self_description && !!inferred?.self_description;
  };

  return (
    <>
      {open && !(pinned && !isMobile) && (
        <div
          onClick={onClose}
          style={
            isMobile
              ? {
                  position: "fixed",
                  inset: 0,
                  backgroundColor: "rgba(0,0,0,0.3)",
                  zIndex: 100,
                }
              : {
                  position: "fixed",
                  top: 32,
                  left: 48,
                  right: 0,
                  bottom: 0,
                  backgroundColor: "rgba(0,0,0,0.15)",
                  zIndex: 100,
                }
          }
        />
      )}

      <div
        inert={!open}
        aria-hidden={!open}
        style={{
          position: "fixed",
          top: isMobile ? undefined : pinned ? 0 : 32,
          left: isMobile ? undefined : 48,
          bottom: 0,
          width: isMobile ? "100%" : 380,
          height: isMobile ? "100%" : undefined,
          backgroundColor: "#fff",
          borderRight: isMobile ? undefined : "1px solid #e0e0e0",
          zIndex: 101,
          transform: open
            ? (isMobile ? "translateY(0)" : "translateX(0)")
            : isMobile
              ? "translateY(100%)"
              : "translateX(calc(-100% - 48px))",
          transition: "transform 0.25s ease",
          display: "flex",
          flexDirection: "column",
          boxShadow: open ? (isMobile ? "0 -2px 8px rgba(0,0,0,0.1)" : "2px 0 8px rgba(0,0,0,0.1)") : "none",
        }}
      >
        <div
          style={{
            padding: "12px 16px",
            borderBottom: "1px solid #e0e0e0",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexShrink: 0,
          }}
        >
          <span style={{ fontSize: 16, fontWeight: 600 }}>{t("profile.title")}</span>
          <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
            {!isMobile && onPinnedChange && (
              <PinButton pinned={!!pinned} onToggle={() => onPinnedChange(!pinned)} />
            )}
            <button
              onClick={onClose}
              aria-label={t("common.close")}
              style={{
                border: "none",
                background: "transparent",
                cursor: "pointer",
                fontSize: 20,
                color: "#999",
                lineHeight: 1,
                minHeight: 44,
                minWidth: 44,
              }}
            >
              ×
            </button>
          </div>
        </div>

        <div style={{ flex: 1, overflowY: "auto", padding: 16 }}>
          {loading && <div style={{ fontSize: 14, color: "#666" }}>{t("profile.loading")}</div>}
          {error && <div style={{ fontSize: 14, color: "#d32f2f" }}>{t("profile.error")}</div>}
          {!loading && !error && (!profile || (profile.subjects ?? []).length === 0) && (
            <>
              {/* 学生信息区即便无学科也展示（可编辑） */}
              <div style={{ marginBottom: 16 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
                  <span style={{ fontSize: 13, fontWeight: 600, color: "#555" }}>{t("profile.studentSection")}</span>
                  {!editing && (
                    <button
                      onClick={startEdit}
                      style={{ fontSize: 12, color: "#1976d2", border: "1px solid #1976d2", background: "#fff", borderRadius: 4, padding: "2px 8px", cursor: "pointer" }}
                    >
                      {t("profile.edit")}
                    </button>
                  )}
                </div>
                {!editing ? (
                  <div style={{ fontSize: 13, color: "#333" }}>
                    <div>
                      {t("profile.level")}: {displayLevel ? t(`profile.level.${displayLevel}`, { defaultValue: displayLevel }) : t("profile.notSet")}
                      {isInferred("level") && <span style={{ marginLeft: 6, fontSize: 11, color: "#e65100", border: "1px solid #e65100", borderRadius: 3, padding: "0 4px" }}>{t("profile.inferredBadge")}</span>}
                    </div>
                    {displayGrade && <div>{t("profile.grade")}: {displayGrade}{isInferred("grade") && <span style={{ marginLeft: 6, fontSize: 11, color: "#e65100", border: "1px solid #e65100", borderRadius: 3, padding: "0 4px" }}>{t("profile.inferredBadge")}</span>}</div>}
                    {displayDiff && <div>{t("profile.preferredDifficulty")}: {t(`profile.difficulty.${displayDiff}`, { defaultValue: displayDiff })}{isInferred("diff") && <span style={{ marginLeft: 6, fontSize: 11, color: "#e65100", border: "1px solid #e65100", borderRadius: 3, padding: "0 4px" }}>{t("profile.inferredBadge")}</span>}</div>}
                    {displayDesc && <div style={{ marginTop: 6, whiteSpace: "pre-wrap", background: "#f5f5f5", padding: 8, borderRadius: 4 }}>{displayDesc}{isInferred("desc") && <span style={{ marginLeft: 6, fontSize: 11, color: "#e65100" }}>({t("profile.inferredBadge")})</span>}</div>}
                  </div>
                ) : (
                  <fieldset disabled={saving} style={{ display: "flex", flexDirection: "column", gap: 8, border: 0, margin: 0, padding: 0, minWidth: 0 }}>
                    <label style={{ fontSize: 12, color: "#555" }}>{t("profile.level")}
                      <select value={formLevel} onChange={(e) => setFormLevel(e.target.value)} style={{ width: "100%", marginTop: 4, padding: 6, border: "1px solid #ccc", borderRadius: 4 }}>
                        <option value="">{t("profile.notSet")}</option>
                        <option value="primary">{t("profile.level.primary")}</option>
                        <option value="middle">{t("profile.level.middle")}</option>
                        <option value="high">{t("profile.level.high")}</option>
                        <option value="college">{t("profile.level.college")}</option>
                        <option value="general">{t("profile.level.general")}</option>
                      </select>
                    </label>
                    <label style={{ fontSize: 12, color: "#555" }}>{t("profile.grade")}
                      <input value={formGrade} onChange={(e) => setFormGrade(e.target.value)} placeholder="如：初二" style={{ width: "100%", marginTop: 4, padding: 6, border: "1px solid #ccc", borderRadius: 4 }} />
                    </label>
                    <label style={{ fontSize: 12, color: "#555" }}>{t("profile.preferredDifficulty")}
                      <select value={formDiff} onChange={(e) => setFormDiff(e.target.value)} style={{ width: "100%", marginTop: 4, padding: 6, border: "1px solid #ccc", borderRadius: 4 }}>
                        <option value="">{t("profile.notSet")}</option>
                        <option value="easy">{t("profile.difficulty.easy")}</option>
                        <option value="medium">{t("profile.difficulty.medium")}</option>
                        <option value="hard">{t("profile.difficulty.hard")}</option>
                      </select>
                    </label>
                    <label style={{ fontSize: 12, color: "#555" }}>{t("profile.selfDescription")}
                      <textarea value={formDesc} onChange={(e) => setFormDesc(e.target.value)} maxLength={500} rows={3} placeholder={t("profile.selfDescriptionPlaceholder")} style={{ width: "100%", marginTop: 4, padding: 6, border: "1px solid #ccc", borderRadius: 4, resize: "vertical" }} />
                      <div style={{ fontSize: 11, color: formDesc.length > 480 ? "#e65100" : "#999", textAlign: "right" }}>{formDesc.length}/500</div>
                      <div style={{ fontSize: 11, color: "#999" }}>{t("profile.selfDescriptionHint")}</div>
                    </label>
                    {saveError && <div style={{ fontSize: 12, color: "#d32f2f" }}>{t("profile.saveFailed", { error: saveError })}</div>}
                    <div style={{ display: "flex", gap: 8 }}>
                      <button onClick={() => setEditing(false)} disabled={saving} style={{ flex: 1, padding: 6, border: "1px solid #ccc", background: "#fff", borderRadius: 4, cursor: "pointer" }}>{t("common.cancel")}</button>
                      <button onClick={handleSave} disabled={saving} style={{ flex: 1, padding: 6, border: "none", background: "#1976d2", color: "#fff", borderRadius: 4, cursor: "pointer" }}>{saving ? t("profile.saving") : t("common.save")}</button>
                    </div>
                  </fieldset>
                )}
              </div>
              <div style={{ fontSize: 14, color: "#666" }}>{t("profile.empty")}</div>
            </>
          )}
          {!loading && !error && profile && (profile.subjects ?? []).length > 0 && (
            <>
              <div style={{ marginBottom: 16 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
                  <span style={{ fontSize: 13, fontWeight: 600, color: "#555" }}>{t("profile.studentSection")}</span>
                  {!editing && (
                    <button
                      onClick={startEdit}
                      style={{ fontSize: 12, color: "#1976d2", border: "1px solid #1976d2", background: "#fff", borderRadius: 4, padding: "2px 8px", cursor: "pointer" }}
                    >
                      {t("profile.edit")}
                    </button>
                  )}
                </div>
                {!editing ? (
                  <div style={{ fontSize: 13, color: "#333" }}>
                    <div>
                      {t("profile.level")}: {displayLevel ? t(`profile.level.${displayLevel}`, { defaultValue: displayLevel }) : t("profile.notSet")}
                      {isInferred("level") && <span style={{ marginLeft: 6, fontSize: 11, color: "#e65100", border: "1px solid #e65100", borderRadius: 3, padding: "0 4px" }}>{t("profile.inferredBadge")}</span>}
                    </div>
                    {displayGrade && <div>{t("profile.grade")}: {displayGrade}{isInferred("grade") && <span style={{ marginLeft: 6, fontSize: 11, color: "#e65100", border: "1px solid #e65100", borderRadius: 3, padding: "0 4px" }}>{t("profile.inferredBadge")}</span>}</div>}
                    {displayDiff && <div>{t("profile.preferredDifficulty")}: {t(`profile.difficulty.${displayDiff}`, { defaultValue: displayDiff })}{isInferred("diff") && <span style={{ marginLeft: 6, fontSize: 11, color: "#e65100", border: "1px solid #e65100", borderRadius: 3, padding: "0 4px" }}>{t("profile.inferredBadge")}</span>}</div>}
                    {displayDesc && <div style={{ marginTop: 6, whiteSpace: "pre-wrap", background: "#f5f5f5", padding: 8, borderRadius: 4 }}>{displayDesc}{isInferred("desc") && <span style={{ marginLeft: 6, fontSize: 11, color: "#e65100" }}>({t("profile.inferredBadge")})</span>}</div>}
                    {student?.effective_explanations && student.effective_explanations.length > 0 && <div>{t("profile.effectiveExplanations")}: {student.effective_explanations.join("、")}</div>}
                    {student?.struggle_topics && student.struggle_topics.length > 0 && <div>{t("profile.struggleTopics")}: {student.struggle_topics.join("、")}</div>}
                    {student?.common_mistakes && student.common_mistakes.length > 0 && <div>{t("profile.commonMistakes")}: {student.common_mistakes.join("、")}</div>}
                  </div>
                ) : (
                  <fieldset disabled={saving} style={{ display: "flex", flexDirection: "column", gap: 8, border: 0, margin: 0, padding: 0, minWidth: 0 }}>
                    <label style={{ fontSize: 12, color: "#555" }}>{t("profile.level")}
                      <select value={formLevel} onChange={(e) => setFormLevel(e.target.value)} style={{ width: "100%", marginTop: 4, padding: 6, border: "1px solid #ccc", borderRadius: 4 }}>
                        <option value="">{t("profile.notSet")}</option>
                        <option value="primary">{t("profile.level.primary")}</option>
                        <option value="middle">{t("profile.level.middle")}</option>
                        <option value="high">{t("profile.level.high")}</option>
                        <option value="college">{t("profile.level.college")}</option>
                        <option value="general">{t("profile.level.general")}</option>
                      </select>
                    </label>
                    <label style={{ fontSize: 12, color: "#555" }}>{t("profile.grade")}
                      <input value={formGrade} onChange={(e) => setFormGrade(e.target.value)} placeholder="如：初二" style={{ width: "100%", marginTop: 4, padding: 6, border: "1px solid #ccc", borderRadius: 4 }} />
                    </label>
                    <label style={{ fontSize: 12, color: "#555" }}>{t("profile.preferredDifficulty")}
                      <select value={formDiff} onChange={(e) => setFormDiff(e.target.value)} style={{ width: "100%", marginTop: 4, padding: 6, border: "1px solid #ccc", borderRadius: 4 }}>
                        <option value="">{t("profile.notSet")}</option>
                        <option value="easy">{t("profile.difficulty.easy")}</option>
                        <option value="medium">{t("profile.difficulty.medium")}</option>
                        <option value="hard">{t("profile.difficulty.hard")}</option>
                      </select>
                    </label>
                    <label style={{ fontSize: 12, color: "#555" }}>{t("profile.selfDescription")}
                      <textarea value={formDesc} onChange={(e) => setFormDesc(e.target.value)} maxLength={500} rows={3} placeholder={t("profile.selfDescriptionPlaceholder")} style={{ width: "100%", marginTop: 4, padding: 6, border: "1px solid #ccc", borderRadius: 4, resize: "vertical" }} />
                      <div style={{ fontSize: 11, color: formDesc.length > 480 ? "#e65100" : "#999", textAlign: "right" }}>{formDesc.length}/500</div>
                      <div style={{ fontSize: 11, color: "#999" }}>{t("profile.selfDescriptionHint")}</div>
                    </label>
                    {saveError && <div style={{ fontSize: 12, color: "#d32f2f" }}>{t("profile.saveFailed", { error: saveError })}</div>}
                    <div style={{ display: "flex", gap: 8 }}>
                      <button onClick={() => setEditing(false)} disabled={saving} style={{ flex: 1, padding: 6, border: "1px solid #ccc", background: "#fff", borderRadius: 4, cursor: "pointer" }}>{t("common.cancel")}</button>
                      <button onClick={handleSave} disabled={saving} style={{ flex: 1, padding: 6, border: "none", background: "#1976d2", color: "#fff", borderRadius: 4, cursor: "pointer" }}>{saving ? t("profile.saving") : t("common.save")}</button>
                    </div>
                  </fieldset>
                )}
              </div>
              {(profile.subjects ?? []).map((s) => (
                <div key={s.name} style={{ marginBottom: 14 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
                    <span style={{ fontSize: 14, fontWeight: 600, color: "#333" }}>{s.name}</span>
                    <span style={{ fontSize: 12, color: "#888" }}>
                      {t("profile.quizCount")}: {s.stats.quizzes}
                    </span>
                  </div>
                  <div style={{ fontSize: 12, color: "#888", marginBottom: 4 }}>
                    {s.stats.learned_count > 0 && (
                      <span style={{ marginRight: 10 }}>
                        {t("profile.mastered")}: {s.stats.learned_count}
                      </span>
                    )}
                    {s.stats.weak_count > 0 && (
                      <span style={{ marginRight: 10 }}>
                        {t("profile.weak")}: {s.stats.weak_count}
                      </span>
                    )}
                    <span>
                      {t("profile.nodeCount")}: {s.stats.node_count}
                    </span>
                  </div>
                  {s.knowledge_tree.map((n) => renderNode(n))}
                </div>
              ))}
            </>
          )}
        </div>
      </div>
    </>
  );
}
