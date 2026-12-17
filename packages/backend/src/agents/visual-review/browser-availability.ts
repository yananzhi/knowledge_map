/**
 * browser-availability.ts — headless Chromium 可用性探测（截图视觉审核的前置条件）。
 *
 * 为什么单独一层：本功能依赖 Playwright + Chromium 二进制，但
 *  · Playwright 包在 `resources/node_modules`，浏览器在 `resources/ms-playwright`
 *    （源码部署则是 `vendor/ms-playwright`）；包可能缺失、revision 可能不匹配；
 *  · 即使文件在，杀软也可能隔离 exe / 文件可能损坏。
 *
 * ⚠️ **本模块与 `validate-html.ts` 都必须是 fail-closed + 显式可见**：
 * 能力缺失绝不能静默变成"校验通过/审核通过"。
 *
 * 三层失败必须能区分，因为修复动作不同：
 *  · playwright-missing      → `npm install`
 *  · browser-runtime-missing → 重新部署/`npm run setup:browser`（包内浏览器缺失/版本不对）
 *  · browser-launch-failed   → 查杀软/文件损坏/重新安装
 */

import { logWarn } from "../../services/logger.js";
import {
  ensurePlaywrightRuntime,
  isRuntimeUnavailable,
  runtimeErrorText,
  type PlaywrightRuntimeStatus,
} from "../../services/playwright-runtime.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** 不可用的三层原因（修复动作不同，必须区分）。 */
export type BrowserUnavailableReason =
  | "playwright-missing"
  | "browser-runtime-missing"
  | "browser-launch-failed";

export interface BrowserAvailable {
  readonly available: true;
}

export interface BrowserUnavailable {
  readonly available: false;
  readonly reason: BrowserUnavailableReason;
  /** 面向用户的中文提示，含**具体修复动作**。 */
  readonly hint: string;
  /** 原始错误摘要（进日志用，不面向用户）。 */
  readonly detail?: string;
}

export type BrowserAvailability = BrowserAvailable | BrowserUnavailable;

/**
 * 探测尚未完成：既不是「可用」，也不是两层失败之一。
 * 高频轮询端点（/api/debug/process）用它占位——**不带 reason**：
 * BrowserUnavailableReason 只描述失败层，「还没探测完」不是失败；
 * 伪造一个 union 之外的 reason 会让下游的判别联合窄化失效，
 * 也会让只看 available 的消费者把瞬时态误判成能力缺失。
 */
export interface BrowserProbePending {
  readonly available: false;
  /** 判别位：只靠 available 分不开「未完成」与「两层失败」。 */
  readonly probing: true;
  readonly hint: string;
}

export const BROWSER_PROBE_PENDING: BrowserProbePending = {
  available: false,
  probing: true,
  hint: "正在探测浏览器可用性，请稍后刷新",
};

/** `probeBrowser` 的两层探测原始结果（分离出来便于纯函数单测）。 */
export interface BrowserProbeRawResult {
  readonly importOk: boolean;
  readonly launchOk: boolean;
  readonly detail?: string;
}

// ---------------------------------------------------------------------------
// 纯函数：探测结果 → 可用性判定
// ---------------------------------------------------------------------------

/** 不可用时的提示文案（按层给不同修复动作）。 */
export const BROWSER_HINTS: Readonly<Record<BrowserUnavailableReason, string>> = {
  "playwright-missing":
    "缺少 playwright 依赖，视觉审核不可用。修复：执行 npm install（不要用 --omit=dev）。",
  "browser-runtime-missing":
    "发布包缺少 Chromium 运行时，视觉审核不可用。修复：重新部署/安装，或运行 npm run setup:browser 重新 provision。",
  "browser-launch-failed":
    "Chromium 已找到但无法启动，视觉审核不可用。修复：检查杀软是否隔离了 chrome-headless-shell.exe，或重新安装/重新 provision。",
};

/** 运行时状态 → 用户提示（带期望路径，便于维护者定位）。 */
export function runtimeMissingHint(status: PlaywrightRuntimeStatus): string {
  if (status.kind === "missing") {
    return `发布包缺少 Chromium 运行时（期望：${status.expectedExe}）。修复：重新部署/安装，或运行 npm run setup:browser。`;
  }
  if (status.kind === "revision-mismatch") {
    return `Chromium 运行时版本不匹配（期望 revision ${status.expectedRevision}，实际 ${status.foundRevision}）。修复：重新运行 npm run setup:browser。`;
  }
  return BROWSER_HINTS["browser-runtime-missing"];
}

/** 纯函数：运行时状态 → 可用性（不 import playwright，便于单测）。 */
export function classifyRuntimeStatus(status: PlaywrightRuntimeStatus): BrowserAvailability | null {
  if (!isRuntimeUnavailable(status)) return null;
  return {
    available: false,
    reason: status.kind === "playwright-missing" ? "playwright-missing" : "browser-runtime-missing",
    hint:
      status.kind === "playwright-missing"
        ? BROWSER_HINTS["playwright-missing"]
        : runtimeMissingHint(status),
    detail: runtimeErrorText(status),
  };
}

/**
 * 把两层探测结果判定为可用性。**纯函数，无副作用**。
 *
 * 判定顺序体现"两层独立失败"：先看依赖，再看浏览器；`importOk=false` 时
 * `launchOk` 必然无意义（不去猜测），直接归为 playwright-missing。
 */
export function classifyBrowserProbe(raw: BrowserProbeRawResult): BrowserAvailability {
  if (!raw.importOk) {
    return {
      available: false,
      reason: "playwright-missing",
      hint: BROWSER_HINTS["playwright-missing"],
      ...(raw.detail !== undefined ? { detail: raw.detail } : {}),
    };
  }
  if (!raw.launchOk) {
    return {
      available: false,
      reason: "browser-launch-failed",
      hint: BROWSER_HINTS["browser-launch-failed"],
      ...(raw.detail !== undefined ? { detail: raw.detail } : {}),
    };
  }
  return { available: true };
}

// ---------------------------------------------------------------------------
// 缓存 + 探测（IO）
// ---------------------------------------------------------------------------

/** 失败结果的缓存时长。
 *
 * 为什么成功/失败要区别对待：
 *  · **成功** 永久缓存——进程生命周期内 Chromium 可用性不会变，重复探测纯属浪费。
 *  · **失败** 只短缓存——瞬时失败（内存压力、并发启动、临时句柄耗尽）若被永久缓存，
 *    会让视觉审核在**本进程内永久不可用**，必须重启才能恢复，症状还很难排查。
 *    TTL 内复用可避免 debug 端点 1.5s 轮询反复拉起浏览器；TTL 过后自动重试自愈。
 */
export const FAILURE_CACHE_TTL_MS = 30_000;

interface ProbeCacheEntry {
  readonly availability: BrowserAvailability;
  readonly at: number;
}

let cache: ProbeCacheEntry | null = null;
/** 是否已有一次探测在途（防并发重复探测 / 重复启浏览器）。 */
let inFlight: Promise<BrowserAvailability> | null = null;

/**
 * 缓存条目是否仍然有效。**纯函数，无副作用**（便于单测 TTL 策略）。
 * 成功永久有效；失败仅在 `failureTtlMs` 内有效。
 */
export function isCacheFresh(entry: ProbeCacheEntry | null, now: number, failureTtlMs: number): boolean {
  if (entry === null) return false;
  if (entry.availability.available) return true;
  return now - entry.at < failureTtlMs;
}

/** 清空缓存与在途状态（**仅供测试**）。 */
export function resetBrowserProbeCache(): void {
  cache = null;
  inFlight = null;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function runProbe(): Promise<BrowserAvailability> {
  // 先把运行时路径固定到工程内，再决定要不要 import/launch。
  const runtime = ensurePlaywrightRuntime();
  const runtimeFailure = classifyRuntimeStatus(runtime);
  if (runtimeFailure !== null) return runtimeFailure;

  let importOk = false;
  let launchOk = false;
  let detail: string | undefined;

  let chromium: typeof import("playwright").chromium | null = null;
  try {
    const pw = await import("playwright");
    // ⚠️ 不能只判 `!== null`：ESM/CJS 互操作异常或 mock 下 `pw.chromium` 可能是
    // `undefined`，而 `undefined !== null` 为真 → 会进去调 `.launch()` 抛 TypeError
    // → 被下面的 catch 归为 `browser-launch-failed`，于是给用户的修复指引是**错的**
    // （提示去装浏览器二进制，实际是依赖形态坏了）。必须**正面验证形态**。
    if (pw?.chromium !== undefined && typeof pw.chromium.launch === "function") {
      chromium = pw.chromium;
      importOk = true;
    } else {
      detail = "playwright 模块已加载，但未导出可用的 chromium（依赖形态异常，建议重装依赖）";
    }
  } catch (err) {
    detail = `import playwright failed: ${errText(err)}`;
  }

  if (chromium !== null) {
    let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
    try {
      browser = await chromium.launch({ headless: true });
      launchOk = true;
    } catch (err) {
      detail = `chromium.launch failed: ${errText(err)}`;
    } finally {
      // 探测只验"能不能起来"，用完立刻关，绝不留进程
      if (browser !== null) {
        await browser.close().catch((closeErr: unknown) => {
          // 禁止空吞 catch：探测用的浏览器进程没关掉必须留痕，否则进程泄漏无从排查
          logWarn("browser-availability: probe browser.close failed", { err: errText(closeErr) });
        });
      }
    }
  }

  return classifyBrowserProbe({ importOk, launchOk, ...(detail !== undefined ? { detail } : {}) });
}

/**
 * 探测 headless Chromium 是否可用。**永不抛异常**——探测失败本身就是一种
 * 可返回的结果（调用方据此降级），不应把探测失败变成主流程失败。
 *
 * 成功结果永久缓存；失败结果只缓存 `FAILURE_CACHE_TTL_MS`（见该常量注释）。
 * 并发调用共用同一次在途探测（避免同时拉起多个 Chromium）。
 */
export async function probeBrowser(): Promise<BrowserAvailability> {
  if (isCacheFresh(cache, Date.now(), FAILURE_CACHE_TTL_MS) && cache !== null) return cache.availability;
  if (inFlight !== null) return inFlight;
  inFlight = runProbe()
    .then((availability) => {
      cache = { availability, at: Date.now() };
      if (!availability.available) {
        // 能力缺失是正常降级，但必须可搜索（含修复动作与原始错误），
        // 否则"视觉审核为什么不跑"在服务端零痕迹
        logWarn("browser-availability: chromium unavailable", {
          reason: availability.reason,
          hint: availability.hint,
          detail: availability.detail ?? "",
        });
      }
      return availability;
    })
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}

/** 读缓存，**不做任何 IO**。未探测过、或失败缓存已过期时返回 null。供高频轮询端点使用。 */
export function peekBrowserAvailability(): BrowserAvailability | null {
  if (!isCacheFresh(cache, Date.now(), FAILURE_CACHE_TTL_MS) || cache === null) return null;
  return cache.availability;
}

/**
 * 若缓存不新鲜且无在途探测，**后台**起一次探测（fire-and-forget）。
 * 供高频轮询的 debug 端点使用：端点本身不阻塞，下一次轮询就能看到结果。
 * 因为 `probeBrowser` 永不抛，这里不会产生 unhandled rejection。
 */
export function warmBrowserProbe(): void {
  if (isCacheFresh(cache, Date.now(), FAILURE_CACHE_TTL_MS)) return;
  if (inFlight !== null) return;
  void probeBrowser().catch((err: unknown) => {
    // probeBrowser 文档承诺不抛；真抛了说明承诺被破坏，必须留痕而不是静默
    logWarn("browser-availability: warmBrowserProbe unexpected rejection", { err: errText(err) });
  });
}