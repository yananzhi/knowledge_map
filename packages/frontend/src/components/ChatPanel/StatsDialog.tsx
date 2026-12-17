import React, { useEffect } from "react";
import { useIsMobile } from "../../contexts/DeviceContext.js";

// ---------------------------------------------------------------------------
// StatsDialog.tsx — M12：受控的 fixed 弹层壳（定位 / Esc / 外部点击 / a11y）。
//
// 只管壳（定位、开关、关闭手势），不含业务行，内容由调用方 children 传入。
// 定位与关闭手法照抄 GuidancePopover：收 anchorRect + position: fixed +
// 外部 mousedown/touchstart 关闭；移动端为底部 sheet + 半透明 backdrop。
// ---------------------------------------------------------------------------

export interface StatsDialogProps {
  open: boolean;
  title: string;
  icon: React.ReactNode;
  /** 触发 pill 的 rect（点击瞬间捕获）；null 时用兜底位置。 */
  anchorRect: DOMRect | null;
  onClose: () => void;
  children: React.ReactNode;
}

export function StatsDialog(props: StatsDialogProps): React.ReactElement | null {
  const { open, title, icon, anchorRect, onClose, children } = props;
  const isMobile = useIsMobile();

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === "Escape") onClose();
    };
    const onOutside = (e: MouseEvent | TouchEvent): void => {
      if (!(e.target as HTMLElement).closest(".stats-dialog")) onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("mousedown", onOutside);
    document.addEventListener("touchstart", onOutside);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("mousedown", onOutside);
      document.removeEventListener("touchstart", onOutside);
    };
  }, [open, onClose]);

  if (!open) return null;

  // --- Mobile: bottom sheet ---
  if (isMobile) {
    return (
      <div
        className="stats-dialog"
        role="dialog"
        aria-label={title}
        data-testid="stats-dialog"
        style={{
          position: "fixed",
          left: 0,
          right: 0,
          bottom: 0,
          maxHeight: "60vh",
          overflowY: "auto",
          background: "#fff",
          borderTopLeftRadius: 16,
          borderTopRightRadius: 16,
          padding: "8px 16px 24px",
          boxShadow: "0 -2px 12px rgba(0,0,0,0.12)",
          zIndex: 300,
        }}
      >
        {/* Drag handle indicator */}
        <div
          data-testid="stats-dialog-handle"
          aria-hidden="true"
          style={{
            width: 36,
            height: 4,
            borderRadius: 2,
            background: "#ddd",
            margin: "0 auto 12px",
          }}
        />
        <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, color: "#333", marginBottom: 8 }}>
          {icon}
          <span>{title}</span>
        </div>
        <div aria-hidden="true" style={{ borderTop: "1px solid #eee", marginBottom: 8 }} />
        {children}
        {/* Backdrop for mobile — tap to close */}
        <div
          onClick={onClose}
          style={{
            position: "fixed",
            inset: 0,
            zIndex: -1,
            background: "rgba(0,0,0,0.2)",
          }}
        />
      </div>
    );
  }

  // --- Desktop: 320px popover anchored above the trigger pill ---
  // 水平以 pill 中心为准（视口内夹取防溢出），垂直贴 pill 上方 +8。
  // 注意：不得用视口居中（left:50%）——聊天栏在右侧时弹窗会偏到地图区（2026-09-20 真机反馈）。
  const DIALOG_WIDTH = 320;
  const anchorCenterX = anchorRect ? anchorRect.left + anchorRect.width / 2 : window.innerWidth / 2;
  const left = Math.min(
    Math.max(anchorCenterX, DIALOG_WIDTH / 2 + 8),
    window.innerWidth - DIALOG_WIDTH / 2 - 8,
  );
  const bottom = anchorRect ? Math.max(8, window.innerHeight - anchorRect.top + 8) : 64;
  return (
    <div
      className="stats-dialog"
      role="dialog"
      aria-label={title}
      data-testid="stats-dialog"
      style={{
        position: "fixed",
        left,
        transform: "translateX(-50%)",
        bottom,
        width: 320,
        background: "#fff",
        borderRadius: 12,
        padding: "12px 16px",
        boxShadow: "0 2px 12px rgba(0,0,0,0.12)",
        zIndex: 300,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, color: "#333", marginBottom: 8 }}>
        {icon}
        <span>{title}</span>
      </div>
      <div aria-hidden="true" style={{ borderTop: "1px solid #eee", marginBottom: 8 }} />
      {children}
    </div>
  );
}
