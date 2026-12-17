import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { getDirname } from "../_runner/path-helpers.js";
import { runCase } from "../_runner/run-case.js";
import { assertHasToolCall, assertHtmlFileContains } from "../_runner/matchers.js";

const caseDir = getDirname(import.meta.url);

describe("59-css-scope-isolation (mock)", () => {
  it("two animations with same .btn class use #anim-xxx prefixes", async () => {
    const result = await runCase(caseDir, { forceMode: "mock" });

    const events = result.steps[0].sseEvents;
    const userDir = path.join(result.dataDir, result.userId);

    // 1. Two edit_html calls succeed
    assertHasToolCall(events, "edit_html", "success");

    // 2. CSS selectors are scoped
    await assertHtmlFileContains(userDir, "nodes/physics-refraction/physics-refraction-intro.html", [
      "#anim-refraction-demo .btn",
      "#anim-snell-law .btn",
      "(function()",
      "})();",
    ]);
  });
});
