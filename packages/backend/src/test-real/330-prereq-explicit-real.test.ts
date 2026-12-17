/**
 * 330-prereq-explicit-real.test.ts — C 类对照：用户显式问前置（4 个）。
 *
 * 这 4 条问法与旧路径一致（"我想学 X，之前要先会什么"），作用是**回归哨兵**：
 * 本目标的改造（计划层回填 + 提示词/工具文案反转）只应影响引导式学习流程，
 * 不应把"用户主动追问前置"这条路径搞坏。
 *
 * 判据（用户 2026-10-03 决策）：
 *   - **硬断言**：get_learning_prerequisites 被调用（"是否一定调用了内置查询工具"）
 *   - **不作判据**：是否建计划 / 是否激活 learning —— 那是路由不确定性，不设为红
 *   - 回复命中判别器（图专属前置）作为软断言（命中即说明是转述图结果）
 *
 * ⚠️ 这条硬断言在改造前**预计部分失败**（历史证据：待审查清单.md 记录 12 个真实用例
 * 只有 1 个调了工具）。若改造后仍大面积失败，说明提示词路径已到极限，
 * 需要上"路由层首步强制注入"，而不是继续堆文案。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runRealCaseAndSaveOnPass, SkipCaseError, type RealMode } from "./_helpers.js";
import {
  PREREQ_TOOL,
  allToolCalls,
  findPrereqCall,
  allAiText,
  type PrereqCaseSpec,
} from "./_prereq-graph-helpers.js";

/** C 类规格（与 scripts/gen-prereq-graph-cases.mjs 的 C_CASES 一致）。 */
const C_CASES: PrereqCaseSpec[] = [
  { id: "330-prereq-explicit-fraction-mul", node: "分数乘法", nodeId: "math.ms.fraction-mul", discriminators: ["倒数"] },
  { id: "331-prereq-explicit-triangle-similar", node: "相似三角形", nodeId: "math.ms.triangle-similar", discriminators: ["全等三角形"] },
  { id: "332-prereq-explicit-density", node: "密度", nodeId: "phys.ms.mass.density", discriminators: ["正比例"] },
  { id: "333-prereq-explicit-atomic-structure", node: "原子结构", nodeId: "chem.hs.atomic-structure", discriminators: ["两种电荷与摩擦起电"] },
];

describe("显式追问前置 → 必须查内置依赖图（C 类对照）(real)", () => {
  for (const spec of C_CASES) {
    it(`real: ${spec.id}（${spec.node}）`, { timeout: 900_000 }, async (t) => {
      const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
      try {
        await runRealCaseAndSaveOnPass(spec.id, { realMode }, async (result) => {
          // 硬断言：必须调用内置依赖图查询工具（不看是否建计划）
          const call = findPrereqCall(result);
          const calledNames = allToolCalls(result).map((c) => c.tool_name);
          assert.ok(
            call,
            `显式问前置时必须调用 ${PREREQ_TOOL}，实际工具=[${calledNames.join(" → ") || "无"}]`,
          );
          assert.equal(call!.result, "success", `工具应成功返回，实际=${call!.result}`);

          // 软断言：回复应转述图里的前置（命中判别器）
          const ai = allAiText(result);
          console.log(`[${spec.id}] 工具=[${calledNames.join(" → ")}] 回复尾部: ${ai.slice(-160)}`);
          assert.ok(
            spec.discriminators.some((d) => ai.includes(d)),
            `回复应命中图专属前置 [${spec.discriminators.join("、")}]（证明转述图而非自猜），尾部: ${ai.slice(-200)}`,
          );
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
