import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { getDirname } from "../_runner/path-helpers.js";
import { runCase } from "../_runner/run-case.js";
import { assertHasToolCall, assertHtmlFileContains, assertJsonFileFields } from "../_runner/matchers.js";
import { findEvent } from "../../agents/sse-helpers.js";
import { pinCompatConcurrencyMode } from "../../_test-compat-mode.js";

pinCompatConcurrencyMode();

const caseDir = getDirname(import.meta.url);

describe("54-create-intro-page-upsert (mock)", () => {
  it("update_node with node_type=page:intro upserts existing node instead of erroring", async () => {
    const result = await runCase(caseDir, { forceMode: "mock" });

    const events = result.steps[0].sseEvents;
    const userDir = path.join(result.dataDir, result.userId);

    // 1. plan_intro_page succeeded
    assertHasToolCall(events, "plan_intro_page", "success");

    // 2. update_node succeeded (node_type updated to page:intro)
    assertHasToolCall(events, "update_node", "success");

    // 3. Node updated to page:intro type
    await assertJsonFileFields(userDir, "nodes/physics-refraction/node.json", {
      node_type: "page:intro",
    });

    // 4. Main HTML file contains animation-container and title
    await assertHtmlFileContains(userDir, "nodes/physics-refraction/physics-refraction.html", [
      "animation-container",
      "光的折射",
    ]);

    // 5. Done event includes updated node
    const doneEvent = findEvent(events, "done") as any;
    assert.ok(doneEvent?.updated_nodes?.includes("physics-refraction"),
      `done event should include physics-refraction`);
  });
});
