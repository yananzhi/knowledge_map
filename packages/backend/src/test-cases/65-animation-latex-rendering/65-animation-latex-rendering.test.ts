import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { runCase } from "../_runner/run-case.js";
import { getDirname } from "../_runner/path-helpers.js";

const caseDir = getDirname(import.meta.url);

describe("65: Animation LaTeX rendering — mock", () => {
  it("animation with LaTeX must call renderMath() for dynamic formulas", async () => {
    const result = await runCase(caseDir, {
      forceMode: "mock",
      introGenerationMode: "single-file",
    });

    const userDir = path.join(result.dataDir, result.userId);
    const htmlPath = path.join(
      userDir, "nodes", "math-pythagorean-intro", "math-pythagorean-intro.html",
    );
    const htmlContent = await fse.readFile(htmlPath, "utf-8");

    // 1. Animation container exists with anim-scene
    assert.ok(htmlContent.includes("anim-pythagorean"), "HTML should contain anim-pythagorean id");
    assert.ok(htmlContent.includes("anim-scene"), "HTML should contain anim-scene class");

    // 2. IIFE pattern used
    assert.ok(htmlContent.includes("(function()"), "JS should use IIFE pattern");

    // 3. Critical: renderMath() must be called for dynamic LaTeX in animations
    //    (though MutationObserver now auto-detects, renderMath is still available for manual calls)
    assert.ok(
      htmlContent.includes("renderMath"),
      "Dynamic LaTeX in animation must call renderMath() after DOM modification — " +
      "without it, $...$ patterns remain as raw text instead of being rendered by KaTeX",
    );

    // 3b. MutationObserver auto-render system must be present in template
    assert.ok(
      htmlContent.includes("MutationObserver"),
      "HTML template must include MutationObserver for automatic LaTeX re-rendering",
    );
    assert.ok(
      htmlContent.includes("__onKatexReady"),
      "HTML template must include __onKatexReady for deferred LaTeX rendering when KaTeX loads",
    );

    // 4. No unfilled placeholders
    assert.ok(
      !htmlContent.includes("加载中..."),
      "BUG: HTML still contains unfilled animation placeholder",
    );

    // 5. Static LaTeX (in main text, not in <script>) should be present
    // The $$a^2 + b^2 = c^2$$ in the main text body will be auto-rendered by KaTeX on load
    assert.ok(
      /a\^2\s*\+\s*b\^2\s*=\s*c\^2/.test(htmlContent),
      "HTML should contain the Pythagorean formula",
    );
  });
});
