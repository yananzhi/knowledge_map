/**
 * frames.ts — 静止态多帧采集（S1.5）。
 *
 * 一张静态截图审不了动画。本模块对**自动播放**的动画采多帧。
 *
 * 三类动画各走各的确定性采集法（主设计 §7.1，均已实跑验证）：
 *  · WAAPI / CSS `@keyframes` → `anim.pause()` + `anim.currentTime = t`
 *  · **SVG SMIL** `<animate>`  → `svg.pauseAnimations()` + `svg.setCurrentTime(秒)`
 *  · canvas / rAF / setInterval → 本模块**不处理**（`getAnimations()` 看不见，
 *    也不属于"自动播放的声明式动画"），交由 S1.6 的交互采集或调用方兜底
 *
 * ⚠️ 两个实测踩过的坑（写在这里避免重犯）：
 *  1. **`getAnimations()` 看不见 SMIL**（实测返回 0）。只按 CSS 判断会漏采整类动画。
 *  2. **`activeDuration` 对 `infinite` 动画是 `Infinity`**，直接赋给 `currentTime`
 *     会抛 `TypeError: ... non-finite`。必须用**单次迭代时长**自行收敛。
 */

import type { Page } from "playwright";

/**
 * 提取动画时间信息的页内脚本**函数体**。只用 `getTiming()`（单次迭代），不用 `activeDuration`。
 *
 * ⚠️ 必须以**自调用表达式**的形式交给 `page.evaluate`（见 `timingProbeExpr`）：
 * 传一个裸的函数表达式字符串时，Playwright 把它当表达式求值 → 得到函数对象 →
 * 无法序列化 → 返回 `undefined`（实测踩过）。
 */
const timingProbeBody = (pause: boolean): string => `(sel) => {
  const el = document.querySelector(sel);
  if (!el) return null;
  const waapi = [];
  for (const a of el.getAnimations({ subtree: true })) {
    ${pause ? "a.pause();" : "// 不暂停：读时间信息不应有副作用（暂停会把画面冻在半途）"}
    const t = a.effect && a.effect.getTiming ? a.effect.getTiming() : null;
    if (!t) continue;
    const dur = typeof t.duration === "number" ? t.duration : Number(t.duration);
    if (!Number.isFinite(dur) || dur <= 0) continue;
    waapi.push({
      iterationDurationMs: dur,
      iterations: t.iterations === Infinity ? "infinite" : Number(t.iterations || 1),
      delayMs: Number(t.delay || 0),
    });
  }
  const smil = [];
  for (const node of el.querySelectorAll("animate, animateTransform, animateMotion, set")) {
    const durAttr = node.getAttribute("dur") || "";
    const m = /^([0-9.]+)\\s*(ms|s)?$/.exec(durAttr.trim());
    if (!m) continue;
    const value = Number(m[1]);
    if (!Number.isFinite(value) || value <= 0) continue;
    smil.push(m[2] === "ms" ? value : value * 1000);
  }
  return { waapi, smil };
}`;

/** 把函数体与选择器拼成**自调用表达式**字符串（照 `MATH_STATE_PROBE` 的写法）。 */
export function timingProbeExpr(selector: string, pause = false): string {
  return `(${timingProbeBody(pause)})(${JSON.stringify(selector)})`;
}

/** 一次 `getTiming()` 的原始时间信息（纯函数输入，便于单测）。 */
export interface RawAnimationTiming {
  readonly iterationDurationMs: number;
  readonly iterations: number | "infinite";
  readonly delayMs: number;
}

export interface RawTimingProbe {
  readonly waapi: readonly RawAnimationTiming[];
  readonly smil: readonly number[];
}

export const DEFAULT_FRAME_COUNT = 4;
export const DEFAULT_MAX_WINDOW_MS = 3_000;
/** 没有任何可识别动画时的默认窗口（仅用于"有动画但时长算不出"的兜底）。 */
export const DEFAULT_WINDOW_MS = 1_200;
/** 每次 seek 后等合成器落帧的时间。 */
export const DEFAULT_FRAME_SETTLE_MS = 60;

export interface CapturedFrame {
  readonly index: number;
  /** 该帧对应的时间点（毫秒）。拼图标注要用它，critic 靠它判断时序。 */
  readonly atMs: number;
  readonly png: Buffer;
}

export interface CaptureFramesOptions {
  readonly frameCount?: number;
  readonly maxWindowMs?: number;
  readonly settleMs?: number;
  readonly signal?: AbortSignal;
}

/**
 * 纯函数：由原始时间信息算出**采集时间窗**。
 *
 * 规则（每条都对应一个实测坑）：
 *  · `iterations: "infinite"` 按 **1 次** 计 —— 否则窗口会算成 `Infinity`
 *  · 窗口 = 所有动画中「单次时长 × 次数 + 延迟」的最大值
 *  · **SMIL 时长同样参与**（`smilDurationsMs`）—— 曾漏传导致 SMIL-only 容器
 *    窗口恒为兜底值 1200ms：6s 的动画只采到前 20%，200ms 的反而被拉长到 1200ms
 *  · 收敛到 `[1, maxWindowMs]`
 *  · 一条有效时长都没有 → 返回 `fallbackMs`（有动画但算不出时长时的兜底）
 */
export function computeWindowMs(
  timings: readonly RawAnimationTiming[],
  maxWindowMs: number,
  fallbackMs: number = DEFAULT_WINDOW_MS,
  smilDurationsMs: readonly number[] = [],
): number {
  let windowMs = 0;
  for (const t of timings) {
    if (!Number.isFinite(t.iterationDurationMs) || t.iterationDurationMs <= 0) continue;
    const iters = t.iterations === "infinite" ? 1 : Math.max(1, t.iterations);
    const total = t.iterationDurationMs * iters + Math.max(0, t.delayMs);
    if (Number.isFinite(total)) windowMs = Math.max(windowMs, total);
  }
  for (const d of smilDurationsMs) {
    if (!Number.isFinite(d) || d <= 0) continue;
    // SMIL 的 repeatCount 未解析（多为 indefinite），按 1 个周期计——与 infinite 同策略
    windowMs = Math.max(windowMs, d);
  }
  if (windowMs <= 0) return Math.max(1, Math.min(fallbackMs, maxWindowMs));
  return Math.max(1, Math.min(windowMs, maxWindowMs));
}

/**
 * 纯函数：在时间窗上取 n 个帧时间点。
 *
 * ⚠️ **刻意不取右端点**（用 `i/n` 而不是 `i/(n-1)`）。原因：周期动画在
 * `t = window` 与 `t = 0` 是**同一相位**，等距含端点采样会让首末帧像素完全相同。
 * 实测证据：`animation: slide 2s linear infinite` 采 4 帧只得到 **3** 种；
 * `animation: slide 1s linear 3`（窗口 3000ms）采 4 帧得到 **1** 种
 * ——因为 0/1000/2000/3000 全落在迭代边界上。
 *
 * 取 `i/n` 让 n 帧落在 n 个不同相位上，从根本上避免这种**采样混叠**
 * （主设计 §7.3 已预警，此处落地）。
 *
 * 代价：看不到动画的精确终态。对"审核动画对不对"而言，**看到 n 个不同相位**
 * 比看到终态更有价值。
 */
export function frameTimes(windowMs: number, frameCount: number): number[] {
  const n = Math.max(1, Math.floor(frameCount));
  return Array.from({ length: n }, (_, i) => Math.round((windowMs * i) / n));
}

/**
 * 读一个容器的动画时间信息。容器不存在时返回 null。
 *
 * ⚠️ `pause` 默认 **false**：读时间信息**不应有副作用**。早先的实现无条件
 * `a.pause()`，导致"无声明式动画 ⇒ 单帧静态截图"这条路径拍到的是**被暂停在半途**
 * 的画面（画面被探针改过，与真实静止态不符）。只有真正要 seek 的调用方
 * （`captureAnimationFrames`）才传 `pause: true`。
 */
export async function readTimings(
  page: Page,
  targetId: string,
  opts: { readonly pause?: boolean } = {},
): Promise<RawTimingProbe | null> {
  const raw = (await page.evaluate(
    timingProbeExpr(`#${targetId}`, opts.pause === true),
  )) as RawTimingProbe | null;
  return raw ?? null;
}

/** 是否有可采的声明式动画（WAAPI 或 SMIL）。 */
export function hasDeclarativeAnimation(probe: RawTimingProbe): boolean {
  return probe.waapi.length > 0 || probe.smil.length > 0;
}

/** 把 WAAPI 动画 seek 到 `tMs`。 */
async function seekWaapi(page: Page, targetId: string, tMs: number): Promise<void> {
  await page.evaluate(
    ({ sel, t }) => {
      const el = document.querySelector(sel);
      if (!el) return;
      for (const a of el.getAnimations({ subtree: true })) {
        a.pause();
        a.currentTime = t;
      }
    },
    { sel: `#${targetId}`, t: tMs },
  );
}

/** 把容器内所有 SVG 的 SMIL 时间轴 seek 到 `tMs`。 */
async function seekSmil(page: Page, targetId: string, tMs: number): Promise<void> {
  await page.evaluate(
    ({ sel, t }) => {
      const el = document.querySelector(sel);
      if (!el) return;
      for (const svg of el.querySelectorAll("svg")) {
        const s = svg;
        if (typeof s.pauseAnimations === "function") {
          s.pauseAnimations();
          s.setCurrentTime(t / 1000);
        }
      }
    },
    { sel: `#${targetId}`, t: tMs },
  );
}

/**
 * 采集一个容器的静止态多帧。
 *
 * 行为：
 *  · 容器不存在 → 返回空数组
 *  · 有关键帧动画（WAAPI/SMIL）→ 按算出的时间窗采 `frameCount` 帧
 *  · **无声明式动画** → 返回**单帧**（静态截图），不硬凑多帧
 *
 * @throws 若 signal 已 aborted
 */
export async function captureAnimationFrames(
  page: Page,
  targetId: string,
  opts: CaptureFramesOptions = {},
): Promise<CapturedFrame[]> {
  const { signal } = opts;
  signal?.throwIfAborted();

  const frameCount = opts.frameCount ?? DEFAULT_FRAME_COUNT;
  const maxWindowMs = opts.maxWindowMs ?? DEFAULT_MAX_WINDOW_MS;
  const settleMs = opts.settleMs ?? DEFAULT_FRAME_SETTLE_MS;

  const probe = await readTimings(page, targetId, { pause: true });
  if (probe === null) return [];

  const selector = `#${CSS_ESCAPE_FALLBACK(targetId)}`;

  // 无声明式动画 ⇒ 单帧静态截图（不硬凑多帧）
  if (!hasDeclarativeAnimation(probe)) {
    const png = await page.locator(selector).screenshot();
    return [{ index: 0, atMs: 0, png }];
  }

  // ⚠️ SMIL 时长必须一起参与窗口计算。曾漏传 ⇒ SMIL-only 容器窗口恒为兜底 1200ms
  // （6s 动画只采前 20%；200ms 动画被拉长到 1200ms，4 帧里 3 帧同画面）。
  const windowMs = computeWindowMs(probe.waapi, maxWindowMs, DEFAULT_WINDOW_MS, probe.smil);
  const times = frameTimes(windowMs, frameCount);
  const frames: CapturedFrame[] = [];

  for (let i = 0; i < times.length; i++) {
    signal?.throwIfAborted();
    const t = times[i];
    await seekWaapi(page, targetId, t);
    await seekSmil(page, targetId, t);
    if (settleMs > 0) await page.waitForTimeout(settleMs);
    frames.push({ index: i, atMs: t, png: await page.locator(selector).screenshot() });
  }

  return frames;
}

/**
 * 容器 id 的 CSS 转义兜底。
 *
 * 生成侧的约定是 `anim-{keyword}`（kebab，安全），绝大多数情况原样可用；
 * 这里只兜住极端 id（含空格/特殊字符），避免选择器失效导致静默截不到。
 */
function CSS_ESCAPE_FALLBACK(id: string): string {
  return /^[A-Za-z_][\w-]*$/.test(id) ? id : id.replace(/([^\w-])/g, "\\$1");
}
