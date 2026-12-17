import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { getDirname } from "../_runner/path-helpers.js";
import { runCase } from "../_runner/run-case.js";
import { assertFileExists } from "../_runner/matchers.js";

const caseDir = getDirname(import.meta.url);

describe("61-legacy-viz-compatibility (mock)", () => {
  it("old viz/ directories and files are still accessible in single-file mode", async () => {
    const result = await runCase(caseDir, { forceMode: "mock" });

    const userDir = path.join(result.dataDir, result.userId);

    // get_node is a silent tool (no tool_call_end event), so we verify
    // the AI text mentions the page content (implies get_node succeeded)
    const fullText = result.steps[0].aiText;
    assert.ok(fullText.includes("折射"), `AI text should mention 折射, got: "${fullText}"`);

    // Old viz file still exists (not deleted by new architecture)
    await assertFileExists(userDir, "nodes/physics-refraction/viz/viz-1.html");
  });
});
