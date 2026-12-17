/**
 * BuiltinSkillViewModal.tsx — 内置 Skill 只读查看弹框（需求1）。
 *
 * 只读展示：标题 + ID + 何时使用（manifest description）+ 指令正文（instructions）。
 * 无编辑/保存入口；纯文本节点渲染（禁 dangerouslySetInnerHTML）。
 *
 * 定位红线（与 SkillEditorModal 同因）：必须 `createPortal` 到 `document.body`，
 * 不得留在带 transform 的面板子树里，否则 fixed 以面板为包含块而错位。
 */
import { createPortal } from "react-dom";
import { useIsMobile } from "../../contexts/DeviceContext.js";
import type { SkillDetail } from "../../services/api/skills.js";

export interface BuiltinSkillViewModalProps {
  /** 行上显示的中文标签（如"批量建页"）；标题优先用它，回落 detail.title。 */
  label: string;
  /** null = 正在加载（只转圈，不关框）。 */
  detail: SkillDetail | null;
  t: (key: string, options?: Record<string, unknown>) => string;
  onClose: () => void;
}

export function BuiltinSkillViewModal({ label, detail, t, onClose }: BuiltinSkillViewModalProps) {
  const isMobile = useIsMobile();
  const title = detail && detail.title !== detail.name ? `${label}（${detail.title}）` : label;
  return createPortal(
    <>
      <div
        role="presentation"
        onClick={onClose}
        style={{ position: "fixed", inset: 0, backgroundColor: "rgba(0,0,0,0.3)", zIndex: 200 }}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="builtin-view-title"
        data-testid="builtin-view-dialog"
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
          <div id="builtin-view-title" style={{ flex: 1, fontSize: 14, fontWeight: 600, color: "#333" }}>
            {title}
          </div>
          <button
            type="button"
            aria-label={t("common.close")}
            data-testid="builtin-view-close"
            onClick={onClose}
            style={{ background: "none", border: "none", fontSize: 18, cursor: "pointer", color: "#666" }}
          >
            ×
          </button>
        </div>

        <div style={{ flex: 1, overflowY: "auto", padding: "16px 20px" }}>
          {detail === null ? (
            <div style={{ fontSize: 12, color: "#999" }}>{t("common.loading")}</div>
          ) : (
            <>
              <div style={{ fontSize: 12, color: "#999", marginBottom: 12 }}>
                {t("settings.skills.idLine", { id: detail.name })}
              </div>
              <div style={{ fontSize: 12, fontWeight: 600, color: "#333", marginBottom: 4 }}>
                {t("settings.skills.descLabel")}
              </div>
              <div
                data-testid="builtin-view-description"
                style={{ fontSize: 13, color: "#333", lineHeight: 1.6, marginBottom: 16, wordBreak: "break-word" }}
              >
                {detail.description}
              </div>
              <div style={{ fontSize: 12, fontWeight: 600, color: "#333", marginBottom: 4 }}>
                {t("settings.skills.instructionsLabel")}
              </div>
              <div
                data-testid="builtin-view-instructions"
                style={{
                  fontSize: 13, color: "#333", lineHeight: 1.6, whiteSpace: "pre-wrap",
                  wordBreak: "break-word", fontFamily: "ui-monospace, Menlo, Consolas, monospace",
                }}
              >
                {detail.instructions}
              </div>
            </>
          )}
        </div>

        <div
          style={{
            padding: "10px 16px", borderTop: "1px solid #e0e0e0", display: "flex",
            justifyContent: "flex-end", gap: 8,
          }}
        >
          <button
            type="button"
            onClick={onClose}
            style={{ background: "#f0f0f0", border: "none", borderRadius: 4, padding: "4px 10px", fontSize: 13, cursor: "pointer" }}
          >
            {t("common.close")}
          </button>
        </div>
      </div>
    </>,
    document.body,
  );
}
