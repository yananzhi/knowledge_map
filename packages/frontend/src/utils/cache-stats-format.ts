/**
 * cache-stats-format.ts — M7 展示层数字格式化（T15/T9 共用，TC-M7-9 锁定）。
 *
 * 纪律（M7 §2.4）：
 * - hitRate null → "—"（n/a），永不输出 0 冒充；
 * - 百分比截断（floor）非四舍五入：999/1000 → "99.9%"，永不凑整出 "100%"（唯 r===1 显示 100%）；
 * - 紧凑 K/M 仅展示层换算，不碰任何口径。
 */

/** 紧凑计数：<1000 原样；≥1000 → x.xK；≥1M → x.xM。 */
export function formatCompact(n: number): string {
  if (!Number.isFinite(n)) return "—";
  if (n < 0) return "—";
  if (n < 1000) return String(Math.floor(n));
  if (n < 1_000_000) return `${(Math.floor(n / 100) / 10).toFixed(1)}K`;
  return `${(Math.floor(n / 100_000) / 10).toFixed(1)}M`;
}

/** 命中率：null → "—"；1 → "100%"；其余截断到 0.1%（floor，不凑整）。 */
export function formatHitRate(r: number | null): string {
  if (r === null || !Number.isFinite(r) || r < 0) return "—";
  if (r >= 1) return "100%";
  const tenth = Math.floor(r * 1000) / 10;
  return `${Number.isInteger(tenth) ? String(tenth) : tenth.toFixed(1)}%`;
}

/** M12 精确整数（千分位逗号）：1,234,567；非法/负数 → "—"。 */
export function formatExactTokens(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "—";
  return String(Math.floor(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** M12 速度：<10 保留一位小数，≥10 取整（照抄 DSH message-chrome.ts:74-77）。 */
export function formatTokensPerSecond(tps: number): string {
  if (!Number.isFinite(tps) || tps < 0) return "—";
  return tps >= 10 ? String(Math.round(tps)) : String(Math.round(tps * 10) / 10);
}

/** M12 时长：<60s → "45.2s"；≥60s → "2m42s"。非法/负 → "—"。 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  const s = ms / 1000;
  if (s < 60) return `${Math.round(s * 10) / 10}s`;
  const whole = Math.round(s);
  return `${Math.floor(whole / 60)}m${whole % 60}s`;
}
