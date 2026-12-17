import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { runCase } from "../_runner/run-case.js";
import { startAskAutoAnswer } from "../_runner/ask-answer-harness.js";
import { assertHasToolCall } from "../_runner/matchers.js";
import { findEvent, getFullText } from "../../agents/sse-helpers.js";
import { getDirname } from "../_runner/path-helpers.js";

const caseDir = getDirname(import.meta.url);

describe("ask-user-quiz-no-timeout (mock)", () => {
  it("ask_user none 挂起 → 自动应答 → 同 turn 续跑（非超时）", async () => {
    const dataDir = path.join(process.cwd(), "data-test", "ask-user-quiz-no-timeout");
    const userId = "case-ask-user-quiz-no-timeout";
    const auto = startAskAutoAnswer(dataDir, userId, (ask) => ({
      selected_options: ask.options.includes("3/4") ? ["3/4"] : ask.options.slice(0, 1),
      free_text: "",
    }));
    let result;
    try {
      result = await runCase(caseDir, { forceMode: "mock" });
    } finally {
      auto.stop();
    }

    const events = result.steps[0].sseEvents;

    // 0. LLM 传了 timeout_mode=none（short 档下本断言即红：none 语义的端到端锁定）
    const askStart = events.find(
      (e) => e.type === "tool_call_start" && (e as unknown as { tool_name?: string }).tool_name === "ask_user",
    ) as unknown as { args?: { timeout_mode?: string } } | undefined;
    assert.equal(askStart?.args?.timeout_mode, "none");

    // 1. ask_user 被调用且成功（含用户回答回显，非超时续跑）
    assertHasToolCall(events, "ask_user", "success");
    const askEnd = events.find(
      (e) => e.type === "tool_call_end" && (e as unknown as { result?: { tool_name?: string } }).result?.tool_name === "ask_user",
    ) as unknown as { result?: { display?: string } } | undefined;
    assert.ok(askEnd?.result?.display?.includes("3/4"), `ask 回显应含所选 3/4，got: ${askEnd?.result?.display}`);
    assert.ok(!askEnd?.result?.display?.includes("超时"), `none 档不应走超时分支，got: ${askEnd?.result?.display}`);

    // 2. 同一 turn 内 done 收尾
    const doneEvent = findEvent(events, "done");
    assert.ok(doneEvent, "Should have done event");

    // 3. AI 收尾文本到达
    const fullText = getFullText(events);
    assert.ok(fullText.includes("3/4"), `AI text should mention 3/4，got: "${fullText}"`);

    // 4. harness 确实应答过一次（非超时续跑）
    assert.equal(auto.answered.length, 1, `应答器应恰好回答一次，got: ${auto.answered.length}`);
  });
});
