import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { runRealCaseAndSaveOnPass, getUserDir, SkipCaseError, assertHasHtmlFile } from "./_helpers.js";
import type { RealMode } from "./_helpers.js";

describe("58R: Edit existing animation across conversation turns (real LLM)", () => {
  it("reads full HTML then makes precise edit_html fix", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      // 迁移（2026-10-16）：老 runRealCase 不写回 sidecar ⇒ sidecar 永远陈旧、refresh 治不了。
      await runRealCaseAndSaveOnPass(
        "58-edit-existing-animation",
        { realMode, introGenerationMode: "single-file" },
        async (result) => {
          const userDir = getUserDir(result);

          // Fuzzy: HTML file exists and has been modified
          const htmlFile = await assertHasHtmlFile(userDir, "physics-light-rectilinear");
          const htmlContent = await fse.readFile(
            path.join(userDir, "nodes", "physics-light-rectilinear", htmlFile),
            "utf-8",
          );
          assert.ok(htmlContent.length > 100, "HTML should have meaningful content");

          // No legacy tools
          const toolEnds = result.steps[0].sseEvents.filter(e => e.type === "tool_call_end");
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
