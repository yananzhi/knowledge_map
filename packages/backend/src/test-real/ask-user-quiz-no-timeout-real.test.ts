import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { runRealCaseAndSaveOnPass } from "./_helpers.js";
import { SkipCaseError, type RealMode } from "./_helpers.js";
import { startAskAutoAnswer } from "../test-cases/_runner/ask-answer-harness.js";
import { findEvent } from "../agents/sse-helpers.js";

describe("ask-user-quiz-no-timeout (real)", () => {
  it("real: 一道一做别催 → LLM 调 ask_user 且 timeout_mode=none → 应答后续跑", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    const caseId = "ask-user-quiz-no-timeout";
    const dataDir = path.join(process.cwd(), "data-test", caseId);
    const userId = `case-${caseId}`;
    // 自动应答：选首选项（只为验证不断链；对错不重要）。
    const auto = startAskAutoAnswer(dataDir, userId, (ask) => ({
      selected_options: ask.options.slice(0, 1),
      free_text: "",
    }));
    try {
      await runRealCaseAndSaveOnPass(caseId, { realMode }, async (result) => {
      const events = result.steps[0].sseEvents;
      const eventTypes = events.map((e) => e.type);

      // 1. LLM 真实走了 ask_user（模糊断言：工具名序列含 ask_user）
      const started = events.filter(
        (e) =>
          e.type === "tool_call_start" &&
          (e as unknown as { tool_name?: string }).tool_name === "ask_user",
      );
      assert.ok(started.length >= 1, `真实 LLM 应调用 ask_user，事件序列: ${eventTypes.join(",")}`);

      // 2. LLM 自主确认了超时语义：考题一道一做应选 none（永不超时）
      const firstArgs = (started[0] as unknown as { args?: { timeout_mode?: string } }).args;
      assert.equal(
        firstArgs?.timeout_mode,
        "none",
        `考题场景 LLM 应选 timeout_mode=none，got: ${JSON.stringify(firstArgs)}`,
      );

      // 3. 应答器确实答过（非超时续跑）且 turn 正常 done
      assert.ok(auto.answered.length >= 1, "应答器应至少回答一次");
      assert.ok(findEvent(events, "done"), "Should have done event");
      });
    } catch (err) {
      if (err instanceof SkipCaseError) {
        t.skip(err.message);
        return;
      }
      throw err;
    } finally {
      auto.stop();
    }
  });
});
