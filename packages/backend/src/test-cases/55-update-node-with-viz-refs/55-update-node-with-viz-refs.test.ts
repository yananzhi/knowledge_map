import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { getDirname } from "../_runner/path-helpers.js";
import { runCase } from "../_runner/run-case.js";
import { assertHasToolCall, assertHtmlFileContains } from "../_runner/matchers.js";
import { findEvent } from "../../agents/sse-helpers.js";
import { pinCompatConcurrencyMode } from "../../_test-compat-mode.js";

pinCompatConcurrencyMode();

const caseDir = getDirname(import.meta.url);

describe("55-update-node-with-viz-refs (mock)", () => {
  it("update_node with viz_refs embeds iframes instead of empty animation-container", async () => {
    const result = await runCase(caseDir, { forceMode: "mock" });

    const events = result.steps[0].sseEvents;
    const userDir = path.join(result.dataDir, result.userId);

    // 1. update_node succeeded
    assertHasToolCall(events, "update_node", "success");

    // 2. HTML file contains iframe with fullscreen support
    await assertHtmlFileContains(userDir, "nodes/math-fraction/math-fraction.html", [
      "<iframe",
      "viz-iframe",
      "allow-fullscreen",
      "fullscreen-btn",
    ]);

    // 3. Done event includes updated node
    const doneEvent = findEvent(events, "done") as any;
    assert.ok(doneEvent?.updated_nodes?.includes("math-fraction"),
      `done event should include math-fraction`);
  });
});
