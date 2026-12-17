import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { getDirname } from "../_runner/path-helpers.js";
import { runCase } from "../_runner/run-case.js";
import { assertHasToolCall, assertHtmlFileContains, assertHtmlFileNotContains } from "../_runner/matchers.js";

const caseDir = getDirname(import.meta.url);

describe("62-div-fullscreen-api (mock)", () => {
  it("single-file mode uses div Fullscreen API (goFullscreen), no iframes", async () => {
    const result = await runCase(caseDir, { forceMode: "mock" });

    const events = result.steps[0].sseEvents;
    const userDir = path.join(result.dataDir, result.userId);

    // 1. create_node + edit_html succeed
    assertHasToolCall(events, "create_node", "success");
    assertHasToolCall(events, "edit_html", "success");

    // 2. HTML has goFullscreen function
    await assertHtmlFileContains(userDir, "nodes/physics-light-rectilinear/physics-light-rectilinear-intro.html", [
      "goFullscreen",
      "animation-container",
    ]);

    // 3. HTML does NOT contain iframes
    await assertHtmlFileNotContains(userDir, "nodes/physics-light-rectilinear/physics-light-rectilinear-intro.html", [
      "<iframe",
    ]);
  });
});
