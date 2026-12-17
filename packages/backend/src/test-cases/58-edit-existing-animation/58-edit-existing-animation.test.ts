import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { getDirname } from "../_runner/path-helpers.js";
import { runCase } from "../_runner/run-case.js";
import {
  assertHasToolCall,
  assertHtmlFileContains,
  assertHtmlFileNotContains,
  assertNoToolCalls,
} from "../_runner/matchers.js";

const caseDir = getDirname(import.meta.url);

describe("58-edit-existing-animation (mock)", () => {
  it("reads full HTML then makes precise edit_html fix (no generate_viz)", async () => {
    const result = await runCase(caseDir, { forceMode: "mock" });

    const events = result.steps[0].sseEvents;
    const userDir = path.join(result.dataDir, result.userId);

    // 1. get_node is a silent tool (not in tool_call_end events), so we check
    //    that edit_html is called and succeeds (which implies get_node was called first)
    assertHasToolCall(events, "edit_html", "success");

    // 2. Fix is applied
    await assertHtmlFileContains(userDir, "nodes/physics-light-rectilinear/physics-light-rectilinear-intro.html", [
      "已修复",
    ]);

    // 3. Old buggy code is gone
    await assertHtmlFileNotContains(userDir, "nodes/physics-light-rectilinear/physics-light-rectilinear-intro.html", [
      "有 bug",
    ]);

    // 4. No legacy tools called
    assertNoToolCalls(events, ["generate_viz", "create_intro_page"]);
  });
});
