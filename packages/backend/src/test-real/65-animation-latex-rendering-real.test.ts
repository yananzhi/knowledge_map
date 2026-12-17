import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { runRealCaseAndSaveOnPass, getUserDir, SkipCaseError, assertHasHtmlInTree } from "./_helpers.js";

/**
 * BUG: LLM 在动画 IIFE 中动态创建包含 $...$ LaTeX 的 DOM 元素后，
 * 不调用 renderMath() 重新渲染，导致数学公式显示为原始文本。
 *
 * 关键断言：
 * 1. 最终 HTML 中包含 renderMath 调用（动态公式需要手动触发渲染）
 * 2. HTML 中不含未填充的动画占位符（加载中...）
 * 3. 无 legacy 工具调用
 *
 * 注意：源 HTML 中 $...$ 是 KaTeX 的输入格式，KaTeX auto-render 在页面加载时
 * 会处理这些标记。判断公式是否正确渲染应该由 Playwright 验证（check-unrendered-latex.js）
 * 在真实浏览器中检测，而非在源 HTML 中用正则匹配。
 */
describe("65R: Animation LaTeX rendering (real LLM)", () => {
  it("animation with dynamic LaTeX must call renderMath()", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as
      import("../test-cases/_runner/recording-model.js").RealMode;
    try {
      await runRealCaseAndSaveOnPass("65-animation-latex-rendering", {
        realMode,
        introGenerationMode: "single-file",
      }, async (result) => {

      const userDir = getUserDir(result);
      const events = result.steps[0].sseEvents;

      // Find the intro page HTML — LLM may choose different node IDs,
      // so search the math subtree for any node with HTML
      const { nodeId, htmlFile } = await assertHasHtmlInTree(userDir, "math");
      const htmlPath = path.join(userDir, "nodes", nodeId, htmlFile);
      const htmlContent = await fse.readFile(htmlPath, "utf-8");

      // Fuzzy assertion 1: HTML should contain animation container
      assert.ok(htmlContent.includes("animation-container"), "HTML should contain animation-container");

      // Fuzzy assertion 2: HTML should contain IIFE pattern
      assert.ok(htmlContent.includes("(function()"), "JS should use IIFE pattern");

      // Fuzzy assertion 3: No unfilled animation placeholders
      assert.ok(
        !htmlContent.includes("加载中..."),
        "BUG: HTML still contains unfilled animation placeholder",
      );

      // Fuzzy assertion 4: If animation scripts contain dynamic LaTeX patterns,
      // the LLM should have included renderMath() to handle re-rendering.
      // Static $...$ in HTML text is fine (auto-rendered by KaTeX on page load).
      // Dynamic $...$ set via JS (e.g., el.textContent = '$x^2$') needs renderMath().
      const scriptBlocks = htmlContent.match(/<script[\s\S]*?<\/script>/gi) ?? [];
      for (const scriptBlock of scriptBlocks) {
        // Look for $...$ patterns inside script blocks that contain IIFE
        if (scriptBlock.includes("(function()")) {
          const d = String.fromCharCode(36);
          // Match $...$ where content has LaTeX-like characters (\ ^ _ etc.)
          const latexInScriptRe = new RegExp(
            d + "[^" + d + "]+" + "[\\\\^_]" + "[^" + d + "]+" + d, "g"
          );
          const latexMatches = [...scriptBlock.matchAll(latexInScriptRe)];
          if (latexMatches.length > 0) {
            // Script contains dynamic LaTeX — must have renderMath call
            assert.ok(
              scriptBlock.includes("renderMath") || htmlContent.includes("renderMath"),
              "BUG: Animation script contains dynamic LaTeX ($...$ with \\ or ^ or _) " +
              "but does not call renderMath() — formulas set via JS will not be rendered by KaTeX. " +
              "Call renderMath(element) after modifying the DOM."
            );
          }
        }
      }

      // Fuzzy assertion 5: No legacy tools called
      const toolEnds = events.filter(e => e.type === "tool_call_end");
      const calledTools = toolEnds.map(e => (e as any).result?.tool_name);
      assert.ok(!calledTools.includes("generate_viz"), "generate_viz should not be called in single-file mode");
      assert.ok(!calledTools.includes("create_intro_page"), "create_intro_page should not be called in single-file mode");
      });
    } catch (e) {
      if (e instanceof SkipCaseError) { t.skip(e.message); return; }
      throw e;
    }
  });
});
