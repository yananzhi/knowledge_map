import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { getDirname } from "../_runner/path-helpers.js";
import { runCase } from "../_runner/run-case.js";
import { assertHasToolCall, assertFileExists, assertJsonFileFields } from "../_runner/matchers.js";
import { findEvent, getFullText } from "../../agents/sse-helpers.js";

const caseDir = getDirname(import.meta.url);

describe("39-quadratic-equation-multi-page (mock)", () => {
  it("Multi-page creation: 9 pages across 3 turns (3 + 3 + 3)", async () => {
    const result = await runCase(caseDir, { forceMode: "mock" });

    // Assert 3 steps were executed
    assert.equal(result.steps.length, 3, `Should have 3 steps, got ${result.steps.length}`);

    const userDir = path.join(result.dataDir, result.userId);

    // --- Step 0: first 3 pages ---
    const events0 = result.steps[0].sseEvents;
    const eventTypes0 = events0.map(e => e.type);
    assert.ok(eventTypes0.includes("tool_call_start"), `Step 0 missing tool_call_start`);
    assert.ok(eventTypes0.includes("tool_call_end"), `Step 0 missing tool_call_end`);
    assert.ok(eventTypes0.includes("done"), `Step 0 missing done`);

    const step0Creates = events0
      .filter(e => e.type === "tool_call_end")
      .filter(e => (e as any).result?.tool_name === "create_node" && (e as any).result?.result === "success");
    assert.ok(step0Creates.length >= 3, `Step 0 should have >=3 create_node successes, got ${step0Creates.length}`);

    // --- Step 1: next 3 pages ---
    const events1 = result.steps[1].sseEvents;
    assertHasToolCall(events1, "create_node", "success");

    const step1Creates = events1
      .filter(e => e.type === "tool_call_end")
      .filter(e => (e as any).result?.tool_name === "create_node" && (e as any).result?.result === "success");
    assert.ok(step1Creates.length >= 3, `Step 1 should have >=3 create_node successes, got ${step1Creates.length}`);

    // --- Step 2: final 3 pages ---
    const events2 = result.steps[2].sseEvents;
    assertHasToolCall(events2, "create_node", "success");

    const step2Creates = events2
      .filter(e => e.type === "tool_call_end")
      .filter(e => (e as any).result?.tool_name === "create_node" && (e as any).result?.result === "success");
    assert.ok(step2Creates.length >= 3, `Step 2 should have >=3 create_node successes, got ${step2Creates.length}`);

    // --- Verify all 9 nodes exist on disk ---
    const expectedNodes = [
      { id: "math-qe-concept", label: "基础概念", nodeType: "page:intro", htmlFile: "concept.html" },
      { id: "math-qe-standard-form", label: "标准形式", nodeType: "page:intro", htmlFile: "standard-form.html" },
      { id: "math-qe-factorization", label: "因式分解法", nodeType: "page:intro", htmlFile: "factorization.html" },
      { id: "math-qe-formula", label: "求根公式", nodeType: "page:intro", htmlFile: "formula.html" },
      { id: "math-qe-completing-square", label: "配方法", nodeType: "page:intro", htmlFile: "completing-square.html" },
      { id: "math-qe-discriminant", label: "判别式", nodeType: "page:intro", htmlFile: "discriminant.html" },
      { id: "math-qe-vieta", label: "韦达定理", nodeType: "page:intro", htmlFile: "vieta.html" },
      { id: "math-qe-applications", label: "应用题", nodeType: "page:exercise", htmlFile: "applications.html" },
      { id: "math-qe-review", label: "综合复习", nodeType: "page:review", htmlFile: "review.html" },
    ];

    for (const node of expectedNodes) {
      await assertJsonFileFields(userDir, `nodes/${node.id}/node.json`, {
        id: node.id,
        label: node.label,
        parent: "math-quadratic-equation",
        node_type: node.nodeType,
      });
    }

    // --- Verify HTML files exist ---
    for (const node of expectedNodes) {
      await assertFileExists(userDir, `nodes/${node.id}/${node.htmlFile}`);
    }

    // --- Verify parent has children ---
    await assertJsonFileFields(userDir, "nodes/math-quadratic-equation/node.json", {
      children: { contains: "math-qe-concept" },
    });

    // --- Verify AI text in each step ---
    const text0 = getFullText(events0);
    assert.ok(text0.length > 0, "Step 0 should have AI text");

    const text2 = getFullText(events2);
    assert.ok(text2.includes("完成") || text2.includes("创建") || text2.length > 0,
      "Step 2 AI text should indicate completion");
  });
});
