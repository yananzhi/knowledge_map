/**
 * code.ts — 按容器抽取代码，供视觉评审对照（S1.7）。
 *
 * 只送图不够：critic 需要**代码**才能抓这三类缺陷（主设计 §5.2.1）：
 *  1. 意图 / 代码 / 渲染 三方矛盾（意图说"折射角小于入射角"，代码算的是相反的）
 *  2. 代码有但没生效（绑了事件但按钮不可见/被遮挡）
 *  3. 动图时间线对不上（代码写 `transition: .5s`，帧上却毫无变化）
 *
 * ⚠️ **必须在任何交互之前抽取**。页面里的 IIFE 通常会在结尾调一次 `render()`，
 * 于是即使没点过按钮，DOM 也已被 JS 初始化过一次；交互之后取到的是**运行态**，
 * 与"作者写的代码"偏离更大（实测：`#cj-bar` 的 `style="width: 11%"` 就是 JS 设的）。
 *
 * `outerHTML` 里 `<style>`/`<script>` 的内容是**作者原文**（执行不会改写脚本文本），
 * 所以它同时给出了"作者意图"与"初始可见状态"，对审核反而比纯磁盘源码更有用。
 */

import type { Page } from "playwright";

export interface ContainerCode {
  readonly targetId: string;
  /** 容器的完整 `outerHTML`（含其 `<style>` / `<script>` 原文）。 */
  readonly html: string;
  readonly chars: number;
}

/** 代码抽取的页内脚本（自调用表达式；传参方式见 frames.ts 的坑 12）。 */
const CODE_PROBE_BODY = `(sel) => {
  const el = document.querySelector(sel);
  return el ? el.outerHTML : null;
}`;

export function codeProbeExpr(selector: string): string {
  return `(${CODE_PROBE_BODY})(${JSON.stringify(selector)})`;
}

/**
 * 抽取一个容器的代码。容器不存在（如已被交互导航走）→ 返回 null，不抛。
 */
export async function extractContainerCode(
  page: Page,
  targetId: string,
): Promise<ContainerCode | null> {
  const html = (await page.evaluate(codeProbeExpr(`#${targetId}`))) as string | null;
  if (html === null) return null;
  return { targetId, html, chars: html.length };
}

/**
 * 估算代码体积（token 数用 chars/3.5 粗估，与项目既有口径一致）。
 * 供调用方决定是否需要在 findings 里说明"代码过大已截断"。
 */
export function estimateCodeTokens(chars: number): number {
  return Math.round(chars / 3.5);
}
