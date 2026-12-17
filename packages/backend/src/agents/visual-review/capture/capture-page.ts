/**
 * capture-page.ts — 一次完整的页面采集编排（S1 的对外入口）。
 *
 * 把 S1.1~S1.10 串成"给一个 HTML 文件路径 → 拿到全部审核素材"：
 *   ① 开受管会话（fail-closed / 可取消 / 网络白名单）
 *   ② 整页一张（看版面）
 *   ③ 逐个容器：
 *        - **先抽代码**（必须早于任何交互，否则拿到运行态）
 *        - 静止态多帧（WAAPI/SMIL 确定性 seek）
 *        - 有按钮则交互采集（每次点击前重新加载，防状态污染）
 *   ④ 关会话（finally）
 *
 * **不含任何 LLM 调用** —— 这一层的产出是纯字节，可在无模型下完整验收（里程碑 M1）。
 */

import type { BrowserSessionOptions } from "./browser.js";
import { openBrowserSession } from "./browser.js";
import { loadPage, type LoadFailureReason, type MathState } from "./load-page.js";
import { discoverTargets, needsInteraction, type VizTarget } from "./targets.js";
import { captureAnimationFrames, type CapturedFrame } from "./frames.js";
import { captureInteractionSteps, type InteractionFailure, type InteractionStep } from "./interact.js";
import { extractContainerCode, type ContainerCode } from "./code.js";
import { logWarn } from "../../../services/logger.js";

export type { MathState } from "./load-page.js";

/** 单个容器的采集结果。 */
export interface CapturedTarget {
  readonly target: VizTarget;
  /** 容器代码（交互前抽取；容器不存在时为 null）。 */
  readonly code: ContainerCode | null;
  /** 静止态帧（无声明式动画时为单帧）。 */
  readonly staticFrames: readonly CapturedFrame[];
  /** 交互逐步帧（无按钮时为空）。 */
  readonly steps: readonly InteractionStep[];
  readonly interactionFailures: readonly InteractionFailure[];
  /** 因超过 maxButtons 未采集的按钮数。 */
  readonly skippedButtons: number;
  /**
   * true = **本容器采集失败**（抛错/重载失败），而非"采集成功但没有素材"。
   *
   * ⚠️ 为什么必须单独有这个位：`skip`（设计跳过）/ 采集失败 / 容器消失**三者
   * 产生的形状完全相同**（code=null、帧全空）。没有机器可读的区分，下游按
   * `staticFrames.length === 0` 判"静态图，没问题"就会把**采集失败读成无问题**——
   * 编排层又一次 fail-open。
   */
  readonly failed: boolean;
  /** `failed` 为真时的原因（机器可读之外的补充说明）。 */
  readonly failureReason: string | null;
}

/** `captureOneTarget` 的依赖与选项。 */
interface CaptureOneOptions {
  readonly reload: () => Promise<boolean>;
  readonly warnings: string[];
  readonly frameCount?: number;
  readonly interactionSettleMs?: number;
  readonly maxButtons?: number;
  readonly signal?: AbortSignal;
}

/**
 * 采集单个容器。
 *
 * @throws 重载失败或采集抛错时上抛，由调用方转成 `failed: true` 的条目（不中断整轮）
 */
async function captureOneTarget(
  session: Awaited<ReturnType<typeof openBrowserSession>>,
  target: VizTarget,
  opts: CaptureOneOptions,
): Promise<CapturedTarget> {
  const { reload, warnings, signal } = opts;

  if (target.skip) {
    return {
      target,
      code: null,
      staticFrames: [],
      steps: [],
      interactionFailures: [],
      skippedButtons: 0,
      failed: false,
      failureReason: null,
    };
  }

  // iframe 型可视化：页内探测不跨 frame，无法做帧级/交互级审核。
  // 必须显式上报，避免下游把"只拍了一张容器图"当成"审过了"。
  if (target.hasVizIframe) {
    warnings.push(
      `容器 ${target.id} 是 iframe 型可视化（viz_refs 路径）：当前只采集容器级截图，` +
        `iframe 内部的动画/交互**未做帧级审核**`,
    );
  }

  // 回到干净页面再采集本容器
  const reloaded = await reload();
  if (!reloaded) {
    throw new Error("采集前重新加载页面失败");
  }

  // ① 代码必须在交互之前抽
  const code = await extractContainerCode(session.page, target.id);

  // ② 静止态多帧
  const staticFrames = await captureAnimationFrames(session.page, target.id, {
    ...(opts.frameCount !== undefined ? { frameCount: opts.frameCount } : {}),
    ...(signal ? { signal } : {}),
  });

  // ③ 交互采集（仅当有可交互元素）。iframe 型容器已排除模板工具栏按钮；
  //    若排除后无按钮，这里自然不采集——正确（工具栏按钮不是内容控件）。
  let steps: readonly InteractionStep[] = [];
  let interactionFailures: readonly InteractionFailure[] = [];
  let skippedButtons = 0;
  if (needsInteraction(target)) {
    const interaction = await captureInteractionSteps(session.page, target.id, target.buttons, {
      ...(opts.interactionSettleMs !== undefined ? { settleMs: opts.interactionSettleMs } : {}),
      ...(opts.maxButtons !== undefined ? { maxButtons: opts.maxButtons } : {}),
      ...(signal ? { signal } : {}),
      // ⚠️ 必须把 reload 的失败**变成异常**传给 interact：
      // 早先写成 `async () => { await reload(); }` 丢掉了返回值，于是 reset 永不失败，
      // interact 里那段 reset 失败处理成了死代码，交互会在**不可信的页面**上继续，
      // 产出的帧被上一个按钮状态污染且与干净帧无区别（静默错误结果）。
      reset: async () => {
        if (!(await reload())) throw new Error("reset（重新加载页面）失败");
      },
    });
    steps = interaction.steps;
    interactionFailures = interaction.failures;
    skippedButtons = interaction.skippedCount;
  }

  return {
    target,
    code,
    staticFrames,
    steps,
    interactionFailures,
    skippedButtons,
    failed: false,
    failureReason: null,
  };
}

export type PageCaptureResult =
  | {
      readonly ok: true;
      /** 整页截图（版面审核用）。 */
      readonly fullPage: Buffer;
      readonly targets: readonly CapturedTarget[];
      readonly mathState: MathState;
      /** 被网络策略拦下的请求（可解释"为什么样式/图片缺失"）。 */
      readonly blocked: readonly { readonly url: string; readonly resourceType: string }[];
      /** 非致命降级说明（如等待公式超时）。 */
      readonly warnings: readonly string[];
    }
  | {
      readonly ok: false;
      readonly reason: LoadFailureReason;
      readonly detail: string;
    };

export interface CapturePageOptions {
  readonly filePath: string;
  readonly navigationTimeoutMs?: number;
  readonly mathWaitMs?: number;
  readonly frameCount?: number;
  readonly maxButtons?: number;
  readonly interactionSettleMs?: number;
  readonly signal?: AbortSignal;
  readonly viewport?: BrowserSessionOptions["viewport"];
  /** 离线桩（仅测试，透传给会话层；见 BrowserSessionOptions.stubRemoteRequests）。 */
  readonly stubRemoteRequests?: boolean;
}

export const DEFAULT_NAVIGATION_TIMEOUT_MS = 15_000;

/**
 * 整页截图，带一次重试 + 视口截图兜底。
 *
 * 长页面（实测 seed 页 1280×7405）的全页截图在 Chromium 侧会**偶发**
 * `Page.captureScreenshot: Unable to capture screenshot`，重试即成功。
 * 这里不让它升级成整次采集失败：重试一次，仍失败就退化为视口截图并记 warning。
 */
async function captureFullPageWithFallback(
  page: import("playwright").Page,
  warnings: string[],
): Promise<Buffer> {
  try {
    return await page.screenshot({ fullPage: true });
  } catch (firstErr) {
    try {
      return await page.screenshot({ fullPage: true });
    } catch (secondErr) {
      warnings.push(
        `整页截图两次均失败（${secondErr instanceof Error ? secondErr.message : String(secondErr)}），` +
          `已退化为视口截图；版面类问题可能看不全`,
      );
      // 末次兜底：至少给一张当前视口
      return await page.screenshot({ fullPage: false });
    }
  }
}

/**
 * 采集一个页面。
 *
 * @throws {import("./browser.js").BrowserUnavailableError} 浏览器不可用（fail-closed）
 * @throws 若 signal 已 aborted
 */
export async function capturePage(opts: CapturePageOptions): Promise<PageCaptureResult> {
  const { filePath, signal } = opts;
  const navigationTimeoutMs = opts.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS;

  const session = await openBrowserSession({
    ...(signal ? { signal } : {}),
    ...(opts.viewport ? { viewport: opts.viewport } : {}),
    ...(opts.stubRemoteRequests === true ? { stubRemoteRequests: true as const } : {}),
  });

  try {
    const warnings: string[] = [];

    // 每个容器采集前都重新加载：既保证"抽代码在交互前"，也消除上一个容器的状态污染
    // ⚠️ signal 必须透传给 loadPage：它内部的 abort 检查是整条链唯一的取消点，
    // 不传的话 abort 时若卡在导航里就要等满 navigationTimeoutMs，
    // 与 browser.ts「真能取消、不等超时」的硬要求矛盾。
    const reload = async (): Promise<boolean> => {
      const out = await loadPage(session.page, {
        filePath,
        navigationTimeoutMs,
        ...(opts.mathWaitMs !== undefined ? { mathWaitMs: opts.mathWaitMs } : {}),
        ...(signal ? { signal } : {}),
      });
      if (!out.ok) {
        logWarn("visual-review: 采集前重新加载页面失败", {
          filePath,
          reason: out.reason,
          detail: out.detail,
        });
        return false;
      }
      if (out.warnings.length > 0) {
        for (const w of out.warnings) if (!warnings.includes(w)) warnings.push(w);
      }
      return true;
    };

    const first = await loadPage(session.page, {
      filePath,
      navigationTimeoutMs,
      ...(opts.mathWaitMs !== undefined ? { mathWaitMs: opts.mathWaitMs } : {}),
      ...(signal ? { signal } : {}),
    });
    if (!first.ok) {
      return { ok: false, reason: first.reason, detail: first.detail };
    }
    for (const w of first.warnings) if (!warnings.includes(w)) warnings.push(w);

    // 整页一张：版面问题（重叠/错位）只有整页才看得出来。
    // ⚠️ `fullPage` 截图**会瞬时失败**（实测 seed 页偶发
    // `Protocol error (Page.captureScreenshot): Unable to capture screenshot`，
    // 重试即成功）。一次瞬时失败不该炸掉整次采集，所以：重试一次 → 仍失败则退化为
    // 视口截图 + warning（有图总比没图强，且 warning 会进 trace）。
    const fullPage = await captureFullPageWithFallback(session.page, warnings);

    const targets = await discoverTargets(session.page);
    const captured: CapturedTarget[] = [];

    for (const target of targets) {
      signal?.throwIfAborted();

      // 单个容器**不得**炸掉整次采集：前面已采到的素材远比"因为第 5 个容器抛错而全丢"值钱。
      // （interact.ts 内部已做按钮级容错；这里是容器级，与之对齐。）
      try {
        captured.push(await captureOneTarget(session, target, {
          reload,
          warnings,
          ...(opts.frameCount !== undefined ? { frameCount: opts.frameCount } : {}),
          ...(opts.interactionSettleMs !== undefined ? { interactionSettleMs: opts.interactionSettleMs } : {}),
          ...(opts.maxButtons !== undefined ? { maxButtons: opts.maxButtons } : {}),
          ...(signal ? { signal } : {}),
        }));
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        warnings.push(`容器 ${target.id} 采集失败，已跳过：${detail}`);
        logWarn("visual-review: 容器采集失败", { nodeDir: filePath, targetId: target.id, err: detail });
        captured.push({
          target,
          code: null,
          staticFrames: [],
          steps: [],
          interactionFailures: [],
          skippedButtons: 0,
          failed: true,
          failureReason: detail,
        });
      }
    }

    return {
      ok: true,
      fullPage,
      targets: captured,
      mathState: first.mathState,
      blocked: session.blocked,
      warnings,
    };
  } finally {
    await session.close();
  }
}
