import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { getDirname } from "../_runner/path-helpers.js";
import { runCase } from "../_runner/run-case.js";
import { assertHasToolCall, assertJsonFileFields } from "../_runner/matchers.js";
import { findEvent, getFullText } from "../../agents/sse-helpers.js";

const caseDir = getDirname(import.meta.url);

describe("38-intermediate-node (mock)", () => {
  it("Add intermediate nodes → children grouped under new parents", async () => {
    const result = await runCase(caseDir, { forceMode: "mock" });

    const events = result.steps[0].sseEvents;
    const userDir = path.join(result.dataDir, result.userId);

    // 1. SSE events include two tool_call rounds and done
    const eventTypes = events.map(e => e.type);
    assert.ok(eventTypes.includes("tool_call_start"), `Missing tool_call_start in ${eventTypes}`);
    assert.ok(eventTypes.includes("tool_call_end"), `Missing tool_call_end in ${eventTypes}`);
    assert.ok(eventTypes.includes("done"), `Missing done in ${eventTypes}`);

    // 2. Two add_intermediate_node tool calls succeeded
    const toolEnds = events.filter(e => e.type === "tool_call_end") as any[];
    const intermediateCalls = toolEnds.filter(e => e.result?.tool_name === "add_intermediate_node");
    assert.ok(intermediateCalls.length >= 2,
      `Expected at least 2 add_intermediate_node calls, got ${intermediateCalls.length}`);
    for (const call of intermediateCalls) {
      assert.equal(call.result.result, "success",
        `add_intermediate_node should succeed, got: ${call.result.result}`);
    }

    // 3. First intermediate node (math-fraction-add-sub) created
    await assertJsonFileFields(userDir, "nodes/math-fraction-add-sub/node.json", {
      id: "math-fraction-add-sub",
      label: "分数加减",
      parent: "math-fraction",
      node_type: "knowledge",
      children: { contains: "math-fraction-add" },
    });

    // 4. Second intermediate node (math-fraction-mul-div) created
    await assertJsonFileFields(userDir, "nodes/math-fraction-mul-div/node.json", {
      id: "math-fraction-mul-div",
      label: "分数乘除",
      parent: "math-fraction",
      node_type: "knowledge",
      children: { contains: "math-fraction-mul" },
    });

    // 5. Child nodes reparented
    await assertJsonFileFields(userDir, "nodes/math-fraction-add/node.json", {
      parent: "math-fraction-add-sub",
    });
    await assertJsonFileFields(userDir, "nodes/math-fraction-mul/node.json", {
      parent: "math-fraction-mul-div",
    });

    // 6. Parent node children updated
    await assertJsonFileFields(userDir, "nodes/math-fraction/node.json", {
      children: { contains: "math-fraction-add-sub" },
    });

    // 7. Done event has updated_nodes
    const doneEvent = findEvent(events, "done") as any;
    assert.ok(doneEvent?.updated_nodes?.includes("math-fraction-add-sub"),
      `done event updated_nodes should include math-fraction-add-sub, got: ${JSON.stringify(doneEvent?.updated_nodes)}`);

    // 8. AI text mentions grouping
    const fullText = getFullText(events);
    assert.ok(fullText.includes("加减") || fullText.includes("乘除") || fullText.includes("分组"),
      `AI text should mention 加减/乘除/分组, got: "${fullText}"`);
  });
});
