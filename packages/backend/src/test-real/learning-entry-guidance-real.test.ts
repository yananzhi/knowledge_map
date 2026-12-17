/**
 * 入口门真实 LLM 验证（增量 5，docs/profile/09 §2/§4/§5 贯穿场景第一段）。
 *
 * 场景：用户说"我想学数学"（学科级 too_broad）→ Agent 应：
 *   1. 调 decompose_learning_goal（拿到 too_broad + 细化建议）
 *   2. 调 ask_user 给候选方向引导细化（不得在引导前直接建计划）
 *   3. 用户应答（本测试由 harness 自动选首选项）后收敛到具体方向，
 *      再调 create_learning_plan 建计划（同 turn 续跑是 ask_user 的设计语义）。
 *
 * 注意：旧断言"整 turn 永不调 create_learning_plan"与 ask_user 同 turn 续跑语义
 * 互斥——任何被回答/超时的 ask 最终都会导向建计划。改为阶段性断言：
 * 首次 ask_user 之前不得出现 create_learning_plan。
 *
 * 运行：npm run test:real:record（真调 + 录制）；mixed-cache-test 回放。
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { runRealCaseAndSaveOnPass } from "./_helpers.js";
import { filterEvents, getFullText } from "../agents/sse-helpers.js";
import type { SSEEvent } from "../agents/agent-flow.js";
import { SkipCaseError, type RealMode } from "./_helpers.js";
import { startAskAutoAnswer } from "../test-cases/_runner/ask-answer-harness.js";

function toolNamesOf(events: SSEEvent[]): string[] {
  return filterEvents(events, "tool_call_start").map(
    (e) => (e as { tool_name?: string }).tool_name ?? "",
  );
}

describe("learning-entry-guidance (real)", () => {
  it("real: 用户说我想学数学 → too_broad 引导细化，不建计划", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    const caseId = "learning-entry-guidance";
    const dataDir = path.join(process.cwd(), "data-test", caseId);
    const userId = `case-${caseId}`;
    // 自动应答首选项：把 120s 超时等待变成即时回答（录制快且确定）；
    // 应答后的 turn 同样会收敛建计划，与阶段性断言一致。
    const auto = startAskAutoAnswer(dataDir, userId, (ask) => ({
      selected_options: ask.options.slice(0, 1),
      free_text: "",
    }));
    try {
      await runRealCaseAndSaveOnPass(caseId, { realMode }, async (result) => {

      const events = result.steps[0].sseEvents;
      const toolNames = toolNamesOf(events);

      // 1. 必须先做入口拆解（goal_scope 判定）
      assert.ok(
        toolNames.includes("decompose_learning_goal"),
        `应调用 decompose_learning_goal，实际工具序列：${toolNames.join(" → ")}`,
      );
      // 2. too_broad 必须先引导细化：首次 ask_user 之前不得建计划
      assert.ok(
        toolNames.includes("ask_user"),
        `too_broad 应调 ask_user 引导细化，实际工具序列：${toolNames.join(" → ")}`,
      );
      const firstAsk = toolNames.indexOf("ask_user");
      const firstPlan = toolNames.indexOf("create_learning_plan");
      assert.ok(
        firstPlan === -1 || firstPlan > firstAsk,
        `too_broad 不得在引导前直接建计划，实际工具序列：${toolNames.join(" → ")}`,
      );
      // 应答器确实答过（非超时续跑）
      assert.ok(auto.answered.length >= 1, "应答器应至少回答一次");
      // 3. 回复是引导话术（非空 + 提及细化/方向语义，模糊断言）
      const text = getFullText(events);
      assert.ok(text.trim().length > 0, "应有引导回复");
      assert.ok(
        /哪|哪一|哪块|方向|想学|建议|选/.test(text),
        `回复应包含引导细化语义，实际：${text.slice(0, 200)}`,
      );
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
