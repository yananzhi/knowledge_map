/**
 * targets.ts — 发现页面上要审核的可视化容器（S1.4）。
 *
 * 三件事：
 *  1. 找 `.animation-container[id]`，并抽出 `data-viz-intent` / `data-viz-kind`
 *  2. **三类动画独立探测**（WAAPI/CSS、SVG SMIL、canvas）
 *  3. 找容器内的可交互元素（按钮等）
 *
 * ⚠️ 为什么三类必须独立探测（实测结论，主设计 §7.5.2）：
 *  · `document.getAnimations()` **看不见 SVG SMIL**——实测返回 0，而它确实在动。
 *    只按 CSS 判断会把这类动图当静态图，直接漏采。
 *  · CSS `transition` **静止时不存在**（`CSSTransition` 只在过渡进行中）。
 *    实测真实 seed 页 4 个容器里 **3 个**属于"静止探测无动画、但有按钮"的交互驱动型。
 *    ⇒ **"有可交互元素"本身就是需要交互采集的强信号**，必须与三类动画并列作为分类依据。
 */

import type { Page } from "playwright";

/** 探测到的动画类型。 */
export type AnimationKind = "waapi" | "smil" | "canvas";

/**
 * 页面模板注入的工具栏容器类名（`html-templates.ts:623-626`）。
 *
 * 里面的 ↕/⛶ 按钮是**模板 chrome**，不是内容控件：点它们会触发
 * `requestFullscreen`，把 `.animation-container:fullscreen { width:100%;height:100% }`
 * 生效 → 后续 step 截图在全屏布局下拍，与静止帧不可比。
 * 因此**必须排除**，否则会产出「steps 非空、failures 为空、warnings 为空」的**假成功**。
 */
export const VIZ_TOOLBAR_CLASS = "viz-toolbar";

/** iframe 型可视化的选择器（`html-templates.ts:627`）。 */
export const VIZ_IFRAME_SELECTOR = "iframe.viz-iframe";

/** 容器内的可交互元素。 */
export interface TargetButton {
  /** 优先 `#id`；无 id 时退化为容器内第 n 个可交互元素的复合选择器。 */
  readonly selector: string;
  /** 位置索引（0-based，按容器内文档序）。作为 selector 失效时的兜底。 */
  readonly index: number;
  /** 可见文本（截断，供 findings 里指代"哪个按钮"）。 */
  readonly label: string;
}

/** 页面上一次探测到的原始数据（未分类）。 */
export interface RawTargetProbe {
  readonly id: string;
  readonly intent: string | null;
  readonly kind: string | null;
  readonly width: number;
  readonly height: number;
  readonly waapiCount: number;
  readonly smilCount: number;
  readonly canvasCount: number;
  /** 容器内是否有 `iframe.viz-iframe`（多步/viz_refs 路径的 iframe 型可视化）。 */
  readonly hasVizIframe?: boolean;
  readonly buttons: readonly { readonly selector: string; readonly label: string }[];
}

/** 分类后的采集目标。 */
export interface VizTarget {
  readonly id: string;
  readonly intent: string | null;
  readonly kind: string | null;
  readonly width: number;
  readonly height: number;
  readonly animations: readonly AnimationKind[];
  readonly buttons: readonly TargetButton[];
  /**
   * true = 可视化在被 sandbox 的 iframe 里。
   *
   * ⚠️ 页内探测（`getAnimations` / `querySelectorAll`）**不跨 frame**，所以这类容器的
   * `animations` 必然为空、交互也驱动不到 iframe 内的动画。当前实现**只能生成
   * 容器级截图**（iframe 本身会渲染出来），**无法**采集 iframe 内的多帧/交互。
   * 调用方必须据此**显式上报"未做帧级审核"**，不能把它当成"静态图，没问题"。
   */
  readonly hasVizIframe: boolean;
  /** true = 本目标不采集（如 0 尺寸容器），原因见 `skipReason`。 */
  readonly skip: boolean;
  readonly skipReason: string | null;
}

/** 判定"这个容器需要交互采集"——有可交互元素即需要（哪怕静止时探测不到动画）。 */
export function needsInteraction(target: VizTarget): boolean {
  return target.buttons.length > 0;
}

/**
 * 纯函数：原始探测 → 分类结果。
 *
 * 分类规则：
 *  · 三类动画各自独立判定，**可同时命中**（一个容器可能既有 CSS 动画又有 SMIL）
 *  · **任一维为 0 即跳过**：0 宽或 0 高的元素截图会抛错（`&&` 判据会漏掉
 *    "宽 0 高 400" 这类，父级 `display:none`/`width:0` 时很常见）
 */
export function classifyTarget(raw: RawTargetProbe): VizTarget {
  const animations: AnimationKind[] = [];
  if (raw.waapiCount > 0) animations.push("waapi");
  if (raw.smilCount > 0) animations.push("smil");
  if (raw.canvasCount > 0) animations.push("canvas");

  const degenerate = raw.width <= 0 || raw.height <= 0;
  const hasVizIframe = raw.hasVizIframe === true;
  return {
    id: raw.id,
    intent: raw.intent,
    kind: raw.kind,
    width: raw.width,
    height: raw.height,
    animations,
    buttons: raw.buttons.map((b, index) => ({ selector: b.selector, index, label: b.label })),
    hasVizIframe,
    skip: degenerate,
    skipReason: degenerate
      ? `容器尺寸退化（${raw.width}×${raw.height}）：无法截图，可能被父级隐藏或宽度为 0`
      : null,
  };
}

/** 页内探测脚本：一次 evaluate 拿回全部容器的原始数据。
 *
 * 按钮 selector 一律**容器作用域**，便于定位：
 *  · 有 id ⇒ `#<containerId> #<btnId>`（唯一，可直接用）
 *  · 无 id ⇒ `#<containerId> :is(<INTERACTIVE_SEL>)`（匹配容器内多个，**必须**配合 `index` 用 `.nth(index)`）
 *
 * ⚠️ 无 id 时必须用 `:is()` 包住逗号选择器。写成 `"#c " + "button, .interactive"`
 * 会展开为 `#c button, .interactive` —— **逗号后的备选项不受作用域约束**，
 * 会匹配到容器外的元素（实测踩过）。
 *
 * ⚠️ 必须排除 `.viz-toolbar` 里的按钮（↕/⛶）：它们是模板 chrome，点它会触发全屏、
 * 破坏"视口钉死"，产出假成功。
 */
export const TARGETS_PROBE = `(() => {
  const CONTAINER_SEL = ".animation-container[id]";
  const INTERACTIVE_LIST = "button, .interactive, [class*=btn], [id^=btn-]";
  const INTERACTIVE_SEL = ":is(" + INTERACTIVE_LIST + ")";
  const TOOLBAR_CLASS = ${JSON.stringify(VIZ_TOOLBAR_CLASS)};
  const IFRAME_SEL = ${JSON.stringify(VIZ_IFRAME_SELECTOR)};
  const out = [];
  for (const el of document.querySelectorAll(CONTAINER_SEL)) {
    const rect = el.getBoundingClientRect();
    const scope = "#" + el.id + " ";
    const buttons = [];
    for (const b of el.querySelectorAll(INTERACTIVE_LIST)) {
      // 模板工具栏按钮：不是内容控件，点了会全屏（破坏视口钉死）
      if (b.closest("." + TOOLBAR_CLASS)) continue;
      const id = b.getAttribute("id");
      const label = (b.textContent || "").trim().slice(0, 40);
      buttons.push({ selector: id ? scope + "#" + id : scope + INTERACTIVE_SEL, label });
    }
    out.push({
      id: el.id,
      intent: el.getAttribute("data-viz-intent"),
      kind: el.getAttribute("data-viz-kind"),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      waapiCount: el.getAnimations({ subtree: true }).length,
      smilCount: el.querySelectorAll("animate, animateTransform, animateMotion, set").length,
      canvasCount: el.querySelectorAll("canvas").length,
      hasVizIframe: el.querySelector(IFRAME_SEL) !== null,
      buttons,
    });
  }
  return out;
})()`;

/**
 * 发现页面上全部可视化容器。
 *
 * 返回**全部**容器（含 `skip: true` 的）——调用方能看到"发现了什么但没采"，
 * 便于在 findings 里解释"为什么这个可视化没被审"。0 容器是**合法态**（纯文字页）。
 */
export async function discoverTargets(page: Page): Promise<VizTarget[]> {
  const raw = (await page.evaluate(TARGETS_PROBE)) as RawTargetProbe[];
  return raw.map(classifyTarget);
}
