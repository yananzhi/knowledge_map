import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { runRealCaseAndSaveOnPass, getUserDir, SkipCaseError, assertHasHtmlInTree } from "./_helpers.js";

/**
 * LLM 在 single-file 模式下创建骨架 HTML 后必须调用 edit_html 填充动画占位符，
 * 否则页面动画永远停留在「加载中...」状态。
 *
 * Phase6：旧开关已删，恒 Skill 路（run1 无学习工具）。
 *
 * 关键断言：
 * 1. edit_html 工具被调用至少一次
 * 2. 最终 HTML 中不包含「加载中...」占位文本
 * 3. 最终 HTML 中包含 .anim-scene 类名（表示动画代码已填充）
 */
describe("59R: Animation completion in single-file intro (real LLM)", () => {
  it("LLM must fill all animation placeholders via edit_html", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as
      import("../test-cases/_runner/recording-model.js").RealMode;
    try {
      await runRealCaseAndSaveOnPass("59-animation-completion", {
        realMode,
        introGenerationMode: "single-file",
      }, async (result) => {

      const userDir = getUserDir(result);
      const events = result.steps[0].sseEvents;

      // Find the intro page HTML — use assertHasHtmlInTree on "math" to get
      // the correct nodeId where the HTML file lives (may be a grandchild)
      const { nodeId, htmlFile } = await assertHasHtmlInTree(userDir, "math");
      const htmlPath = path.join(userDir, "nodes", nodeId, htmlFile);
      const htmlContent = await fse.readFile(htmlPath, "utf-8");

      // Assertion 1: edit_html must be called at least once
      const toolEnds = events.filter(e => e.type === "tool_call_end");
      const editHtmlCalls = toolEnds.filter(
        e => (e as any).result?.tool_name === "edit_html" && (e as any).result?.result === "success"
      );
      assert.ok(
        editHtmlCalls.length >= 1,
        `edit_html was not called — animations remain as placeholders. Tool calls: ${toolEnds.map(e => (e as any).result?.tool_name).join(", ")}`
      );

      // Assertion 2: HTML must NOT contain unfilled animation placeholders (加载中...)
      assert.ok(
        !htmlContent.includes("加载中..."),
        `HTML still contains unfilled animation placeholder "加载中..." — edit_html did not fill all animations`
      );

      // Assertion 3: HTML must contain .anim-scene (animation code was filled)
      assert.ok(
        htmlContent.includes("anim-scene"),
        `HTML does not contain "anim-scene" — no animation code was filled via edit_html`
      );

      // Negative: legacy tools should NOT be called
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
