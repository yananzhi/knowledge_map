/**
 * SkillReviewBox.tsx — 审核结论展示（S16 R7，保存警告框与行内"检查"共用）。
 *
 * 只渲染：冲突对（双方名字 + 主题/原因/建议）/ 做不到 / 含糊三节；
 * 空结论显示"无问题"。按钮由调用方放（保存框：返回修改/坚持保存；检查面板：关闭）。
 */
import type { SkillReviewResult } from "../../services/api/skills.js";

export interface SkillReviewBoxProps {
  result: SkillReviewResult;
  t: (key: string, options?: Record<string, unknown>) => string;
}

const sectionTitleStyle = { fontSize: 12, fontWeight: 600, color: "#333", margin: "8px 0 4px" } as const;

export function SkillReviewBox(props: SkillReviewBoxProps) {
  const { result, t } = props;
  const empty =
    result.conflicts.length === 0 &&
    result.unexecutable.length === 0 &&
    result.ambiguities.length === 0;
  if (empty) {
    return (
      <div style={{ fontSize: 12, color: "#666" }}>
        {t("settings.skills.reviewNone")}
      </div>
    );
  }
  return (
    <div style={{ fontSize: 12, color: "#333" }}>
      {result.conflicts.length > 0 && (
        <div>
          <div style={sectionTitleStyle}>
            {t("settings.skills.reviewConflicts")}
          </div>
          {result.conflicts.map((c, i) => (
            <div key={i} style={{ marginBottom: 6, paddingLeft: 8, borderLeft: "2px solid #d9534f" }}>
              <div>
                「{c.a}」⇄「{c.b}」（{c.topic}）
              </div>
              <div style={{ color: "#666" }}>{c.why}</div>
              <div style={{ color: "#666" }}>{c.suggestion}</div>
            </div>
          ))}
        </div>
      )}
      {result.unexecutable.length > 0 && (
        <div>
          <div style={sectionTitleStyle}>
            {t("settings.skills.reviewUnexecutable")}
          </div>
          {result.unexecutable.map((u, i) => (
            <div key={i} style={{ marginBottom: 6, paddingLeft: 8, borderLeft: "2px solid #f0ad4e" }}>
              <div>「{u.ref}」——{u.reason}</div>
              <div style={{ color: "#666" }}>{u.rewrite}</div>
            </div>
          ))}
        </div>
      )}
      {result.ambiguities.length > 0 && (
        <div>
          <div style={sectionTitleStyle}>
            {t("settings.skills.reviewAmbiguities")}
          </div>
          {result.ambiguities.map((a, i) => (
            <div key={i} style={{ marginBottom: 6, paddingLeft: 8, borderLeft: "2px solid #5bc0de" }}>
              <div>「{a.userTerm}」：{a.clarifyingQuestion}</div>
              <div style={{ color: "#666" }}>{a.candidates.join(" / ")}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
