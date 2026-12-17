import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { runCase } from "../_runner/run-case.js";
import { assertHasToolCall, assertFileExists, assertJsonFileFields } from "../_runner/matchers.js";
import { findEvent, getFullText } from "../../agents/sse-helpers.js";
import { getDirname } from "../_runner/path-helpers.js";

const caseDir = getDirname(import.meta.url);

describe("02-create-fraction-node (mock)", () => {
  it("Agent creates fraction node with intro HTML", async () => {
    const result = await runCase(caseDir, { forceMode: "mock" });

    const events = result.steps[0].sseEvents;
    const userDir = path.join(result.dataDir, result.userId);

    // 1. SSE events contain tool_call_start, tool_call_end, done
    const eventTypes = events.map(e => e.type);
    assert.ok(eventTypes.includes("tool_call_start"), `Missing tool_call_start in ${eventTypes}`);
    assert.ok(eventTypes.includes("tool_call_end"), `Missing tool_call_end in ${eventTypes}`);
    assert.ok(eventTypes.includes("done"), `Missing done in ${eventTypes}`);

    // 2. create_node tool call succeeded
    assertHasToolCall(events, "create_node", "success");

    // 3. Node file created with correct fields
    await assertJsonFileFields(userDir, "nodes/math-fraction/node.json", {
      id: "math-fraction",
      label: "分数",
      parent: "math",
      status: "unvisited",
      children: "*empty",
    });

    // 4. HTML file exists
    await assertFileExists(userDir, "nodes/math-fraction/math-fraction.html");

    // 5. mastery.json exists
    await assertFileExists(userDir, "nodes/math-fraction/mastery.json");

    // 6. Parent node updated
    await assertJsonFileFields(userDir, "nodes/math/node.json", {
      children: { contains: "math-fraction" },
      status: "unvisited",
    });

    // 7. Done event has updated_nodes
    const doneEvent = findEvent(events, "done") as any;
    assert.ok(doneEvent?.updated_nodes?.includes("math-fraction"),
      `done event updated_nodes should include math-fraction, got: ${JSON.stringify(doneEvent?.updated_nodes)}`);

    // 8. AI text mentions 分数
    const fullText = getFullText(events);
    assert.ok(fullText.includes("分数"), `AI text should mention 分数, got: "${fullText}"`);

    // 9. Data persisted in fixed directory
    assert.ok(result.dataDir.includes("data-test"), `Data dir should be under data-test, got: ${result.dataDir}`);
    assert.ok(result.userId.startsWith("case-"), `userId should be semantic case-*, got: ${result.userId}`);

    // 10. run-result.json written
    const runResultPath = path.join(result.dataDir, "run-result.json");
    assert.ok(await fse.pathExists(runResultPath), "run-result.json should exist");
    const snapshot = await fse.readJson(runResultPath);
    assert.equal(snapshot.case_id, "02-create-fraction-node");
    assert.equal(snapshot.mode, "mock");
  });
});
