import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { runRealCaseAndSaveOnPass, getUserDir, SkipCaseError, assertNewChildNode, assertHasHtmlInTree } from "./_helpers.js";
import type { RealMode } from "./_helpers.js";

describe("57R: Single-file intro generation (real LLM)", () => {
  it("generates intro page with create_node + edit_html flow", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      // 迁移（2026-10-16）：老 runRealCase 不写回 sidecar ⇒ sidecar 永远陈旧、refresh 治不了。
      // Phase6：旧开关已删，恒 Skill 路（run1 无学习工具）。本用例验证 single-file 三步流程（同 59）。
      await runRealCaseAndSaveOnPass(
        "57-single-file-intro-generation",
        { realMode, introGenerationMode: "single-file" },
        async (result) => {
          const userDir = getUserDir(result);
          const events = result.steps[0].sseEvents;

          // Fuzzy: find a new child node under "science" (initial_data parent), then find HTML in its tree
          const newChildId = await assertNewChildNode(userDir, "science");
          const { nodeId, htmlFile } = await assertHasHtmlInTree(userDir, newChildId);

          // HTML contains animation container with anim- prefix
          const htmlPath = path.join(userDir, "nodes", nodeId, htmlFile);
          const htmlContent = await fse.readFile(htmlPath, "utf-8");
          assert.ok(htmlContent.includes("animation-container"), "HTML should contain animation-container");
          assert.ok(htmlContent.includes("anim-"), "HTML should contain anim-xxx id");

          // JS should use IIFE pattern
          assert.ok(htmlContent.includes("(function()"), "JS should use IIFE pattern");

          // No legacy tools called
          const toolEnds = events.filter(e => e.type === "tool_call_end");
          const calledTools = toolEnds.map(e => (e as any).result?.tool_name);
          assert.ok(!calledTools.includes("generate_viz"), "generate_viz should not be called");
          assert.ok(!calledTools.includes("create_intro_page"), "create_intro_page should not be called");
        },
      );
    } catch (e) {
      if (e instanceof SkipCaseError) {
        t.skip(e.message);
        return;
      }
      throw e;
    }
  });
});
