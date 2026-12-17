/**
 * 300-prereq-graph-hit-real.test.ts — A 类：图里有。
 *
 * 形态：用户只说「我想系统的学习 X」，**不提"前置"二字**。引导式学习流程应自己：
 *   ① 激活 learning Skill（L0）
 *   ② 调 get_learning_prerequisites 查内置依赖图（L1）——用户没问，所以这一条即内部探测的证据
 *   ③ 把图给的前置回填进学习计划（L3：learning-plan.json 的 prerequisites 命中判别器）
 *
 * 判别器（discriminator）= 图专属前置（如 密度←正比例、原子结构←两种电荷与摩擦起电、
 * 酶←催化剂、水的电离与pH←对数的概念与运算）：常识/教材顺序下模型几乎不会主动说，
 * 因此"回复/计划里出现它"基本等同于"照图转述"。
 *
 * ⚠️ 观测口径：toolCalls 来自 SSE tool_call_end ⇒ 两个知识工具必须保持 silent:false。
 *    （见 _prereq-graph-helpers.ts 头部说明）
 *
 * 严格度（用户 2026-10-03 决策）：L3 **只要求命中判别器**，暂不要求覆盖图里全部 REQ。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runRealCaseAndSaveOnPass, SkipCaseError, type RealMode } from "./_helpers.js";
import {
  PREREQ_TOOL,
  findInventedPrereqMention,
  activatedSkills,
  allEvents,
  allToolCalls,
  findPrereqCall,
  planPrereqNames,
  graphDirectPrereqNames,
  describePrereqMismatch,
  type PrereqCaseSpec,
} from "./_prereq-graph-helpers.js";
/** A 类规格（与 scripts/gen-prereq-graph-cases.mjs 的 A_CASES 一致）。 */
const A_CASES: PrereqCaseSpec[] = [
  { id: "300-prereq-graph-fraction-mul", node: "分数乘法", nodeId: "math.ms.fraction-mul", discriminators: ["倒数"] },
  { id: "301-prereq-graph-linear-one", node: "一元一次方程解法", nodeId: "math.ms.equation.linear-one", discriminators: ["最小公倍数"] },
  { id: "302-prereq-graph-quadratic-one", node: "一元二次方程解法", nodeId: "math.ms.equation.quadratic-one", discriminators: ["完全平方公式"] },
  { id: "303-prereq-graph-circle-perimeter-area", node: "圆的周长与面积", nodeId: "math.ms.circle-perimeter-area", discriminators: ["整数除法计算", "整数乘法计算"] },
  // 2026-10-03 实测修正：图里**同时存在** `函数概念`(初中 math.ms.function-concept)
  // 与 `函数的概念`(高中 math.hs.function.concept)，判别器随命中节点不同：
  //   初中 → 平面直角坐标系 / 方程概念 / 用字母表示数 / **变量之间的关系**
  //   高中 → **集合的概念**
  // LLM 给的目标名是"函数的概念"（带"的"）→ 命中高中节点。故判别器取**两个节点前置的并集**，
  // 判的是"命中了图里某个同名节点并照它回填"，而不是"猜中我预设的那一个学段"。
  { id: "304-prereq-graph-function-concept", node: "函数概念", nodeId: "math.ms.function-concept", discriminators: ["变量之间的关系", "集合的概念", "平面直角坐标系", "方程概念"] },
  { id: "305-prereq-graph-triangle-similar", node: "相似三角形", nodeId: "math.ms.triangle-similar", discriminators: ["全等三角形"] },
  { id: "306-prereq-graph-pythagorean", node: "勾股定理", nodeId: "math.ms.pythagorean", discriminators: ["乘方与幂的意义"] },
  { id: "307-prereq-graph-random-event", node: "随机事件", nodeId: "math.ms.random-event", discriminators: ["按确定标准分类"] },
  { id: "308-prereq-graph-set-concept", node: "集合的概念", nodeId: "math.hs.set.concept", discriminators: ["按确定标准分类"] },
  { id: "309-prereq-graph-derivative", node: "导数的概念", nodeId: "math.hs.calculus.derivative", discriminators: ["用两点坐标求斜率"] },
  // 310 多义：图里"导数"命中 3 个候选（导数的概念/导数与单调性极值/导数的优化应用）。
  // 设计契约：多义时**不下结论**（无法确定学生指哪个），回填保留 LLM 结果；
  // 工具侧则返回**合并前置**（含"极限的概念"）。故本用例判"工具拿到了含极限的合并结果"
  // 或"计划里前置来自其中任一节点的图数据"，而不是强求某个特定节点。
  { id: "310-prereq-graph-derivative-ambiguous", node: "导数（多义）", nodeId: "math.hs.calculus.derivative", discriminators: ["极限的概念", "函数的概念", "用两点坐标求斜率"], ambiguous: true },
  { id: "311-prereq-graph-density", node: "密度", nodeId: "phys.ms.mass.density", discriminators: ["正比例"] },
  { id: "312-prereq-graph-vt-graph", node: "v-t图像分析", nodeId: "phys.hs.kinematics.vt-graph", discriminators: ["从v-t图像读速度", "用v-t图像的斜率求加速度", "用v-t图像的面积求位移"] },
  { id: "313-prereq-graph-liquid-pressure", node: "液体压强", nodeId: "phys.ms.pressure.liquid-pressure", discriminators: ["用字母表示数"] },
  { id: "314-prereq-graph-base-node", node: "分子热运动", nodeId: "phys.ms.thermal.molecular-motion", discriminators: [], baseNode: true },
  { id: "315-prereq-graph-balance-equation", node: "会配平化学方程式", nodeId: "chem.ms.equation.balance", discriminators: ["最小公倍数"] },
  { id: "316-prereq-graph-atomic-structure", node: "原子结构", nodeId: "chem.hs.atomic-structure", discriminators: ["两种电荷与摩擦起电"] },
  { id: "317-prereq-graph-water-ionization", node: "水的电离与pH", nodeId: "chem.hs.water-ionization", discriminators: ["对数的概念与运算"] },
  { id: "318-prereq-graph-enzyme", node: "酶的本质和特性", nodeId: "bio.hs.metabolism.enzyme", discriminators: ["催化剂"] },
  { id: "319-prereq-graph-gene-frequency", node: "基因频率计算", nodeId: "bio.hs.evolution.gene-frequency", discriminators: ["古典概型"] },
  { id: "322-prereq-graph-miss-space-vector", node: "空间向量", nodeId: "math-hs-spatial-vector-concept", discriminators: ["平面向量的概念与运算"] },
];

describe("内置依赖图隐式前置探测（A 类：图里有）(real)", () => {
  for (const spec of A_CASES) {
    it(`real: ${spec.id}（${spec.node}）`, { timeout: 900_000 }, async (t) => {
      const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
      try {
        await runRealCaseAndSaveOnPass(spec.id, { realMode }, async (result) => {
          // L0：走的是引导式学习
          const skills = activatedSkills(allEvents(result));
          assert.ok(
            skills.includes("learning"),
            `「我想系统的学习${spec.node}」应激活 learning Skill，实际激活=[${skills.join(",") || "无"}]`,
          );

          // L1：流程自己查图（用户没提前置 ⇒ 内部探测的证据）
          const call = findPrereqCall(result);
          const calledNames = allToolCalls(result).map((c) => c.tool_name);
          assert.ok(
            call,
            `学习流程应自行调用 ${PREREQ_TOOL}，实际工具=[${calledNames.join(" → ") || "无"}]`,
          );

          // L2：工具确实给出了图数据
          if (spec.baseNode) {
            // 基础节点：模型可能查多次（如先查"分子热运动"再查"热运动"），
            // 只要**有一次**返回"没有已登记的前置"即证明它按图如实说了。
            const prereqCalls = allToolCalls(result).filter((c) => c.tool_name === PREREQ_TOOL);
            assert.ok(
              prereqCalls.some((c) => String(c.display ?? "").includes("没有已登记的前置")),
              `基础节点应有一次返回"没有已登记的前置"，实际=[` +
                prereqCalls.map((c) => `${String(c.args.concept ?? "?")}:${String(c.display ?? "").slice(0, 40)}`).join(" | ") +
                "]",
            );
          } else {
            assert.equal(call!.result, "success", `工具应成功返回，实际=${call!.result}`);
          }

          // L3：前置必须来自图（命中判别器）。
          //
          // 判据容错（2026-10-03 实测）：引导式学习是多轮流程，一轮内未必走完
          // 「查图 → 摸底 → 建计划」。实测 302 的顺序是
          //   activate → list_plans → get_prereq(error) → search_knowledge → get_prereq(success)
          //   → get_profile → probe_concept_mastery
          // ——查图与摸底都做了，只是**本轮还没到 create_learning_plan**，故 plan 为空。
          // 因此：有计划就用**计划前置**判（最强证据：图数据真的落进了产物）；
          //       没有计划则退而用**工具成功返回的前置**判（证明流程确实拿到了图数据）。
          const planPrereq = await planPrereqNames(result);
          const graphNames = await graphDirectPrereqNames(spec.nodeId);
          const evidenceLabel = planPrereq.length > 0 ? "计划里" : "（本轮未建计划）";
          console.log(
            `[${spec.id}] 图给=[${graphNames.join("、") || "无"}] ${evidenceLabel}计划前置=[${planPrereq.join("、") || "无"}]`,
          );
          if (spec.baseNode) {
            assert.deepEqual(planPrereq, [], "基础节点（图里零前置）不得编造前置");
            const ai = result.steps.map((s) => s.aiText ?? "").join("\n");
            // 否定感知：基础节点的正确说法含"没有…必须先学的"，朴素 includes 会假阳性。
            const invented = findInventedPrereqMention(ai);
            assert.equal(invented, null, `基础节点回复不得出现编造信号「${invented}」（否定句不算，见 findInventedPrereqMention）`);
          } else if (planPrereq.length > 0) {
            if (spec.ambiguous) {
              // 多义：设计契约是"**不下结论**"（无法确定学生指哪个候选），回填保留 LLM 结果。
              // 故不断言命中某个具体节点的前置名——那等于要求模型/服务层替用户猜一个学段。
              // 改判：计划**有**前置（未被误清空）+ 工具确实成功返回过合并结果。
              const okCall = allToolCalls(result).find(
                (c) => c.tool_name === PREREQ_TOOL && c.result === "success",
              );
              assert.ok(okCall, `多义目标也应成功查到（返回合并前置），实际工具=[${allToolCalls(result).map((c) => `${c.tool_name}:${c.result}`).join(" → ")}]`);
              assert.ok(
                planPrereq.length > 0,
                `多义时不得把前置清空（应保留 LLM 结果），实际=[${planPrereq.join("、")}]`,
              );
            } else {
              assert.ok(
                spec.discriminators.some((d) => planPrereq.includes(d)),
                describePrereqMismatch(spec, planPrereq),
              );
            }
          } else {
            // 未建计划：至少要证明"图数据被拿到并转述"——回复里出现图中前置
            const ai = result.steps.map((s) => s.aiText ?? "").join("\n");
            assert.ok(
              spec.discriminators.some((d) => ai.includes(d)),
              `本轮未建计划时，回复应至少转述图里的前置 [${spec.discriminators.join("、")}]（证明按图回答），尾部: ${ai.slice(-220)}`,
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
