export interface MenuAnchorRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface MenuAnchor {
  x: number;
  y: number;
  rect?: MenuAnchorRect;
}

export interface MenuPanelSize {
  width: number;
  height: number;
}

export interface MenuViewport {
  width: number;
  height: number;
}

export interface MenuPlacement {
  left: number;
  top: number;
  placedAbove: boolean;
}

const VIEWPORT_MARGIN = 12;
const ANCHOR_GAP = 10;

/**
 * 安全读取 DOM Range 的视口包围盒。
 * jsdom 的 Range 没有 getBoundingClientRect（部分测试环境），空选区宽高也可能为 0；
 * 这种情况返回 undefined，让菜单回退到右键点击坐标定位。
 */
export function getRangeAnchorRect(range: Range | null | undefined): MenuAnchorRect | undefined {
  if (!range || typeof range.getBoundingClientRect !== "function") return undefined;
  const rect = range.getBoundingClientRect();
  const values = [rect.left, rect.top, rect.right, rect.bottom, rect.width, rect.height];
  if (!values.every((value) => Number.isFinite(value))) return undefined;
  if (rect.width <= 0 || rect.height <= 0) return undefined;
  return {
    left: rect.left,
    top: rect.top,
    right: rect.right,
    bottom: rect.bottom,
    width: rect.width,
    height: rect.height,
  };
}

/**
 * 计算划选菜单的视口坐标：优先贴在选区（或点击点）下方，
 * 下方放不下就翻到上方，最后夹在视口安全边距内。
 */
export function computeMenuPlacement(
  anchor: MenuAnchor,
  panel: MenuPanelSize,
  viewport: MenuViewport,
  margin: number = VIEWPORT_MARGIN,
  gap: number = ANCHOR_GAP,
): MenuPlacement {
  const anchorLeft = anchor.rect ? anchor.rect.left : anchor.x;
  const anchorTop = anchor.rect ? anchor.rect.top : anchor.y;
  const anchorBottom = anchor.rect ? anchor.rect.bottom : anchor.y;

  const maxLeft = Math.max(margin, viewport.width - panel.width - margin);
  const maxTop = Math.max(margin, viewport.height - panel.height - margin);
  const below = anchorBottom + gap;
  const above = anchorTop - gap - panel.height;

  let top: number;
  let placedAbove = false;
  if (below <= maxTop) {
    top = Math.max(margin, below);
  } else if (above >= margin) {
    top = above;
    placedAbove = true;
  } else {
    top = Math.max(margin, Math.min(below, maxTop));
  }

  const left = Math.max(margin, Math.min(anchorLeft, maxLeft));
  return {
    left: Math.round(left),
    top: Math.round(top),
    placedAbove,
  };
}
