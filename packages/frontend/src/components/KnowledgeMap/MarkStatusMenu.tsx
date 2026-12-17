/**
 * MarkStatusMenu — 知识地图右键菜单中的「标记状态」二级子菜单。
 *
 * 结构：一级入口「标记状态」→ 二级三项（已掌握 / 需复习 / 未访问），顺序固定。
 *   - 桌面端：悬停或点击一级项，在其右侧展开二级浮层；
 *   - 移动端 bottom sheet：点击一级项就地展开二级列表（无 hover）。
 *
 * 当前状态项带 ✓ 勾选态，点它不发请求、只关菜单（避免无意义写入）。
 * 二级项复用 `getStatusLabel()`，与地图图例/粘贴提示保持同一套文案。
 */
import { useState } from "react";
import type { CSSProperties, KeyboardEvent, MouseEvent } from "react";
import type { TFunction } from "i18next";
import { getStatusLabel } from "./tree-utils.js";

/** 二级菜单固定顺序：已掌握 → 需复习 → 未访问（未访问兼作"撤销标记"出口）。 */
export const NODE_STATUS_ACTIONS = ["mastered", "need_review", "unvisited"] as const;

export type NodeStatusAction = (typeof NODE_STATUS_ACTIONS)[number];

interface MarkStatusMenuProps {
  t: TFunction;
  /** 节点当前 status，用于勾选态。 */
  currentStatus: string;
  isMobile: boolean;
  /** 选中一个与当前不同的状态。父组件负责持久化、刷新地图并关闭菜单。 */
  onSelect: (status: NodeStatusAction) => void;
  /** 点中了当前状态：无需请求，只关菜单。 */
  onDismiss: () => void;
}

const DESKTOP_ITEM_STYLE: CSSProperties = {
  padding: "6px 16px",
  cursor: "pointer",
  fontSize: 13,
  whiteSpace: "nowrap",
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 12,
  minWidth: 96,
};

const MOBILE_ITEM_STYLE: CSSProperties = {
  padding: "14px 20px",
  cursor: "pointer",
  fontSize: 15,
  fontFamily: "system-ui, -apple-system, sans-serif",
  color: "#333",
  textAlign: "left",
  WebkitTapHighlightColor: "transparent",
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 12,
};

const SUBMENU_STYLE: CSSProperties = {
  position: "absolute",
  left: "100%",
  top: -4,
  marginLeft: 2,
  background: "#fff",
  border: "1px solid #ddd",
  borderRadius: 6,
  padding: "4px 0",
  boxShadow: "0 2px 8px rgba(0,0,0,0.15)",
  zIndex: 30,
  minWidth: 110,
};

export function MarkStatusMenu({ t, currentStatus, isMobile, onSelect, onDismiss }: MarkStatusMenuProps) {
  const [open, setOpen] = useState(false);

  const itemStyle = isMobile ? MOBILE_ITEM_STYLE : DESKTOP_ITEM_STYLE;

  /** 一级项：鼠标点击 / 键盘 Enter、Space 切换展开（桌面端悬停也会展开）。 */
  const toggleOpen = (e: MouseEvent | KeyboardEvent): void => {
    e.stopPropagation();
    setOpen((v) => !v);
  };

  const handleTriggerKeyDown = (e: KeyboardEvent): void => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      toggleOpen(e);
    }
  };

  const handleActionClick = (status: NodeStatusAction): void => {
    // 当前状态：不发请求（状态没变），只收起菜单。
    if (status === currentStatus) {
      onDismiss();
      return;
    }
    onSelect(status);
  };

  const rows = NODE_STATUS_ACTIONS.map((status) => {
    const isCurrent = status === currentStatus;
    return (
      <div
        key={status}
        data-status={status}
        role="menuitem"
        aria-current={isCurrent ? "true" : undefined}
        aria-disabled={isCurrent ? "true" : undefined}
        onClick={(e) => {
          e.stopPropagation();
          handleActionClick(status);
        }}
        onMouseEnter={(e) => {
          if (!isCurrent) e.currentTarget.style.background = "#f0f0f0";
        }}
        onMouseLeave={(e) => (e.currentTarget.style.background = "")}
        style={{
          ...itemStyle,
          paddingLeft: isMobile ? 32 : itemStyle.paddingLeft,
          color: isCurrent ? "#999" : itemStyle.color,
          cursor: isCurrent ? "default" : "pointer",
        }}
      >
        <span>{getStatusLabel(t, status)}</span>
        {isCurrent && <span aria-hidden="true">✓</span>}
      </div>
    );
  });

  if (isMobile) {
    // 移动端：bottom sheet 内就地展开/收起。
    return (
      <div>
        <div
          onClick={toggleOpen}
          onKeyDown={handleTriggerKeyDown}
          role="button"
          tabIndex={0}
          aria-haspopup="menu"
          aria-expanded={open}
          style={itemStyle}
        >
          <span>{t("map.markStatus")}</span>
          <span aria-hidden="true" style={{ color: "#999" }}>
            {open ? "▾" : "▸"}
          </span>
        </div>
        {open && (
          <div data-testid="mark-status-submenu" role="menu" aria-label={t("map.markStatus")}>
            {rows}
          </div>
        )}
      </div>
    );
  }

  // 桌面端：悬停/点击展开右侧浮层。子菜单是 wrapper 的后代，移入不会触发 mouseleave。
  return (
    <div
      style={{ position: "relative" }}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <div
        onClick={toggleOpen}
        onKeyDown={handleTriggerKeyDown}
        onMouseEnter={(e) => (e.currentTarget.style.background = "#f0f0f0")}
        onMouseLeave={(e) => (e.currentTarget.style.background = "")}
        role="button"
        tabIndex={0}
        aria-haspopup="menu"
        aria-expanded={open}
        style={DESKTOP_ITEM_STYLE}
      >
        <span>{t("map.markStatus")}</span>
        <span aria-hidden="true" style={{ color: "#999" }}>
          ▸
        </span>
      </div>
      {open && (
        <div data-testid="mark-status-submenu" role="menu" aria-label={t("map.markStatus")} style={SUBMENU_STYLE}>
          {rows}
        </div>
      )}
    </div>
  );
}
