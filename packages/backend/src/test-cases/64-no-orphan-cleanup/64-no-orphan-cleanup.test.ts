import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { getDirname } from "../_runner/path-helpers.js";
import { runCase } from "../_runner/run-case.js";
import { assertHasToolCall, assertNoSubdirectory } from "../_runner/matchers.js";

const caseDir = getDirname(import.meta.url);

describe("64-no-orphan-cleanup (mock)", () => {
  it("no viz/ subdirectory created in single-file mode", async () => {
    const result = await runCase(caseDir, { forceMode: "mock" });

    const events = result.steps[0].sseEvents;
    const userDir = path.join(result.dataDir, result.userId);

    // 1. Tools succeed
    assertHasToolCall(events, "create_node", "success");
    assertHasToolCall(events, "edit_html", "success");

    // 2. No viz/ subdirectory
    await assertNoSubdirectory(userDir, "nodes/physics-refraction", "viz");
  });
});
