import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { runCase } from "../_runner/run-case.js";
import { startAskAutoAnswer } from "../_runner/ask-answer-harness.js";
import { assertHasToolCall, assertJsonFileFields } from "../_runner/matchers.js";
import { findEvent, getFullText } from "../../agents/sse-helpers.js";
import { getDirname } from "../_runner/path-helpers.js";

const caseDir = getDirname(import.meta.url);

describe("ask-user-choice (mock)", () => {
  it("ask_user 挂起 → 自动应答 → 同 turn 续跑 create_node", async () => {
    const dataDir = path.join(process.cwd(), "data-test", "ask-user-choice");
    const userId = "case-ask-user-choice";
    const auto = startAskAutoAnswer(dataDir, userId, (ask) => ({
      selected_options: ask.options.includes("数学") ? ["数学"] : ask.options.slice(0, 1),
      free_text: "",
    }));
    let result;
    try {
      result = await runCase(caseDir, { forceMode: "mock" });
    } finally {
      auto.stop();
    }

    const events = result.steps[0].sseEvents;
    const eventTypes = events.map((e) => e.type);

    // 1. ask_user 被调用且成功（含用户回答回显）
    assertHasToolCall(events, "ask_user", "success");
    const askEnd = events.find(
      (e) => e.type === "tool_call_end" && (e as unknown as { result?: { tool_name?: string } }).result?.tool_name === "ask_user",
    ) as unknown as { result?: { display?: string } } | undefined;
    assert.ok(askEnd?.result?.display?.includes("数学"), `ask 回显应含所选 数学，got: ${askEnd?.result?.display}`);

    // 2. 同一 turn 内续跑：ask_user end 在前，create_node start 在后，done 收尾
    assertHasToolCall(events, "create_node", "success");
    assert.ok(eventTypes.includes("tool_call_start") && eventTypes.includes("done"));
    const doneEvent = findEvent(events, "done");
    assert.ok(doneEvent, "Should have done event");

    // ask 的 end 必须早于最后一个 end（即 create_node 的 end）——串行同 turn
    const endIndices = events
      .map((e, i) => ({ e, i }))
      .filter(({ e }) => e.type === "tool_call_end")
      .map(({ i }) => i);
    assert.ok(endIndices.length >= 2, `同一 turn 应至少有两个工具 end，got: ${endIndices.length}`);
    assert.ok(endIndices[0] < endIndices[endIndices.length - 1]);

    // 3. 节点真实落盘
    const userDir = path.join(result.dataDir, result.userId);
    await assertJsonFileFields(userDir, "nodes/math-probability/node.json", {
      id: "math-probability",
      parent: "math",
    });

    // 4. AI 收尾文本到达（续跑后 LLM 正常输出）
    const fullText = getFullText(events);
    assert.ok(fullText.includes("概率"), `AI text should mention 概率，got: "${fullText}"`);

    // 5. harness 确实应答过一次（非超时续跑）
    assert.equal(auto.answered.length, 1, `应答器应恰好回答一次，got: ${auto.answered.length}`);
  });
});
