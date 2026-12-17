import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { getDirname } from "../_runner/path-helpers.js";
import fse from "fs-extra";
import { runCase } from "../_runner/run-case.js";
import {
  assertHasToolCall,
  assertJsonFileFields,
  assertHtmlFileContains,
  assertNoSubdirectory,
  assertCaseExpected,
} from "../_runner/matchers.js";

const caseDir = getDirname(import.meta.url);

describe("57-single-file-intro-generation (mock)", () => {
  it("generates intro page with create_node + edit_html flow (no generate_viz)", async () => {
    const result = await runCase(caseDir, { forceMode: "mock" });

    const events = result.steps[0].sseEvents;
    const userDir = path.join(result.dataDir, result.userId);

    // 1. Tool call sequence: plan_intro_page → create_node → edit_html × 2
    assertHasToolCall(events, "plan_intro_page", "success");
    assertHasToolCall(events, "create_node", "success");
    assertHasToolCall(events, "edit_html", "success");

    // 2. Node type is page:intro
    await assertJsonFileFields(userDir, "nodes/physics-light-rectilinear/node.json", {
      node_type: "page:intro",
    });

    // 3. HTML file contains scoped CSS and IIFE-wrapped JS
    await assertHtmlFileContains(userDir, "nodes/physics-light-rectilinear/physics-light-rectilinear-intro.html", [
      "<h1>光的直线传播</h1>",
      "animation-container",
      "#anim-light-source",
      "#anim-light-ray",
      "(function()",
      "})();",
    ]);

    // 4. No viz/ subdirectory
    await assertNoSubdirectory(userDir, "nodes/physics-light-rectilinear", "viz");

    // 5. Auto-evaluate expected from case.json
    const caseDef = await fse.readJson(path.join(caseDir, "case.json"));
    await assertCaseExpected(userDir, events, caseDef.expected);
  });
});
