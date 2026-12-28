import fse from "fs-extra";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { logWarn } from "../services/logger.js";
import { guardConfig } from "./guard-config.js";
import {
  ensurePlaywrightRuntime,
  isRuntimeUnavailable,
  runtimeErrorText,
} from "../services/playwright-runtime.js";
import type { BrowserUnavailableReason } from "./visual-review/browser-availability.js";
import type { Browser } from "playwright";
import { loadValidationPage } from "./validation-page-load.js";
import { installLocalPageAssets } from "./local-page-assets.js";

// ESM-safe __dirname (same pattern as other files in this project)
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface ValidationResultBase {
  consoleErrors: string[];
  jsErrors: string[];
  cssWarnings: string[];
  domErrors: string[];
}

/**
 * 校验结果。
 *
 * `skipped: true` 表示**浏览器运行时不可用**，此时 `passed=false` 但
 * `jsErrors` 为空——调用方绝不能把它当成"页面有 JS 错误"去让模型修页面。
 */
export type ValidationResult =
  | (ValidationResultBase & {
      skipped: false;
      passed: boolean;
    })
  | (ValidationResultBase & {
      skipped: true;
      passed: false;
      skipReason: BrowserUnavailableReason;
      skipHint: string;
    });

// ---------------------------------------------------------------------------
// Playwright availability — resolved from the project-local runtime
// ---------------------------------------------------------------------------

function skippedResult(reason: BrowserUnavailableReason, hint: string): ValidationResult {
  return {
    skipped: true,
    passed: false,
    skipReason: reason,
    skipHint: hint,
    consoleErrors: [],
    jsErrors: [],
    cssWarnings: [],
    domErrors: [],
  };
}

/** 判断异常是否来自浏览器启动，而不是页面自身。 */
function isBrowserLaunchError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /browserType\.launch|Executable doesn't exist|Failed to launch|chrome-headless-shell/i.test(
    message,
  );
}

// ---------------------------------------------------------------------------
// validateHtmlWithPlaywright — headless Chromium HTML validation
// ---------------------------------------------------------------------------

const VALIDATION_TIMEOUT_MS = guardConfig.timeouts.validationTimeoutMs;

/**
 * 校验选项。
 *
 * `requireVizIntent`（S6.3）：要求每个**有内容**的可视化容器都标注 `data-viz-intent`。
 *
 * ⚠️ **必须由调用方按 `visual_review_mode` 条件化传入**，不能无条件开：
 * 提示词是条件化的（`visual-review` 变体只在 `mode !== "off"` 时出现），
 * 所以 `off` 档下页面**不会**有这个属性 —— 无条件要求它等于
 * **让关掉功能的用户反复被要求补一个用不上的属性**，违背"`off` 档零开销"。
 */
export interface ValidateOptions {
  readonly requireVizIntent?: boolean;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export async function validateHtmlWithPlaywright(
  htmlFilePath: string,
  opts: ValidateOptions = {},
): Promise<ValidationResult> {
  const requireVizIntent = opts.requireVizIntent === true;
  const timeoutMs = opts.timeoutMs ?? VALIDATION_TIMEOUT_MS;
  opts.signal?.throwIfAborted();
  const consoleErrors: string[] = [];
  const jsErrors: string[] = [];
  const cssWarnings: string[] = [];
  const domErrors: string[] = [];

  // Project-local runtime is the single source of truth. If it is missing,
  // return `skipped` — never `passed:true`, and never a fake page JS error.
  const runtime = ensurePlaywrightRuntime();
  if (isRuntimeUnavailable(runtime)) {
    const reason: BrowserUnavailableReason =
      runtime.kind === "playwright-missing" ? "playwright-missing" : "browser-runtime-missing";
    const hint =
      runtime.kind === "missing"
        ? `发布包缺少 Chromium 运行时（期望：${runtime.expectedExe}）。修复：重新部署/安装，或运行 npm run setup:browser。`
        : runtimeErrorText(runtime);
    logWarn("validate-html: browser runtime unavailable, validation skipped", {
      reason,
      detail: hint,
    });
    return skippedResult(reason, hint);
  }

  let chromium: typeof import("playwright").chromium;
  try {
    ({ chromium } = await import("playwright"));
  } catch (err) {
    logWarn("validate-html: playwright import failed, validation skipped", {
      err: err instanceof Error ? err.message : String(err),
    });
    return skippedResult(
      "playwright-missing",
      "缺少 playwright 依赖，页面校验不可用。修复：执行 npm install（不要用 --omit=dev）。",
    );
  }

  let browser: Browser | undefined;
  let loading = true;
  const cancel = (): void => {
    void browser?.close().catch((err: Error) => logWarn("validate-html: cancel close failed", { err: err.message }));
  };
  opts.signal?.addEventListener("abort", cancel, { once: true });
  try {
    browser = await chromium.launch({ headless: true });
    opts.signal?.throwIfAborted();
    const context = await browser.newContext();
    context.setDefaultTimeout(timeoutMs);
    const page = await context.newPage();
    await installLocalPageAssets(page);

    page.on("pageerror", (err) => {
      jsErrors.push(err.message);
    });

    page.on("console", (msg) => {
      if (msg.type() === "error") {
        consoleErrors.push(msg.text());
      }
    });

    const absolutePath = path.resolve(htmlFilePath);
    const fileUrl = pathToFileURL(absolutePath).href;

    const failedResources = await loadValidationPage(page, fileUrl, timeoutMs, () => {
      jsErrors.length = 0;
      consoleErrors.length = 0;
    });
    loading = false;
    opts.signal?.throwIfAborted();
    if (failedResources.length > 0) domErrors.push(`Page resources failed to load: ${failedResources.join(", ")}`);

    // 1. Check each .animation-container has non-zero size and non-empty children
    const containerChecks = await page.evaluate((requireIntent: boolean) => {
      const errors: string[] = [];
      const containers = document.querySelectorAll(".animation-container");
      for (const container of containers) {
        const id = container.id || "(no-id)";
        const rect = container.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) {
          errors.push(`animation-container#${id} has zero size (width=0, height=0)`);
        }
        const scene = container.querySelector(".anim-scene");
        if (scene && scene.children.length === 0) {
          errors.push(`animation-container#${id} > .anim-scene has no children`);
        }
        // S6.3：意图声明缺失 —— **阻断**（用户决策：可程序发现 + 阻断 + 按 mode 条件化）
        //
        // 为什么阻断而不是只提醒：这是让模型**可靠**补上声明的唯一机制。只提醒会被忽略；
        // 不检查则模型忘了写也没人知道，critic 就静默退化成"泛泛看图"。
        // 失败后 agent-flow 会把这条写进 systemPrompt，Agent 下一轮补。
        //
        // 空容器不在此列：上面 zero-size / no-children 已经报了，重复报没意义。
        if (requireIntent && container.children.length > 0) {
          const intent = container.getAttribute("data-viz-intent");
          if (intent === null || intent.trim().length === 0) {
            errors.push(
              `animation-container#${id} 缺少 data-viz-intent（视觉审核靠它作为判据：` +
                `请用一句话说明这张图/这段动画要让学生看懂什么）`,
            );
          }
        }
      }
      return errors;
    }, requireVizIntent);
    domErrors.push(...containerChecks);

    // 2. Check CSS scoping — detect bare global selectors inside animation-container styles
    const cssScopeChecks = await page.evaluate(() => {
      const warnings: string[] = [];
      const containers = document.querySelectorAll(".animation-container[id]");
      for (const container of containers) {
        const id = container.id;
        const styleElements = container.querySelectorAll("style");
        for (const styleEl of styleElements) {
          const cssText = styleEl.textContent ?? "";
          const rules = cssText.split("}").map((r) => r.trim()).filter(Boolean);
          for (const rule of rules) {
            const selectorPart = rule.split("{")[0]?.trim() ?? "";
            if (!selectorPart) continue;
            const selectors = selectorPart.split(",").map((s) => s.trim());
            for (const sel of selectors) {
              if (!sel.startsWith(`#${id}`) && !sel.startsWith("@") && !sel.startsWith(":") && !sel.startsWith("*")) {
                warnings.push(
                  `animation-container#${id}: bare selector "${sel}" (should be prefixed with #${id})`,
                );
              }
            }
          }
        }
      }
      return warnings;
    });
    cssWarnings.push(...cssScopeChecks);

    // 3. Check for unrendered LaTeX — $...$ or $$...$$ patterns still visible as raw text
    // Use page.addScriptTag to inject the check function, then call it via string expression
    // This avoids tsx injecting __name references that break page.evaluate callbacks
    //
    // Path resolution:
    //   - tsx dev mode: __dirname → .../packages/backend/src/agents (source)
    //   - compiled mode: __dirname → .../packages/backend/dist/agents (output)
    // The .js file lives at src/agents/ and must be copied to dist/agents/ on build.
    const latexCheckScriptPath = path.join(__dirname, "check-unrendered-latex.js");
    if (!(await fse.pathExists(latexCheckScriptPath))) {
      logWarn("validate-html: check-unrendered-latex.js not found at " + latexCheckScriptPath + ", skipping LaTeX check");
    } else {
      await page.addScriptTag({ path: latexCheckScriptPath });
      const unrenderedLatexChecks = await page.evaluate("window.__checkUnrenderedLatex()") as string[];
      domErrors.push(...unrenderedLatexChecks);
    }

    await page.close();
    await context.close();
  } catch (err) {
    opts.signal?.throwIfAborted();
    if (isBrowserLaunchError(err)) {
      const detail = err instanceof Error ? err.message : String(err);
      logWarn("validate-html: chromium launch failed, validation skipped", { detail });
      return skippedResult(
        "browser-launch-failed",
        "Chromium 已找到但无法启动（可能被杀软隔离或文件损坏）。修复：检查杀软，或重新运行 npm run setup:browser。",
      );
    }
    if (loading && err instanceof Error && err.name === "TimeoutError") {
      domErrors.push(`Page load timed out after ${timeoutMs}ms`);
    } else {
      jsErrors.push(`Validation error: ${err instanceof Error ? err.message : String(err)}`);
    }
  } finally {
    opts.signal?.removeEventListener("abort", cancel);
    if (browser) {
      await browser.close();
    }
  }

  const passed = jsErrors.length === 0 && domErrors.length === 0 && cssWarnings.length === 0;

  return {
    skipped: false,
    passed,
    consoleErrors,
    jsErrors,
    cssWarnings,
    domErrors,
  };
}
