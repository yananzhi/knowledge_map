import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { getDirname } from "../_runner/path-helpers.js";
import { runCase } from "../_runner/run-case.js";
import { assertHasToolCall, assertHtmlFileNotContains, assertHtmlFileContains } from "../_runner/matchers.js";

const caseDir = getDirname(import.meta.url);

describe("59-animation-completion (mock)", () => {
  it("verifies edit_html fills all animation placeholders", async () => {
    const result = await runCase(caseDir, { forceMode: "mock" });
    const events = result.steps[0].sseEvents;
    const userDir = path.join(result.dataDir, result.userId);

    // edit_html must be called at least once
    assertHasToolCall(events, "edit_html", "success");

    // plan_intro_page must be called
    assertHasToolCall(events, "plan_intro_page", "success");

    // create_node must be called for the intro page
    assertHasToolCall(events, "create_node", "success");

    // Final HTML must NOT contain unfilled placeholders
    await assertHtmlFileNotContains(
      userDir,
      "nodes/math-linear-equation-intro/math-linear-equation-intro.html",
      ["加载中..."]
    );

    // Final HTML must contain animation code markers
    await assertHtmlFileContains(
      userDir,
      "nodes/math-linear-equation-intro/math-linear-equation-intro.html",
      ["anim-scene", "(function()", "})();"]
    );
  });
});
