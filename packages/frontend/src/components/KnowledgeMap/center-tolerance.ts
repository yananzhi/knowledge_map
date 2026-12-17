/**
 * 视口居中判定的纯函数（无 React / 无 d3 依赖，便于单测）。
 *
 * 用途：刷新恢复后判断“恢复的选中节点是否已经在屏幕正中间”，只有不在中心时才执行
 * 居中操作（用户决策 2026-09-23：仅刷新时居中、且仅当不在中心时居中）。
 */

/** d3-zoom 的 transform：屏幕坐标 = (x + k * 布局坐标)。 */
export interface ZoomLike {
  x: number;
  y: number;
  k: number;
}

export interface PointLike {
  x: number;
  y: number;
}

export interface ViewportLike {
  width: number;
  height: number;
}

/** 把节点的布局坐标投影到屏幕坐标（与 d3.zoomTransform.apply 语义一致）。 */
export function projectToScreen(nodePos: PointLike, zoom: ZoomLike): PointLike {
  return { x: zoom.x + nodePos.x * zoom.k, y: zoom.y + nodePos.y * zoom.k };
}

/**
 * 节点投影后是否落在视口中心的容差范围内。
 * toleranceRatio 是相对视口尺寸的比例（如 0.15 = 允许偏离中心 15% 宽/高）。
 * 视口尺寸无效（<= 0，如未布局或 jsdom 默认）时返回 false —— 视为“不居中”，交由调用方处理。
 */
export function isWithinCenterTolerance(
  nodePos: PointLike,
  zoom: ZoomLike,
  viewport: ViewportLike,
  toleranceRatio: number,
): boolean {
  if (!(viewport.width > 0 && viewport.height > 0)) return false;
  const projected = projectToScreen(nodePos, zoom);
  const toleranceX = viewport.width * toleranceRatio;
  const toleranceY = viewport.height * toleranceRatio;
  return (
    Math.abs(projected.x - viewport.width / 2) <= toleranceX &&
    Math.abs(projected.y - viewport.height / 2) <= toleranceY
  );
}
