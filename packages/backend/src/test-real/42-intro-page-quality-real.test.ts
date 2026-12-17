import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { runRealCaseAndSaveOnPass, getUserDir, assertNewChildWithHtml, SkipCaseError, type RealMode } from "./_helpers.js";

/**
 * Test: 介绍页面生成质量
 * 验证增强后的系统提示词是否能让 LLM 生成包含以下内容的充实介绍页面：
 * 1. 互动可视化（.animation-container）
 * 2. 现实问题联系（.real-world）
 * 3. 前置概念（.prerequisites）
 * 4. 反直觉之处（.counter-intuitive）
 * 5. 内容充实（body 字符数 >= 2000 且块级标签 >= 10）
 */
describe("42-intro-page-quality (real)", () => {
  it("real: intro page should contain all required sections and be detailed", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      await runRealCaseAndSaveOnPass("42-intro-page-quality", { realMode }, async (result) => {
      const userDir = getUserDir(result);

      // Find the generated HTML file
      const { nodeId, htmlFile } = await assertNewChildWithHtml(userDir, "thermal-temperature");
      const htmlPath = path.join(userDir, "nodes", nodeId, htmlFile);
      const htmlContent = await fse.readFile(htmlPath, "utf-8");

      // 1. Should contain real-world section
      assert.ok(
        htmlContent.includes("real-world") || htmlContent.includes("现实") || htmlContent.includes("生活中"),
        `HTML should contain real-world section (.real-world class or 现实/生活 content), got ${htmlContent.length} chars`
      );

      // 2. Should contain prerequisites section
      assert.ok(
        htmlContent.includes("prerequisites") || htmlContent.includes("前置") || htmlContent.includes("先了解"),
        `HTML should contain prerequisites section (.prerequisites class or 前置/先了解 content)`
      );

      // 3. Should contain counter-intuitive section
      assert.ok(
        htmlContent.includes("counter-intuitive") || htmlContent.includes("反直觉") || htmlContent.includes("反日常") || htmlContent.includes("直觉"),
        `HTML should contain counter-intuitive section (.counter-intuitive class or 反直觉 content)`
      );

      // 4. Should contain animation or interactive element
      assert.ok(
        htmlContent.includes("animation") || htmlContent.includes("interactive") || htmlContent.includes("@keyframes") || htmlContent.includes("svg") || htmlContent.includes("SVG"),
        `HTML should contain animation/interactive elements (animation class, @keyframes, SVG, or interactive class)`
      );

      // 5. Body content should be substantial.
      // 注意：create_node 管线把 bodyContent 单行拼进模板（html-templates `<body>${bodyContent}</body>`），
      // LLM 传的 html 本身也是单行字符串，所以 body 按 "\n" 行数恒为 1，用行数度量内容量不公平。
      // 改按语义量度量：body 字符数 + 块级标签数（对单行/多行 HTML 都公平，replay-safe）。
      const bodyMatch = htmlContent.match(/<body>([\s\S]*)<\/body>/i);
      const bodyContent = bodyMatch ? bodyMatch[1] : htmlContent;
      const blockTags = (bodyContent.match(/<(h2|h3|p|div|section|svg|button|input|ul|ol|li|table)/g) || []).length;
      assert.ok(
        bodyContent.length >= 2000,
        `HTML body should be substantial (>= 2000 chars, got ${bodyContent.length}). Content is too short.`
      );

      // 6. Should NOT be a short/concise page (old behavior was thin content)
      assert.ok(
        blockTags >= 10,
        `HTML body has ${blockTags} block tags — expected a rich page with >= 10 content blocks`
      );
      });
    } catch (err) {
      if (err instanceof SkipCaseError) {
        t.skip(err.message);
        return;
      }
      throw err;
    }
  });
});
