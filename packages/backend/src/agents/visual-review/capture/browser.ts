/**
 * browser.ts — 受管的 headless Chromium 会话（S1.1）。
 *
 * 三条硬性要求（都来自审计结论）：
 *  1. **fail-closed**：能力缺失时**抛错**，绝不静默降级成"审核通过"
 *     （`validate-html.ts:28-38` 的 fail-open 是反面教材，见主设计 §17.8.5）
 *  2. **真能取消**：`abortSignal` 触发时必须**立刻关掉浏览器**，不能等超时
 *     （现有 `validateHtmlWithPlaywright` 压根不接 signal，取消后要等 3000ms）
 *  3. **网络白名单必挂**：会话一建好就应用 `applyNetPolicy`，不让调用方有机会忘
 *     （页面 body 由 LLM 生成或从分享 ZIP 导入，可含任意外链）
 *
 * abort 的写法照 `agents/tools/ask-user-tool.ts:164-220`：
 * `addEventListener(..., { once: true })` + **每条结算路径都 `removeEventListener`**
 * （防长复用 signal 上的监听泄漏）。此处监听生命周期 = 会话生命周期，
 * 所以摘除动作放在 `close()` 里，由调用方的 `finally` 保证执行。
 */

import type { Browser, BrowserContext, Page } from "playwright";
import {
  probeBrowser,
  type BrowserUnavailable,
} from "../browser-availability.js";
import { applyNetPolicy, applyRemoteStub, type BlockedRequest } from "./net-policy.js";
import { installLocalPageAssets } from "../../local-page-assets.js";

/** 页面默认视口。**必须钉死**：实测同一元素在 1280 与 420 下渲染结果不同（主设计 §6.3.2）。 */
export const DEFAULT_VIEWPORT = { width: 1280, height: 900 } as const;

/** 能力缺失时抛出（调用方据此报"无法审核"，而不是"通过"）。 */
export class BrowserUnavailableError extends Error {
  readonly availability: BrowserUnavailable;
  constructor(availability: BrowserUnavailable) {
    super(`浏览器不可用（${availability.reason}）：${availability.hint}`);
    this.name = "BrowserUnavailableError";
    this.availability = availability;
  }
}

export interface BrowserSessionOptions {
  /** 取消信号：触发时立即关闭浏览器。 */
  readonly signal?: AbortSignal;
  /** 视口（默认 `DEFAULT_VIEWPORT`）。 */
  readonly viewport?: { readonly width: number; readonly height: number };
  /**
   * 离线桩（**仅测试**）：true 时所有 http(s) 瞬间 fulfill 空响应，
   * 不打真实外网（CDN 慢则 `load` 导航 15s 超时 → S7 随机红）。
   * 生产调用方永远不得传 true。
   */
  readonly stubRemoteRequests?: boolean;
}

export interface BrowserSession {
  readonly browser: Browser;
  readonly context: BrowserContext;
  readonly page: Page;
  /**
   * 被网络策略拦下的请求（可变数组，引用稳定，渲染结束后读取即可）。
   * 用于排查"页面想访问什么"以及解释"为什么样式/图片缺失"。
   */
  readonly blocked: readonly BlockedRequest[];
  /** 关闭会话。**幂等**；会摘除 abort 监听。调用方必须放在 `finally` 里。 */
  close(): Promise<void>;
}

/**
 * 打开一个受管浏览器会话。
 *
 * @throws {BrowserUnavailableError} playwright 未安装 / chromium 无法启动（fail-closed）
 * @throws 若 `signal` 已 aborted（`signal.throwIfAborted()`）
 */
export async function openBrowserSession(
  opts: BrowserSessionOptions = {},
): Promise<BrowserSession> {
  const { signal } = opts;
  // 前置检查：已取消就不必启浏览器（省一次昂贵的启动）
  signal?.throwIfAborted();

  const availability = await probeBrowser();
  if (!availability.available) throw new BrowserUnavailableError(availability);

  // 探测与真正 launch 之间可能已被取消
  signal?.throwIfAborted();

  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: true });

  let context: BrowserContext | null = null;
  let page: Page | null = null;
  let closed = false;

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    signal?.removeEventListener("abort", onAbort);
    // context 关闭会连带关闭 page；browser 关闭会连带关闭 context。
    // 逐层关是为了在任何一层已经坏掉时仍尽可能释放后面的资源。
    await context?.close().catch(() => undefined);
    await browser.close().catch(() => undefined);
  };

  // abort → 立刻关浏览器（不等待任何在途等待）
  const onAbort = (): void => {
    void close();
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    context = await browser.newContext({
      viewport: { ...(opts.viewport ?? DEFAULT_VIEWPORT) },
    });
    page = await context.newPage();
    // 网络策略必须在任何导航之前挂上，否则首个文档请求不受管
    let blocked: BlockedRequest[] = [];
    if (opts.stubRemoteRequests === true) {
      await applyRemoteStub(page); // 桩掉的不进 blocked（测试开关，无需排查）
    } else {
      blocked = await applyNetPolicy(page);
    }
    await installLocalPageAssets(page);
    return { browser, context, page, blocked, close };
  } catch (err) {
    // 建会话中途失败：不能泄漏已启动的浏览器
    await close();
    throw err;
  }
}
