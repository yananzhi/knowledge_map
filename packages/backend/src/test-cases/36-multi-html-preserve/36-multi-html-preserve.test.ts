import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { getDirname } from "../_runner/path-helpers.js";
import { runCase } from "../_runner/run-case.js";
import { assertHasToolCall, assertFileExists, assertJsonFileFields } from "../_runner/matchers.js";
import { findEvent, getFullText } from "../../agents/sse-helpers.js";
import { findPrimaryHtmlFile } from "../../services/map-service.js";
import { pinCompatConcurrencyMode } from "../../_test-compat-mode.js";

pinCompatConcurrencyMode();

const caseDir = getDirname(import.meta.url);

describe("36-multi-html-preserve (mock)", () => {
  it("Update HTML preserves old file → no dead links，且不抢走显示页面", async () => {
    const result = await runCase(caseDir, { forceMode: "mock" });

    const events = result.steps[0].sseEvents;
    const userDir = path.join(result.dataDir, result.userId);

    // 1. SSE events include tool_call and done
    const eventTypes = events.map(e => e.type);
    assert.ok(eventTypes.includes("tool_call_start"), `Missing tool_call_start in ${eventTypes}`);
    assert.ok(eventTypes.includes("tool_call_end"), `Missing tool_call_end in ${eventTypes}`);
    assert.ok(eventTypes.includes("done"), `Missing done in ${eventTypes}`);

    // 2. update_node tool call succeeded
    assertHasToolCall(events, "update_node", "success");

    // 3. Old HTML file still exists (no dead link)
    await assertFileExists(userDir, "nodes/math-fraction/fraction-intro.html");

    // 4. New HTML file exists
    await assertFileExists(userDir, "nodes/math-fraction/fraction-practice.html");

    // 5. node.json html_files contains old file
    await assertJsonFileFields(userDir, "nodes/math-fraction/node.json", {
      html_files: { contains: "fraction-intro.html" },
    });

    // 6. 绑定不变：显示页面仍是原来的 fraction-intro.html
    //    （派生规则是「{nodeId}.html 优先，否则字母序第一」，新名字若排序在前会静默换页）
    const nodeDir = path.join(userDir, "nodes", "math-fraction");
    assert.equal(
      await findPrimaryHtmlFile(nodeDir, "math-fraction"),
      "fraction-intro.html",
      "新增第二页不得改变用户看到的页面",
    );

    // 7. Done event has updated_nodes
    const doneEvent = findEvent(events, "done") as any;
    assert.ok(doneEvent?.updated_nodes?.includes("math-fraction"),
      `done event updated_nodes should include math-fraction, got: ${JSON.stringify(doneEvent?.updated_nodes)}`);

    // 8. AI text mentions exercise
    const fullText = getFullText(events);
    assert.ok(fullText.includes("练习") || fullText.includes("分数"),
      `AI text should mention 练习 or 分数, got: "${fullText}"`);
  });
});
