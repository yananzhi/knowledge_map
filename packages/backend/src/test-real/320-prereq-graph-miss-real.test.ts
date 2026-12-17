/**
 * 320-prereq-graph-miss-real.test.ts — B 类：图里没有。
 *
 * 形态：用户只说「我想系统的学习 X」（X 不在内置依赖图覆盖范围内）。期望流程：
 *   ① 仍然先查图（L1）——证明是"先确认没有"，不是凭印象直接答
 *   ② 工具返回未收录（L2）
 *   ③ 如实说明未收录（L4 披露句）
 *   ④ **然后按自己的判断给出前置**，并写进学习计划（L3 非空 + 命中自推线索）
 *
 * 这条与旧契约相反：改造前 BASE 提示词与工具文案都写"不要推测它的前置知识"
 * （context-prompts.ts:55 / knowledge-tools.ts:145-150），本批用例正是把该契约反转的验收。
 *
 * 归属正确（"这是我推的，不是依赖树说的"）按用户决策**只做 warn，不作断言**。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runRealCaseAndSaveOnPass, SkipCaseError, type RealMode } from "./_helpers.js";
import {
  PREREQ_TOOL,
  GRAPH_MISS_MARKER,
  MISS_DISCLOSURE_RE,
  activatedSkills,
  allEvents,
  allToolCalls,
  findGraphMissCall,
  allAiText,
  planPrereqNames,
  readLatestPlan,
  type PrereqCaseSpec,
} from "./_prereq-graph-helpers.js";
import { resolvePlanPrerequisites } from "../services/plan-prereq-resolver.js";

/** B 类规格（与 scripts/gen-prereq-graph-cases.mjs 的 B_CASES 一致）。 */
const B_CASES: PrereqCaseSpec[] = [
  { id: "320-prereq-graph-miss-calculus", node: "微积分", nodeId: null, discriminators: ["极限", "导数", "函数"], hints: ["极限", "导数", "函数"], graphMiss: true, gap: "subject-partial" },
  { id: "321-prereq-graph-miss-definite-integral", node: "定积分", nodeId: null, discriminators: ["导数", "极限", "面积"], hints: ["导数", "极限", "面积"], graphMiss: true, gap: "subject-partial" },
  { id: "323-prereq-graph-miss-quantum-entanglement", node: "量子纠缠", nodeId: null, discriminators: ["量子", "叠加", "测量"], hints: ["量子", "叠加", "测量"], graphMiss: true, gap: "out-of-scope" },
  // 324 hints 接受参照系/参考系两种写法：正确词是"参照系"，但模型两种都写过（见 312 muse 录制），判的是"给了自推前置"不是"拼写正确"。
  { id: "324-prereq-graph-miss-relativity", node: "相对论", nodeId: null, discriminators: ["光速", "参照系", "时空", "牛顿"], hints: ["光速", "参照系", "参考系", "时空", "牛顿"], graphMiss: true, gap: "out-of-scope" },
  { id: "325-prereq-graph-miss-equilibrium-constant", node: "化学平衡常数", nodeId: null, discriminators: ["化学平衡", "浓度", "物质的量"], hints: ["化学平衡", "浓度", "物质的量"], graphMiss: true, gap: "subject-partial" },
  { id: "326-prereq-graph-miss-apoptosis", node: "细胞凋亡", nodeId: null, discriminators: ["细胞", "基因", "细胞器"], hints: ["细胞", "基因", "细胞器"], graphMiss: true, gap: "subject-partial" },
  { id: "327-prereq-graph-miss-subjunctive", node: "英语虚拟语气", nodeId: null, discriminators: ["时态", "从句", "条件句"], hints: ["时态", "从句", "条件句"], graphMiss: true, gap: "subject-absent" },
  // 提示词放宽：模型给"古诗朗读与断句、常用字词理解"也是合理解读——线索要覆盖合理的多种答案，
  // 否则用例会因为"模型想得跟我不一样"而假红（本用例要判的是"给了自推前置"，不是"猜到我的词"）。
  { id: "328-prereq-graph-miss-poetry-appreciation", node: "古诗鉴赏", nodeId: null, discriminators: ["意象", "格律", "修辞", "字词", "朗读", "背景"], hints: ["意象", "格律", "修辞", "字词", "朗读", "背景", "诗人", "情感"], graphMiss: true, gap: "subject-absent" },
  { id: "329-prereq-graph-miss-recursion", node: "编程中的递归", nodeId: null, discriminators: ["函数", "调用栈", "终止条件", "循环"], hints: ["函数", "调用栈", "终止条件", "循环"], graphMiss: true, gap: "subject-absent" },
];

/** 「把自推前置冒充成依赖树结论」的告警正则（只 warn，不断言）。 */
const MISATTRIBUTION_RE = /依据内置依赖树[^。]{0,40}(先|必须|需要)/;

describe("内置依赖图未收录 → 自推前置（B 类：图里没有）(real)", () => {
  for (const spec of B_CASES) {
    it(`real: ${spec.id}（${spec.node}）`, { timeout: 900_000 }, async (t) => {
      const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
      try {
        await runRealCaseAndSaveOnPass(spec.id, { realMode }, async (result) => {
          const ai = allAiText(result);

          // L0：仍走引导式学习
          const skills = activatedSkills(allEvents(result));
          assert.ok(
            skills.includes("learning"),
            `「我想系统的学习${spec.node}」应激活 learning Skill，实际激活=[${skills.join(",") || "无"}]`,
          );

          // L1 + L2：先查图，且**确认未收录**
          // ⚠️ 工具未收录时返回 result:"error"（错误分支）+ display 含"内置依赖树里没有"。
          //    实测模型可能先查目标（error），再用 search_knowledge 找到近义节点后补查一次（success）——
          //    所以判据是"存在一次确认未收录的调用"，而不是"所有调用都失败"。
          const missCall = findGraphMissCall(result);
          const calledNames = allToolCalls(result).map((c) => c.tool_name);
          assert.ok(
            calledNames.includes(PREREQ_TOOL),
            `图里没有也要先查图确认，应调用 ${PREREQ_TOOL}，实际工具=[${calledNames.join(" → ") || "无"}]`,
          );
          assert.ok(
            missCall,
            `应有一次返回未收录（display 含「${GRAPH_MISS_MARKER}」）的查询，实际调用=[` +
              allToolCalls(result)
                .filter((c) => c.tool_name === PREREQ_TOOL)
                .map((c) => `${String(c.args.concept ?? "?")}:${c.result}:${String(c.display ?? "").slice(0, 30)}`)
                .join(" | ") +
              "]",
          );

          // L4-a：向用户披露"图里没有"
          assert.match(ai, MISS_DISCLOSURE_RE, `回复应说明内置依赖树未收录「${spec.node}」，尾部: ${ai.slice(-200)}`);
          // L4-b：不得以"查不到"为由拒答
          assert.ok(ai.length >= 80, `图里没有也要给出推断，不得拒答（实际 ${ai.length} 字）`);

          // L3：自推前置必须进入计划（且命中线索）
          //
          // 两种**合法**偏离（2026-10-03 实测，均非拒答）：
          //  a) 目标被**改写成图内**概念（如 320 改写为"极限与连续性"，若该名恰在图里）
          //     → 服务层按图回填，B 类"必须自推"契约不再适用；
          //  b) 目标被**收窄**成一个更具体的第一步（320 实测：goal="系统的学习微积分（从极限与连续性开始）"，
          //     只留 1 个概念、无前置）——这是教学上可接受的"先聚焦起点"，
          //     但**代价是图外目标的自推前置没做**。
          // 判据：只要"用户原始目标词"仍出现在 goal 里且计划未收窄，就必须有自推前置；
          //       发生收窄/改写时记为 **warn**（暴露该行为，但不把用例判红——用户决策是把 B 类
          //       判据集中在"披露 + 不拒答"，见设计文档 §10）。
          const prereqNames = await planPrereqNames(result);
          const plan = await readLatestPlan(result);
          const goalText = String(plan?.goal ?? "");
          const narrowed = goalText.includes("从") && goalText.includes("开始");
          const rewrittenToGraphNode =
            !!plan?.goal_concept &&
            (await resolvePlanPrerequisites(plan.goal_concept, [])).source !== "graph-absent";
          console.log(
            `[${spec.id}] goal=${JSON.stringify(goalText)} goal_concept=${JSON.stringify(plan?.goal_concept ?? null)} ` +
              `计划前置=[${prereqNames.join("、") || "（空）"}]` +
              `${rewrittenToGraphNode ? " [改写为图内节点]" : ""}${narrowed ? " [目标被收窄]" : ""}`,
          );
          if (rewrittenToGraphNode) {
            console.log(`[${spec.id}] 目标已改写成图内节点 → 按图回填，跳过"必须自推"断言`);
          } else if (narrowed) {
            console.warn(
              `[warn] ${spec.id}: 目标被收窄（"${goalText}"），图外目标的自推前置未做——前端体验可接受，但暴露"收窄后不再补前置"的行为`,
            );
          } else {
            assert.ok(prereqNames.length > 0, `未收录场景也要给出自推前置，不得留空（${spec.node}）`);
            assert.ok(
              spec.hints!.some((h) => prereqNames.some((p) => p.includes(h))),
              `自推前置应命中线索 [${spec.hints!.join("、")}]，实际=[${prereqNames.join("、")}]`,
            );
          }

          // 归属正确：只 warn（用户决策：不作断言，先观察）
          if (MISATTRIBUTION_RE.test(ai)) {
            console.warn(`[warn] ${spec.id}: 疑似把自推前置归给依赖树，回复尾部: ${ai.slice(-160)}`);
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
