import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { runCase } from "../_runner/run-case.js";
import { assertHasToolCall, assertFileExists, assertJsonFileFields } from "../_runner/matchers.js";
import { getDirname } from "../_runner/path-helpers.js";

const caseDir = getDirname(import.meta.url);

describe("339-create-page-under-note (mock)", () => {
  it("Agent creates an HTML page under a selected page:note node", async () => {
    const result = await runCase(caseDir, { forceMode: "mock" });
    const events = result.steps[0].sseEvents;
    const userDir = path.join(result.dataDir, result.userId);

    assertHasToolCall(events, "create_node", "success");
    await assertJsonFileFields(userDir, "nodes/sr-michelson-morley-experiment/node.json", {
      id: "sr-michelson-morley-experiment",
      parent: "note-relativity-notes",
      node_type: "page:intro",
      status: "unvisited",
    });
    await assertJsonFileFields(userDir, "nodes/note-relativity-notes/node.json", {
      children: { contains: "sr-michelson-morley-experiment" },
    });
    await assertFileExists(userDir, "nodes/sr-michelson-morley-experiment/sr-michelson-morley-experiment.html");
  });
});