/**
 * interact.ts — 交互动画采集：点按钮 → 逐步多帧（S1.6）。
 *
 * 为什么必须有这一步（实测结论，主设计 §7.5.2）：
 * 真实 seed 页面 4 个容器里 **3 个** 属于"静止时探测不到任何动画、但有按钮"的
 * **交互驱动型**（CSS `transition` + JS 改 DOM/样式）。`CSSTransition` 只在过渡
 * 进行中存在，静止时 `getAnimations()` 返回 0 ⇒ **只做静止多帧会完全漏掉它们**。
 * 实测在真实页面点 3 次按钮得到 4 个互异帧，交互动画可逐步审核。
 *
 * 三条设计约束：
 *  1. **容错**：点击可能触发导航/弹窗/抛异常。单个坏按钮**不得**炸掉整轮采集，
 *     失败只记录在 `failures` 里。
 *  2. **状态可重置**：交互是有状态的（页面上常有"重置"按钮）。调用方传 `reset`
 *     回调，在每次点击前把页面恢复到干净状态，避免前一个按钮污染后一个。
 *  3. **点击后无变化是合法结果**（幂等按钮），不当错误。
 */

import type { Page } from "playwright";
import type { TargetButton } from "./targets.js";

export const DEFAULT_INTERACTION_SETTLE_MS = 300;
/** 单容器最多点几个按钮（防"按钮海"页面上采集失控）。 */
export const DEFAULT_MAX_BUTTONS = 5;
/** 单次点击的超时（按钮可能被遮挡/不可点，不能无限等）。 */
export const DEFAULT_CLICK_TIMEOUT_MS = 3_000;

export interface InteractionStep {
  readonly index: number;
  readonly selector: string;
  readonly label: string;
  readonly png: Buffer;
}

export interface InteractionFailure {
  readonly selector: string;
  readonly label: string;
  readonly error: string;
}

export interface InteractionCapture {
  /** 成功点到并截到图的步骤（按点击顺序）。 */
  readonly steps: readonly InteractionStep[];
  /** 点到但失败的按钮（导航走了 / 元素被移除 / 抛异常 / 超时）。 */
  readonly failures: readonly InteractionFailure[];
  /** 因为超过 `maxButtons` 而**未采集**的按钮数（不静默丢弃，交由调用方上报）。 */
  readonly skippedCount: number;
}

export interface InteractOptions {
  readonly settleMs?: number;
  readonly maxButtons?: number;
  readonly clickTimeoutMs?: number;
  /** 每次点击**前**调用，用于把页面恢复到干净状态（消除上一次点击的残留状态）。 */
  readonly reset?: () => Promise<void>;
  readonly signal?: AbortSignal;
}

/** 空结果（无按钮时用）。 */
export function emptyCapture(): InteractionCapture {
  return { steps: [], failures: [], skippedCount: 0 };
}

/**
 * 定位一个按钮。
 *
 * 有 id 的按钮选择器唯一（`#container #btn`）→ 取 first；
 * 无 id 的按钮共享容器作用域选择器 → **必须用 index 消歧**，否则永远只点到第一个。
 */
function locateButton(page: Page, button: TargetButton) {
  const selector = button.selector;
  const parts = selector.trim().split(/\s+/);
  const isPrecise = parts.length > 1 && parts[parts.length - 1].startsWith("#");
  return isPrecise ? page.locator(selector).first() : page.locator(selector).nth(button.index);
}

/**
 * 逐个点击容器内按钮并逐步截图。
 *
 * @returns `steps` + `failures` + `skippedCount`；**永不因单个按钮失败而抛出**（除取消外）
 * @throws 若 signal 已 aborted
 */
export async function captureInteractionSteps(
  page: Page,
  targetId: string,
  buttons: readonly TargetButton[],
  opts: InteractOptions = {},
): Promise<InteractionCapture> {
  const { signal, reset } = opts;
  signal?.throwIfAborted();

  const settleMs = opts.settleMs ?? DEFAULT_INTERACTION_SETTLE_MS;
  const maxButtons = opts.maxButtons ?? DEFAULT_MAX_BUTTONS;
  const clickTimeoutMs = opts.clickTimeoutMs ?? DEFAULT_CLICK_TIMEOUT_MS;

  // 无按钮 ⇒ 不做交互采集（**不是错误**：静态示意图本来就该没有按钮）
  if (buttons.length === 0) return emptyCapture();

  const steps: InteractionStep[] = [];
  const failures: InteractionFailure[] = [];
  const target = buttons.slice(0, Math.max(0, maxButtons));
  const skippedCount = buttons.length - target.length;

  for (const button of target) {
    signal?.throwIfAborted();

    // 恢复到干净状态，避免上一个按钮的状态污染本次
    if (reset) {
      try {
        await reset();
      } catch (err) {
        // 重置失败不该中断整轮；但也不能静默——记进 failures
        failures.push({
          selector: button.selector,
          label: button.label,
          error: `reset 失败: ${err instanceof Error ? err.message : String(err)}`,
        });
        continue;
      }
    }

    try {
      await locateButton(page, button).click({ timeout: clickTimeoutMs });
      if (settleMs > 0) await page.waitForTimeout(settleMs);
      const png = await page.locator(`#${targetId}`).screenshot();
      steps.push({ index: steps.length, selector: button.selector, label: button.label, png });
    } catch (err) {
      // 导航走了 / 元素被移除 / 被遮挡 / 超时 —— 记录后继续，不炸整轮
      failures.push({
        selector: button.selector,
        label: button.label,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { steps, failures, skippedCount };
}
