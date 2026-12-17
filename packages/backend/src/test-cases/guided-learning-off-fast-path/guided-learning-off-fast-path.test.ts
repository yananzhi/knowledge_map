import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { runCase } from "../_runner/run-case.js";
import { assertHasToolCall, assertNoToolCalls, assertJsonFileFields, assertFileExists } from "../_runner/matchers.js";
import { findEvent, getFullText } from "../../agents/sse-helpers.js";
import { getDirname } from "../_runner/path-helpers.js";

const caseDir = getDirname(import.meta.url);

const LEARNING_TOOLS = [
  "decompose_learning_goal", "probe_concept_mastery", "assess_probe_answers",
  "create_learning_plan", "advance_learning_plan", "get_learning_plan", "list_learning_plans",
];

describe("guided-learning-off-fast-path (mock)", () => {
  it("开关关闭时直接 create_node，七学习工具不被调用", async () => {
    const result = await runCase(caseDir, { forceMode: "mock" });

    const events = result.steps[0].sseEvents;
    const userDir = path.join(result.dataDir, result.userId);

    // 1. 快速路径：直接 create_node 成功
    assertHasToolCall(events, "create_node", "success");

    // 2. 七学习工具全部不可用（未注册 → 无法被调用）
    assertNoToolCalls(events, LEARNING_TOOLS);

    // 3. 节点与页面已生成
    await assertJsonFileFields(userDir, "nodes/math-fraction/node.json", {
      id: "math-fraction",
      label: "分数",
      parent: "math",
      status: "unvisited",
    });
    await assertFileExists(userDir, "nodes/math-fraction/math-fraction.html");

    // 4. done 事件含 updated_nodes
    const doneEvent = findEvent(events, "done") as { updated_nodes?: string[] } | undefined;
    assert.ok(doneEvent?.updated_nodes?.includes("math-fraction"),
      `done updated_nodes should include math-fraction, got: ${JSON.stringify(doneEvent?.updated_nodes)}`);

    // 5. AI 文本提及分数
    const fullText = getFullText(events);
    assert.ok(fullText.includes("分数"), `AI text should mention 分数, got: "${fullText}"`);
  });
});
