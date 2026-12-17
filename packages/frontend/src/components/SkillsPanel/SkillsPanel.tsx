/**
 * SkillsPanel.tsx — Skill 管理（左侧栏独立入口，与 我的画像 / 学习计划 / 历史管理 同族）。
 *
 * 变更（2026-09-18）：Skill 管理原先挂在设置面板底部（`SettingsPanel` 内的 `SkillsSection`），
 * 现独立成一个左侧栏面板 —— 设置页只留配置类内容，Skill 有自己的页面与入口。
 *
 * 壳层照 `ProfilePanel`：桌面 380px 左侧抽屉（`pinned` 时进入 flex 流推挤中间区），
 * 移动端全屏；列表与编辑器逻辑全在 `SkillsSection`（本文件只负责壳）。
 *
 * 注意（定位红线）：本面板根节点带 `transform`（滑入动画），因此后代任何 `position: fixed`
 * 都会被它当包含块 —— 编辑器弹框必须 portal 到 body，见 `SkillEditorModal.tsx`。
 */
import { useTranslation } from "react-i18next";
import { useIsMobile } from "../../contexts/DeviceContext.js";
import { PinButton } from "../Layout/PinButton.js";
import { SkillsSection } from "./SkillsSection.js";

interface SkillsPanelProps {
  open: boolean;
  onClose: () => void;
  pinned?: boolean;
  onPinnedChange?: (v: boolean) => void;
  /** 「用对话创建」：由 Layout 提供（关面板 + 预填聊天输入框）。缺席即不显示该入口。 */
  onCreateByChat?: () => void;
}

export function SkillsPanel({ open, onClose, pinned, onPinnedChange, onCreateByChat }: SkillsPanelProps) {
  const { t } = useTranslation();
  const isMobile = useIsMobile();

  return (
    <>
      {open && !(pinned && !isMobile) && (
        <div
          onClick={onClose}
          style={
            isMobile
              ? { position: "fixed", inset: 0, backgroundColor: "rgba(0,0,0,0.3)", zIndex: 100 }
              : { position: "fixed", top: 32, left: 48, right: 0, bottom: 0, backgroundColor: "rgba(0,0,0,0.15)", zIndex: 100 }
          }
        />
      )}

      <div
        data-testid="skills-panel"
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
          <span style={{ fontSize: 16, fontWeight: 600 }}>{t("sidebar.skills")}</span>
          <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
            {!isMobile && onPinnedChange && (
              <PinButton pinned={!!pinned} onToggle={() => onPinnedChange(!pinned)} />
            )}
            <button
              onClick={onClose}
              aria-label={t("common.close")}
              style={{ border: "none", background: "transparent", cursor: "pointer", fontSize: 20, color: "#999", lineHeight: 1, minHeight: 44, minWidth: 44 }}
            >
              ×
            </button>
          </div>
        </div>

        <div style={{ flex: 1, overflowY: "auto", padding: 16 }}>
          {/* 只在打开时挂载：① 不在启动时白拉一次 /api/skills；
              ② 切到别的左栏面板时，编辑器 Modal（portal 到 body）不会变成孤儿浮层。 */}
          {open && <SkillsSection {...(onCreateByChat ? { onCreateByChat } : {})} />}
        </div>
      </div>
    </>
  );
}
