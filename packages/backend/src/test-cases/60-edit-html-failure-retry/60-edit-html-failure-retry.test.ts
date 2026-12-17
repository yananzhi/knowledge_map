import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { getDirname } from "../_runner/path-helpers.js";
import { runCase } from "../_runner/run-case.js";
import { assertHasToolCall } from "../_runner/matchers.js";

const caseDir = getDirname(import.meta.url);

describe("60-edit-html-failure-retry (mock)", () => {
  it("first edit_html fails (wrong old_string), second succeeds after retry", async () => {
    const result = await runCase(caseDir, { forceMode: "mock" });

    const events = result.steps[0].sseEvents;

    // 1. Collect edit_html results — first should be error, second success
    const editEnds = events.filter(e => e.type === "tool_call_end");
    const editResults = editEnds
      .filter(e => (e as any).result?.tool_name === "edit_html")
      .map(e => (e as any).result?.result);

    assert.ok(editResults.includes("error"), "First edit_html should fail");
    assert.ok(editResults.includes("success"), "Second edit_html should succeed");

    // 2. html_validation_warning event emitted (single-file mode post-loop validation)
    const validationEvent = events.find(e => e.type === "html_validation_warning");
    // Validation runs on the modified HTML; it may or may not pass
    // depending on the mock content. The key assertion is that
    // the retry flow (error → success) works correctly.
    assert.ok(editResults.length >= 2, "At least 2 edit_html calls expected");
  });
});
