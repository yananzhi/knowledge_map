/**
 * load-page.ts — 加载生成好的页面文件并等到"可以截图"的状态（S1.2）。
 *
 * 关键点：**等数学渲染**。`html-templates.ts:52-57` 把 KaTeX/MathJax 从 CDN 引入，
 * 其中 mathjax 是 `async` —— `waitUntil:"load"` **不保证**公式已渲染完，
 * 直接截图会截到原始 `$...$`，让视觉审核报一堆"公式没渲染"的假阳性。
 *
 * ⚠️ 但不能无脑 `waitForFunction(timeout)`：**纯文字页永远不会有 `.katex`**，
 * 那样每次都会白等满超时。必须区分三态：
 *   · `none`     —— 页面不含公式 ⇒ **不等待**
 *   · `rendered` —— 已渲染     ⇒ **不等待**
 *   · `pending`  —— 有公式未渲染 ⇒ 等待，**超时则降级继续**（离线/内网 CDN 不可达）
 *
 * 降级而非失败：截一张"公式没渲染"的图，比截不出图更有用——审核至少能看到版面，
 * 且"公式未渲染"本身就是可上报的发现。
 */

import fse from "fs-extra";
import { pathToFileURL } from "node:url";
import type { Page } from "playwright";

/** 公式渲染的三态探测结果。 */
export type MathState = "none" | "rendered" | "pending";

export type LoadFailureReason = "file-missing" | "load-timeout" | "load-error";

export type LoadOutcome =
  | {
      readonly ok: true;
      readonly mathState: MathState;
      /** 非致命的降级说明（如"等数学渲染超时"），供 trace / findings 参考。 */
      readonly warnings: readonly string[];
    }
  | {
      readonly ok: false;
      readonly reason: LoadFailureReason;
      readonly detail: string;
    };

export interface LoadPageOptions {
  /** 要加载的 HTML 文件绝对路径。 */
  readonly filePath: string;
  /** 导航超时。 */
  readonly navigationTimeoutMs: number;
  /** 等公式渲染的上限（仅在 `pending` 时消耗）。 */
  readonly mathWaitMs?: number;
  /** 渲染稳定等待（让 rAF/布局落定）。 */
  readonly settleMs?: number;
  readonly signal?: AbortSignal;
}

export const DEFAULT_MATH_WAIT_MS = 4_000;
export const DEFAULT_SETTLE_MS = 150;

/** 在页面内判定公式三态。作为独立导出便于单测其正则语义。 */
export const MATH_STATE_PROBE = `(() => {
  const body = document.body;
  if (!body) return "none";
  if (document.querySelector(".katex, mjx-container, .MathJax")) return "rendered";
  const usesMathLib = !!document.querySelector(
    'script[src*="katex" i], script[src*="mathjax" i], link[href*="katex" i], link[href*="mathjax" i]'
  );
  const raw = /\\$[^$\\n]{1,300}\\$|\\\\\\(|\\\\\\[/.test(body.innerText || "");
  return (usesMathLib || raw) ? "pending" : "none";
})()`;

/**
 * 加载页面。
 *
 * 预期的失败（文件不存在 / 导航超时 / 导航报错）走**返回值**而不是抛异常——
 * 调用方需要区分"页面加载失败"与"程序写错了"，用返回值更清晰。
 *
 * @throws 若 `signal` 已 aborted
 */
export async function loadPage(page: Page, opts: LoadPageOptions): Promise<LoadOutcome> {
  const { filePath, navigationTimeoutMs, signal } = opts;
  const mathWaitMs = opts.mathWaitMs ?? DEFAULT_MATH_WAIT_MS;
  const settleMs = opts.settleMs ?? DEFAULT_SETTLE_MS;

  signal?.throwIfAborted();

  if (!(await fse.pathExists(filePath))) {
    return { ok: false, reason: "file-missing", detail: `页面文件不存在: ${filePath}` };
  }

  const url = pathToFileURL(filePath).href;

  try {
    await page.goto(url, { timeout: navigationTimeoutMs, waitUntil: "load" });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    // Playwright 的超时错误信息含 "Timeout"
    const reason: LoadFailureReason = /timeout/i.test(detail) ? "load-timeout" : "load-error";
    return { ok: false, reason, detail };
  }

  signal?.throwIfAborted();

  const warnings: string[] = [];
  let mathState = await readMathState(page);

  if (mathState === "pending") {
    try {
      // 只等"渲染出来了"这一个条件。
      // 刻意不去猜"脚本是否已加载完"——`<script>` 没有可靠的 readyState API，
      // 猜错会让**成功加载的页面也白等满超时**。CDN 不可达时就走超时降级分支。
      // ⚠️ 签名是 waitForFunction(fn, arg, options) —— 选项是**第三个**参数。
      // 把 options 传成第二个会静默失效，走 Playwright 默认 30s 超时
      // （实测：本该 600ms 的用例跑了 30.7s）。
      await page.waitForFunction(
        `document.querySelector(".katex, mjx-container, .MathJax") !== null`,
        undefined,
        { timeout: mathWaitMs },
      );
      mathState = "rendered";
    } catch {
      // 超时：可能离线 / 内网拿不到 CDN。降级继续截图（比截不出来强）
      warnings.push(
        `等待公式渲染超过 ${mathWaitMs}ms 未完成（可能无法访问 CDN），已降级继续截图`,
      );
      mathState = await readMathState(page);
    }
  }

  if (settleMs > 0) {
    await page.waitForTimeout(settleMs);
  }

  return { ok: true, mathState, warnings };
}

/** 读当前公式三态。 */
async function readMathState(page: Page): Promise<MathState> {
  const state = (await page.evaluate(MATH_STATE_PROBE)) as MathState;
  return state === "rendered" || state === "pending" ? state : "none";
}
