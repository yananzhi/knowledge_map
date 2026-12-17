import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { runRealCaseAndSaveOnPass, getUserDir } from "./_helpers.js";
import { SkipCaseError, type RealMode } from "./_helpers.js";
import { startAskAutoAnswer } from "../test-cases/_runner/ask-answer-harness.js";
import { findEvent } from "../agents/sse-helpers.js";

describe("ask-user-choice (real)", () => {
  it("real: 歧义学科请求 → LLM 调 ask_user → 应答后建节点", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    const caseId = "ask-user-choice";
    const dataDir = path.join(process.cwd(), "data-test", caseId);
    const userId = `case-${caseId}`;
    // 自动应答：优先含“数学”的选项，否则首选项。记录所选以便断言落盘位置。
    let chosen = "";
    const auto = startAskAutoAnswer(dataDir, userId, (ask) => {
      chosen = ask.options.find((o) => o.includes("数学")) ?? ask.options[0] ?? "";
      return { selected_options: chosen ? [chosen] : [], free_text: "" };
    });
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

      // 2. 应答器确实答过（非超时续跑）
      assert.ok(auto.answered.length >= 1, "应答器应至少回答一次");

      // 3. 同 turn 续跑至 done，且在所选学科下建了新节点
      const doneEvent = findEvent(events, "done");
      assert.ok(doneEvent, "Should have done event");
      const userDir = getUserDir(result);
      const expectParent = chosen.includes("数学") ? "math" : chosen.includes("科学") ? "science" : null;
      if (expectParent) {
        const parent = await fse.readJson(path.join(userDir, "nodes", expectParent, "node.json"));
        assert.ok(
          (parent.children ?? []).length >= 1,
          `所选${chosen}对应 ${expectParent} 下应有新节点，children: ${JSON.stringify(parent.children)}`,
        );
      }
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
