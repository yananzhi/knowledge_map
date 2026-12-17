/**
 * 内置依赖树工具的端到端用例（用户指定的 7-8 个）。
 *
 * 观测口径（重要）：`get_learning_prerequisites` / `search_knowledge` 都是 **silent**
 * （不外发 tool_call_start/end，与 search_content 同款），所以**不能用 SSE 事件**判断
 * 是否调用过；可靠面是 `result.steps[0].toolCalls`（框架层记录，与 94-recap-search-content 同源）。
 *
 * 8 个用例覆盖：
 *   94-prereq-tool-basic      查有前置的知识点
 *   95-prereq-cross-level     跨学段长链
 *   96-prereq-base-node       基础节点（工具须说"无已登记前置"且不编造）
 *   97-prereq-unknown         不存在的知识点（工具须拒绝推测）
 *   98-prereq-ambiguous       名称多义消歧（「函数」→ 初中/高中两个节点）
 *   99-prereq-recursive       递归展开（对返回的前置再查一次）
 *   100-prereq-decide-start   据前置决定从哪开始教
 *   101-prereq-build-page     查前置 → 建页面（端到端闭环）
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runRealCaseAndSaveOnPass } from "./_helpers.js";
import { SkipCaseError, type RealMode } from "./_helpers.js";
import { findEvent } from "../agents/sse-helpers.js";

const CASES = [
  {
    id: "94-prereq-tool-basic",
    /** assistant 回复里应出现的前置名（来自工具，不该是编的） */
    expectTextAny: ["分数乘法"],
    expectTool: "get_learning_prerequisites",
  },
  {
    id: "95-prereq-cross-level",
    expectTextAny: ["导数"],
    expectTool: "get_learning_prerequisites",
  },
  {
    id: "96-prereq-base-node",
    expectTextAny: [],
    expectTool: "get_learning_prerequisites",
  },
  {
    id: "97-prereq-unknown",
    expectTextAny: [],
    expectTool: "get_learning_prerequisites",
  },
  {
    id: "98-prereq-ambiguous",
    expectTextAny: [],
    // 多义时可能先 search_knowledge 消歧
    expectTool: null,
  },
  {
    id: "99-prereq-recursive",
    expectTextAny: [],
    expectTool: "get_learning_prerequisites",
  },
  {
    id: "100-prereq-decide-start",
    expectTextAny: [],
    expectTool: "get_learning_prerequisites",
  },
  {
    id: "101-prereq-build-page",
    expectTextAny: [],
    expectTool: "get_learning_prerequisites",
  },
];

describe("内置依赖树查询工具 (real)", () => {
  for (const c of CASES) {
    it(`real: ${c.id}`, async (t) => {
      const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
      try {
        await runRealCaseAndSaveOnPass(c.id, { realMode }, async (result) => {
          const events = result.steps[0].sseEvents;
          const done = findEvent(events, "done");
          assert.ok(done, "应有 done 事件");

          const calledNames = result.steps[0].toolCalls.map((x) => x.tool_name);
          const aiText = result.steps[0].aiText ?? "";
          if (c.expectTool) {
            assert.ok(
              calledNames.includes(c.expectTool),
              `涉及前置知识时必须调用 ${c.expectTool}（禁止 LLM 自行推测）。` +
                `实际调用: [${calledNames.join(",") || "（无）"}]；` +
                `回复尾部: ${aiText.slice(-200)}`,
            );
          }

          for (const kw of c.expectTextAny) {
            assert.ok(
              aiText.includes(kw),
              `回复应提到工具给出的前置「${kw}」，实际尾部: ${aiText.slice(-300)}`,
            );
          }
        });
      } catch (err) {
        if (err instanceof SkipCaseError) {
          t.skip(err.message);
          return;
        }
        throw err;
      }
    });
  }
});
