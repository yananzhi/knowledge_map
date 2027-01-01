import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import {
  collectPrerequisites,
  findKnowledgeNodes,
  loadBuiltinKnowledge,
  type BuiltinKnowledgeGraph,
} from "./builtin-knowledge-service.js";

interface LearningRoute {
  readonly task: string;
  readonly target: string;
  readonly query?: string;
  readonly direct?: readonly string[];
  readonly required?: readonly string[];
  readonly excluded?: readonly string[];
}

// 教学任务来自 plan/2026-11-24-prereq-audit-math-physics-chemistry.md。
const routes: readonly LearningRoute[] = [
  {
    task: "数已经圈好的一组积木，无需先会分类",
    target: "math.ms.counting",
    excluded: ["math.ms.object-sort"],
  },
  {
    task: "用数数理解 7 可以分成 3 和 4",
    target: "math.ms.number-compose",
    direct: ["math.ms.counting"],
  },
  {
    task: "从四等份中认出 1/4",
    target: "math.ms.fraction-basic",
    excluded: ["math.ms.integer-div-meaning", "math.ms.integer-div-calc"],
  },
  {
    task: "把三张饼平均分给四人，用分数表示每人分得的量",
    target: "math-ms-fraction-as-quotient",
    query: "用分数表示除法的商",
    direct: ["math.ms.fraction-basic", "math.ms.integer-div-meaning"],
    excluded: ["math.ms.integer-div-calc"],
  },
  {
    task: "按数位算 3.7 − 0.45，无需先会小数除法或分数互化",
    target: "math-ms-decimal-add-sub",
    direct: ["math.ms.decimal-concept", "math.ms.integer-sub-calc"],
    excluded: ["math-ms-decimal-division", "math.ms.decimal-fraction-convert"],
  },
  {
    task: "区分 (−2)⁴ 与 −2⁴",
    target: "math.ms.power-calc",
    direct: ["math.ms.power", "math-ms-rational-multiplication"],
    excluded: ["math.ms.rational-op"],
  },
  {
    task: "由 (1, 2)、(3, 6) 确定直线方程",
    target: "math.hs.line.equation",
    direct: ["math-ms-two-point-slope"],
    excluded: ["math.hs.line.slope", "math.hs.trig.definition"],
  },
  {
    task: "普通等比数列求和不要求先学错位相减法",
    target: "math.hs.sequence.geometric-sum",
    direct: ["math.hs.sequence.geometric"],
    excluded: ["math-hs-shifted-sum"],
  },
  {
    task: "错位相减法求数列和直接建立在等比数列求和上",
    target: "math-hs-shifted-sum",
    direct: ["math.hs.sequence.geometric-sum"],
  },
  {
    task: "代入消元法可单独查询和补练",
    target: "math-ms-substitution-elimination",
    direct: ["math.ms.equation.linear-one"],
    excluded: ["math-ms-addition-elimination"],
  },
  {
    task: "加减消元法可单独查询和补练",
    target: "math-ms-addition-elimination",
    direct: ["math.ms.equation.linear-one"],
    excluded: ["math-ms-substitution-elimination"],
  },
  {
    task: "二元一次方程组总技能仍保留为应用题入口",
    target: "math.ms.equation.system-two-app",
    direct: ["math.ms.equation.system-two"],
    excluded: ["math-ms-substitution-elimination", "math-ms-addition-elimination"],
  },
  {
    task: "空间向量题不新增两种消元法的硬前置",
    target: "math-hs-spatial-vector-geometry",
    direct: ["math.ms.equation.system-two"],
    excluded: ["math-ms-substitution-elimination", "math-ms-addition-elimination"],
  },
  {
    task: "用量筒量石块体积，读两次体积并求差",
    target: "phys.ms.mass.displacement-volume",
    direct: ["phys-ms-read-graduated-cylinder", "math-ms-decimal-add-sub"],
    required: ["math.ms.volume"],
    excluded: ["math.ms.cylinder-volume", "math.ms.irregular-volume"],
  },
  {
    task: "给出质量和体积求密度",
    target: "phys.ms.mass.density",
    direct: ["math.ms.volume", "math-ms-decimal-division"],
    excluded: ["math.ms.cylinder-volume", "phys-ms-read-graduated-cylinder"],
  },
  {
    task: "已知排开液体体积，求浮力",
    target: "phys.ms.pressure.buoyancy",
    required: ["math.ms.volume", "math.ms.decimal-mul", "phys.ms.mass.density"],
    excluded: ["math.ms.cylinder-volume", "phys.ms.mass.displacement-volume", "phys.ms.pressure.liquid-pressure-formula"],
  },
  {
    task: "给电压和电流读数，直接算实际功率",
    target: "phys-ms-electric-power-calc",
    direct: ["math.ms.decimal-mul"],
    excluded: ["phys-ms-ammeter", "phys-ms-voltmeter", "phys.ms.electricity.ohm-law", "phys.ms.math.operations"],
  },
  {
    task: "连接两种表，测灯泡当前的实际功率",
    target: "phys.ms.electricity.measure-power",
    direct: ["phys-ms-ammeter", "phys-ms-voltmeter", "phys-ms-electric-power-calc"],
    excluded: ["phys.ms.electricity.measure-resistance", "phys-ms-rheostat", "phys.ms.math.operations"],
  },
  {
    task: "用 v-t 图像读末速度",
    target: "phys-hs-vt-read-speed",
    query: "从v-t图像读速度",
    direct: ["math.ms.coordinate-plane", "phys.hs.kinematics.displacement-velocity"],
    excluded: ["math-ms-two-point-slope", "math.ms.area", "phys.hs.kinematics.acceleration", "phys-ms-speed-calculation"],
  },
  {
    task: "把轴下方的面积记负，求一段运动的位移",
    target: "phys-hs-vt-displacement",
    direct: ["phys-hs-vt-read-speed", "math-ms-triangle-area"],
    required: ["math-ms-rectangle-area"],
    excluded: ["math.ms.rect-perimeter-area", "math.ms.polygon-area", "phys-hs-vt-acceleration"],
  },
  {
    task: "给初速度、加速度和时间，用公式求位移",
    target: "phys.hs.kinematics.uniform-accel-calc",
    excluded: ["phys.hs.kinematics.vt-graph", "phys-hs-vt-displacement", "phys-hs-vt-acceleration", "math.ms.equation.quadratic-one"],
  },
  {
    task: "在非零初速的匀变速位移式中反求时间，筛掉不合条件的根",
    target: "phys-hs-uniform-accel-time-from-displacement",
    direct: ["phys.hs.kinematics.uniform-accel-calc", "math.ms.equation.quadratic-one"],
  },
  {
    task: "给定路程和时间，换算单位并计算速度",
    target: "phys-ms-speed-calculation",
    required: ["math.ms.time-unit", "math.ms.length-unit", "math-ms-decimal-division"],
    excluded: ["phys-ms-measure-length", "phys-ms-measure-time"],
  },
  {
    task: "解释发电机形成感应电流",
    target: "phys-ms-electric-generator",
    direct: ["phys.ms.electromagnetism.induction"],
    excluded: ["phys-ms-force-on-current", "phys-ms-electric-motor"],
  },
  {
    task: "给式及相对原子质量，求 H₂O 的相对分子质量",
    target: "chem.ms.mole.molar-mass",
    direct: ["chem-ms-read-formula", "chem-ms-relative-atomic-mass"],
    required: ["math.ms.integer-add-calc", "math.ms.integer-mul-calc"],
    excluded: ["chem.ms.element.read-table", "chem.ms.formula.write-formula"],
  },
  {
    task: "给出 0.20 mol 溶质和 0.50 L 溶液，计算浓度",
    target: "chem.hs.foundation.concentration",
    direct: ["chem.hs.foundation.mole", "chem.ms.solution.solution-concept", "math.ms.volume", "math-ms-decimal-division"],
    excluded: ["chem-hs-gas-molar-volume", "chem-hs-mass-mole-conversion"],
  },
  {
    task: "已知盐已完全溶解，求溶质质量分数",
    target: "chem.ms.solution.mass-fraction",
    direct: ["chem.ms.solution.solution-concept", "math-ms-percent-rate"],
    excluded: ["chem.ms.solution.saturated", "chem.ms.solution.solubility", "chem-ms-solution-dilution", "math.ms.decimal-op"],
  },
  {
    task: "根据溶解上限，判断另外加的盐能否全部溶解",
    target: "chem.ms.solution.solubility",
    direct: ["chem.ms.solution.saturated"],
  },
  {
    task: "读给定的反应式和标注的价态，判断是否氧化还原",
    target: "chem.hs.redox",
    direct: ["chem.ms.equation.chemical-equation"],
    excluded: ["chem.ms.equation.balance", "chem.ms.equation.write-equation", "chem.ms.formula.valence"],
  },
  {
    task: "用给定配平式的系数和相对质量，算生成物质量",
    target: "chem-ms-equation-mass-calculation",
    direct: ["chem.ms.equation.chemical-equation", "chem.ms.mole.molar-mass"],
    excluded: ["chem.ms.equation.balance", "chem.hs.foundation.mole"],
  },
  {
    task: "从常见反应的分子方程式写出净离子式",
    target: "chem-hs-net-ionic-equation",
    direct: ["chem-hs-ionic-reaction", "chem.ms.equation.chemical-equation"],
    required: ["chem.hs.electrolyte"],
  },
  {
    task: "用固体试剂配制指定物质的量浓度的溶液",
    target: "chem-hs-prepare-molar-solution",
    direct: ["chem.hs.foundation.concentration", "chem-hs-mass-mole-conversion", "chem-hs-volumetric-flask"],
    required: ["phys.ms.mass.balance-scale"],
    excluded: ["chem-hs-gas-molar-volume", "chem.ms.solution.solution-make"],
  },
];

/** 完整的必需闭包，避免产品查询的默认三层和上限十层漏掉间接门槛。 */
function requiredAncestors(incoming: ReadonlyMap<string, readonly string[]>, target: string): Set<string> {
  const ancestors = new Set<string>();
  const pending = [...(incoming.get(target) ?? [])];
  for (const id of pending) {
    if (ancestors.has(id)) continue;
    ancestors.add(id);
    pending.push(...(incoming.get(id) ?? []));
  }
  return ancestors;
}

describe("内置依赖图：课堂任务的学习路线", () => {
  let graph: BuiltinKnowledgeGraph;
  const requiredIncoming = new Map<string, string[]>();

  before(async () => {
    const loaded = await loadBuiltinKnowledge();
    assert.ok(loaded, "应能加载内置知识图");
    graph = loaded;
    for (const file of graph.files) {
      for (const edge of file.edges) {
        if (edge.type !== "required") continue;
        const incoming = requiredIncoming.get(edge.to) ?? [];
        incoming.push(edge.from);
        requiredIncoming.set(edge.to, incoming);
      }
    }
  });

  for (const { task, target, query, direct = [], required = [], excluded = [] } of routes) {
    it(task, () => {
      assert.equal(findKnowledgeNodes(graph, query ?? target).exact?.id, target, "学习目标应可查询");
      const directHits = new Set(collectPrerequisites(graph, target, { depth: 1, includeHelpful: false }).map((hit) => hit.id));
      const ancestors = requiredAncestors(requiredIncoming, target);
      assert.deepEqual({
        missingDirect: direct.filter((id) => !directHits.has(id)),
        missingRequired: required.filter((id) => !ancestors.has(id)),
        unrelatedRequired: excluded.filter((id) => ancestors.has(id)),
      }, { missingDirect: [], missingRequired: [], unrelatedRequired: [] });
    });
  }
});
