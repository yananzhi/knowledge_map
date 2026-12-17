import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { getDirname } from "../_runner/path-helpers.js";
import fse from "fs-extra";
import { runCase } from "../_runner/run-case.js";
import { assertFileExists, assertJsonFileFields } from "../_runner/matchers.js";
import { findEvent, getFullText } from "../../agents/sse-helpers.js";

const caseDir = getDirname(import.meta.url);

describe("41-max-tokens-truncation (mock)", () => {
  it("max_tokens truncation: malformed tool call → LLM self-corrects", async () => {
    const result = await runCase(caseDir, { forceMode: "mock" });

    assert.equal(result.steps.length, 1, `Should have 1 step, got ${result.steps.length}`);

    const userDir = path.join(result.dataDir, result.userId);
    const events = result.steps[0].sseEvents;
    const eventTypes = events.map(e => e.type);

    // Should have tool calls (at least the successful one)
    assert.ok(eventTypes.includes("tool_call_start"), `Missing tool_call_start`);
    assert.ok(eventTypes.includes("tool_call_end"), `Missing tool_call_end`);
    assert.ok(eventTypes.includes("done"), `Missing done`);

    // The successful create_node should exist
    const createNodeEnds = events
      .filter(e => e.type === "tool_call_end")
      .filter(e => (e as any).result?.tool_name === "create_node");
    const successCalls = createNodeEnds.filter(e => (e as any).result?.result === "success");
    assert.ok(successCalls.length >= 1, `Should have at least 1 successful create_node, got ${successCalls.length}`);

    // Should have at least one error tool_call_end with output_truncated reason
    const errorCalls = createNodeEnds.filter(e =>
      (e as any).result?.result === "error" &&
      (e as any).result?.rejection_reason === "output_truncated"
    );
    assert.ok(errorCalls.length >= 1, `Should have at least 1 error tool_call_end with output_truncated, got ${errorCalls.length}`);

    // Verify node exists on disk
    await assertJsonFileFields(userDir, "nodes/en-four-a-unit-one-intro/node.json", {
      id: "en-four-a-unit-one-intro",
      label: "Unit 1 详细教程",
      parent: "en-four-a-unit-one",
      node_type: "page:intro",
    });

    // Verify HTML file exists
    await assertFileExists(userDir, "nodes/en-four-a-unit-one-intro/unit-one-intro.html");

    // Verify parent updated
    await assertJsonFileFields(userDir, "nodes/en-four-a-unit-one/node.json", {
      children: { contains: "en-four-a-unit-one-intro" },
    });

    // Verify AI text mentions truncation or max_tokens
    const text = getFullText(events);
    assert.ok(text.length > 0, "Should have AI text response");
    const mentionsTruncation = text.includes("截断") || text.includes("max_tokens") || text.includes("精简");
    assert.ok(mentionsTruncation, `AI text should mention truncation or max_tokens, got: "${text}"`);
  });
});
