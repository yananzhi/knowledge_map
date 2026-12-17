import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { getDirname } from "../_runner/path-helpers.js";
import { runCase } from "../_runner/run-case.js";
import { assertHasToolCall, assertFileExists, assertJsonFileFields } from "../_runner/matchers.js";
import { findEvent, getFullText } from "../../agents/sse-helpers.js";

const caseDir = getDirname(import.meta.url);

describe("35-node-type-page (mock)", () => {
  it("Agent creates page:exercise node under math-fraction", async () => {
    const result = await runCase(caseDir, { forceMode: "mock" });

    const events = result.steps[0].sseEvents;
    const userDir = path.join(result.dataDir, result.userId);

    // 1. SSE events: tool_call_start, tool_call_end, text, done
    const eventTypes = events.map(e => e.type);
    assert.ok(eventTypes.includes("tool_call_start"), `Missing tool_call_start in ${eventTypes}`);
    assert.ok(eventTypes.includes("tool_call_end"), `Missing tool_call_end in ${eventTypes}`);
    assert.ok(eventTypes.includes("done"), `Missing done in ${eventTypes}`);

    // 2. create_node tool call succeeded
    assertHasToolCall(events, "create_node", "success");

    // 3. Exercise node created with page:exercise type
    await assertJsonFileFields(userDir, "nodes/math-fraction-exercise/node.json", {
      id: "math-fraction-exercise",
      label: "分数加减练习",
      parent: "math-fraction",
      status: "unvisited",
      node_type: "page:exercise",
    });

    // 4. Exercise HTML file exists
    await assertFileExists(userDir, "nodes/math-fraction-exercise/math-fraction-exercise.html");

    // 5. Parent node updated with exercise child
    await assertJsonFileFields(userDir, "nodes/math-fraction/node.json", {
      children: { contains: "math-fraction-exercise" },
    });

    // 6. Done event has updated_nodes
    const doneEvent = findEvent(events, "done") as any;
    assert.ok(doneEvent?.updated_nodes?.includes("math-fraction-exercise"),
      `done event updated_nodes should include math-fraction-exercise, got: ${JSON.stringify(doneEvent?.updated_nodes)}`);

    // 7. AI text mentions exercise
    const fullText = getFullText(events);
    assert.ok(fullText.includes("练习") || fullText.includes("分数"),
      `AI text should mention 练习 or 分数, got: "${fullText}"`);
  });
});
