/**
 * Chrome 同款页面缩放档位（25% ~ 500%）与步进函数。
 *
 * 使用方有两处——分属两个运行时、无法共享模块，只能各保一份，
 * 改档位表时必须两处同步（各自单测锁定同一张表）：
 * - 主进程视图菜单的鼠标点击缩放（本文件，经 esbuild 打进 main.cjs）
 * - preload 的 Ctrl+滚轮/键盘缩放（packages/electron/src/preload.js 内联同款逻辑）
 */

/** Chrome 同款缩放档位（%）：25% ~ 500% */
export const ZOOM_LEVELS: readonly number[] = [
  25, 33, 50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300, 400, 500,
];

/**
 * 从当前缩放比向指定方向步进一档（起点在档位外时先就近归位）。
 * @param currentFactor 当前缩放比（1 = 100%）
 * @param direction +1 放大 / -1 缩小
 */
export function stepZoomFactor(currentFactor: number, direction: 1 | -1): number {
  const pct = currentFactor * 100;
  if (direction > 0) {
    const next = ZOOM_LEVELS.find((lv) => lv > pct + 0.5);
    return (next ?? ZOOM_LEVELS[ZOOM_LEVELS.length - 1]) / 100;
  }
  const prev = [...ZOOM_LEVELS].reverse().find((lv) => lv < pct - 0.5);
  return (prev ?? ZOOM_LEVELS[0]) / 100;
}
