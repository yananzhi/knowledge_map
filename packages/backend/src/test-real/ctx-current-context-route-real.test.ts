import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runRealCaseAndSaveOnPass, SkipCaseError, type RealMode } from "./_helpers.js";

/**
 * 当前界面上下文（三槽）真实 LLM 路由验收：
 * · 当前考试与当前学习页面同时在上下文中 → 问考试只读考试 node_id + quiz.html，不碰页面；
 * · 问学习页面只读页面 node_id + time.html，不碰考试。
 * 验到：上下文块被模型读到并正确选择工具参数；不验：真机 UI 渲染（由前端组件/路由测试覆盖）。
 */
describe("ctx-current-context-route (real)", () => {
  it("real: current_context routes page vs exam tools correctly", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    // get_node / read_html_range 等只读工具是 silent 的（不进 SSE toolCalls），用 onToolExecuted 观察真实参数。
    const executed: Array<{ stepIndex: number; toolName: string; args: Record<string, unknown>; success: boolean; display?: string }> = [];
    try {
      await runRealCaseAndSaveOnPass(
        "ctx-current-context-route",
        {
          realMode,
          onToolExecuted: (info, meta) => {
            executed.push({
              stepIndex: meta.stepIndex,
              toolName: info.toolName,
              args: info.args,
              success: info.success,
              display: info.display,
            });
          },
        },
        async (result) => {
          assert.equal(result.steps.length, 2);
          const examCalls = executed.filter((c) => c.stepIndex === 0 && c.success);
          const pageCalls = executed.filter((c) => c.stepIndex === 1 && c.success);

          const examSide = examCalls.filter((c) => {
            const args = c.args ?? {};
            return args.node_id === "relativity-quiz" || args.nodeId === "relativity-quiz";
          });
          assert.ok(examSide.length > 0, `问答当前考试时应使用考试节点；实际工具调用: ${JSON.stringify(examCalls)}`);
          assert.ok(
            examCalls.every((c) => {
              const nid = c.args.node_id ?? c.args.nodeId;
              if (nid === undefined) return true;
              return nid === "relativity-quiz";
            }),
            `考试步骤不应误用当前学习页面节点: ${JSON.stringify(examCalls)}`,
          );
          const examAnswer = `${result.steps[0]!.aiText}\n${examCalls.map((c) => c.display ?? "").join("\n")}`;
          assert.ok(/Q1|Q2|2\s*道|两题|两个题|2 题/.test(examAnswer), `回答应包含考试题目信息，实际: ${examAnswer.slice(0, 400)}`);

          const pageSide = pageCalls.filter((c) => {
            const args = c.args ?? {};
            return args.node_id === "relativity-page" || args.nodeId === "relativity-page";
          });
          assert.ok(pageSide.length > 0, `问答当前学习页面时应使用页面节点；实际工具调用: ${JSON.stringify(pageCalls)}`);
          assert.ok(
            pageCalls.every((c) => {
              const nid = c.args.node_id ?? c.args.nodeId;
              if (nid === undefined) return true;
              return nid === "relativity-page";
            }),
            `学习页面步骤不应误用当前考试节点: ${JSON.stringify(pageCalls)}`,
          );
          const pageAnswer = `${result.steps[1]!.aiText}\n${pageCalls.map((c) => c.display ?? "").join("\n")}`;
          assert.ok(/时间膨胀|变慢|洛伦兹|时间/.test(pageAnswer), `回答应包含当前学习页面内容，实际: ${pageAnswer.slice(0, 400)}`);
        },
      );
    } catch (err) {
      if (err instanceof SkipCaseError) {
        t.skip(err.message);
        return;
      }
      throw err;
    }
  });
});
