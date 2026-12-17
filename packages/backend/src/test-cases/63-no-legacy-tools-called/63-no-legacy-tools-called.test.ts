import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { getDirname } from "../_runner/path-helpers.js";
import { runCase } from "../_runner/run-case.js";
import { assertHasToolCall, assertNoToolCalls } from "../_runner/matchers.js";

const caseDir = getDirname(import.meta.url);

describe("63-no-legacy-tools-called (mock)", () => {
  it("generate_viz and create_intro_page are not called in single-file mode", async () => {
    const result = await runCase(caseDir, { forceMode: "mock" });

    const events = result.steps[0].sseEvents;

    // 1. New flow tools are called
    assertHasToolCall(events, "plan_intro_page", "success");
    assertHasToolCall(events, "create_node", "success");
    assertHasToolCall(events, "edit_html", "success");

    // 2. Legacy tools are NOT called
    assertNoToolCalls(events, ["generate_viz", "create_intro_page"]);
  });
});
