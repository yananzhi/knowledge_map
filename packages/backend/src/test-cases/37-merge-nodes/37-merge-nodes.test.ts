import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { getDirname } from "../_runner/path-helpers.js";
import { runCase } from "../_runner/run-case.js";
import { assertHasToolCall, assertJsonFileFields } from "../_runner/matchers.js";
import { findEvent, getFullText } from "../../agents/sse-helpers.js";

const caseDir = getDirname(import.meta.url);

describe("37-merge-nodes (mock)", () => {
  it("Merge sibling nodes → merged node with combined children", async () => {
    const result = await runCase(caseDir, { forceMode: "mock" });

    const events = result.steps[0].sseEvents;
    const userDir = path.join(result.dataDir, result.userId);

    // 1. SSE events include tool_call and done
    const eventTypes = events.map(e => e.type);
    assert.ok(eventTypes.includes("tool_call_start"), `Missing tool_call_start in ${eventTypes}`);
    assert.ok(eventTypes.includes("tool_call_end"), `Missing tool_call_end in ${eventTypes}`);
    assert.ok(eventTypes.includes("done"), `Missing done in ${eventTypes}`);

    // 2. merge_nodes tool call succeeded
    assertHasToolCall(events, "merge_nodes", "success");

    // 3. Merged node (math-fraction-ops) created with correct fields
    await assertJsonFileFields(userDir, "nodes/math-fraction-ops/node.json", {
      id: "math-fraction-ops",
      label: "分数加减运算",
      parent: "math-fraction",
      node_type: "knowledge",
    });

    // 4. Parent node updated with merged child
    await assertJsonFileFields(userDir, "nodes/math-fraction/node.json", {
      children: { contains: "math-fraction-ops" },
    });

    // 5. Done event has updated_nodes
    const doneEvent = findEvent(events, "done") as any;
    assert.ok(doneEvent?.updated_nodes?.includes("math-fraction-ops"),
      `done event updated_nodes should include math-fraction-ops, got: ${JSON.stringify(doneEvent?.updated_nodes)}`);

    // 6. AI text mentions merge
    const fullText = getFullText(events);
    assert.ok(fullText.includes("合并") || fullText.includes("加减"),
      `AI text should mention 合并 or 加减, got: "${fullText}"`);
  });
});
