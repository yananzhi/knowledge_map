/**
 * 91-route-learning-negative-real.test.ts — M13 R5 选路负样本（learning）真机验收。
 *
 * M13 的 html-authoring manifest 明写反重叠：「系统学一个主题（要计划、要摸底、要分步）不要用，
 * 那是 learning」。本用例锁这条边界：
 *   用户说「系统学一下三角函数，帮我做个学习计划」（明确的系统学习意图）
 *   ⇒ 必须激活 learning，且**不得**激活 html-authoring。
 *
 * 断言口径（模糊，禁固定工具序列）：
 *   ① activate_skill(args.skill === "learning") 出现过；
 *   ② activate_skill 的 args.skill 里**没有** "html-authoring"（本轮的核心负样本）；
 *   ③ 全局单 done。
 * batch 是否被激活只记 INFO：纯规划请求未点明要页面，learning→batch 的桥接与否不作判据
 * （照 l1-learning-trigger-real.test.ts 的口径）。
 *
 * 录制/回放：runRealCase 默认 mixed-cache-test；only-cached 无录制时框架抛 SkipCaseError ⇒ t.skip。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runRealCaseAndSaveOnPass, SkipCaseError } from "./_helpers.js";
import type { RealMode } from "./_helpers.js";
import type { SSEEvent } from "../agents/agent-flow.js";
import type { CaseResult } from "../test-cases/_runner/run-case.js";

const CASE_ID = "91-route-learning-negative";

/** activate_skill 的 args.skill 列表（读 tool_call_start 透传的 args）。 */
function activatedSkills(events: readonly SSEEvent[]): string[] {
  const skills: string[] = [];
  for (const e of events) {
    if (e.type !== "tool_call_start" || e.tool_name !== "activate_skill") continue;
    const skill = (e.args as { skill?: unknown } | undefined)?.skill;
    if (typeof skill === "string") skills.push(skill);
  }
  return skills;
}

/** SSE 上出现过的工具名（仅 non-silent 工具，诊断用）。 */
function startedToolNames(events: readonly SSEEvent[]): string[] {
  return events.filter((e) => e.type === "tool_call_start").map((e) => String(e.tool_name));
}

describe("91-route-learning-negative (real)", () => {
  it(
    "real: 「系统学三角函数，做个学习计划」→ 激活 learning，不激活 html-authoring",
    { timeout: 900_000 },
    async (t) => {
      const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;

      try {
        await runRealCaseAndSaveOnPass(CASE_ID, { realMode }, async (result) => {

        const step = result.steps[0];
        const skills = activatedSkills(step.sseEvents);
        const tools = startedToolNames(step.sseEvents);
        console.log(`[91] (${realMode}) tools: ${tools.join(" → ") || "(无工具)"}`);
        console.log(`[91] activated skills: ${skills.join(",") || "(无)"}`);
        console.log(`[91] assistant text tail: ${step.aiText.slice(-200)}`);
        if (skills.includes("batch")) {
          console.log("[91] INFO（不作判据）：learning→batch 桥接被激活（纯规划请求未要页）");
        }

        // ① 选路：必须激活 learning
        assert.ok(
          skills.includes("learning"),
          `M13 R5：「系统学一个主题」应激活 learning，实际激活: ${skills.join(",") || "(无)"}`,
        );

        // ② 核心负样本：不得激活 html-authoring（M13 反重叠约定）
        assert.ok(
          !skills.includes("html-authoring"),
          `M13 R5：「系统学一个主题」是 learning 的活，不得激活 html-authoring，实际激活: ${skills.join(",")}`,
        );

        // ③ 形状：全局单 done
        assert.equal(
          step.sseEvents.filter((e) => e.type === "done").length,
          1,
          "M13 R5：同一 turn 全局只有 1 个 done",
        );
        });
      } catch (err) {
        if (err instanceof SkipCaseError) {
          t.skip(err.message);
          return;
        }
        throw err;
      }
    },
  );
});
