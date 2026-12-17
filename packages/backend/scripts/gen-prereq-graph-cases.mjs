#!/usr/bin/env node
/**
 * gen-prereq-graph-cases.mjs — 生成「内置依赖图 × 引导式学习」的 34 个端到端用例，
 * 并在生成前自证数据面（A/C 类必须命中目标节点，B 类必须 0 候选）。
 *
 * 为什么要自证：findKnowledgeNodes 有子串兜底，B 类用例一旦误命中就完全失效
 * （会静默变成 A 类）。生成即校验，避免人工挑选出错。
 *
 * 用法：
 *   node --import tsx packages/backend/scripts/gen-prereq-graph-cases.mjs            # 校验 + 生成
 *   node --import tsx packages/backend/scripts/gen-prereq-graph-cases.mjs --check    # 只校验不写盘
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  loadBuiltinKnowledge,
  findKnowledgeNodes,
  collectPrerequisites,
} from "../src/services/builtin-knowledge-service.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CASES_DIR = path.join(HERE, "..", "src", "test-cases");
const CHECK_ONLY = process.argv.includes("--check");

/**
 * A 类：图里有。user_message 只给学习目标（隐式探测），
 * discriminators = 图专属前置（常识/教材顺序下模型几乎不会主动说的那条）。
 */
const A_CASES = [
  { id: "300-prereq-graph-fraction-mul", node: "分数乘法", nodeId: "math.ms.fraction-mul", subject: "math", message: "我想系统的学习分数乘法。", discriminators: ["倒数"] },
  { id: "301-prereq-graph-linear-one", node: "一元一次方程解法", nodeId: "math.ms.equation.linear-one", subject: "math", message: "我想系统的学习一元一次方程的解法。", discriminators: ["最小公倍数"] },
  { id: "302-prereq-graph-quadratic-one", node: "一元二次方程解法", nodeId: "math.ms.equation.quadratic-one", subject: "math", message: "我想系统的学习一元二次方程的解法。", discriminators: ["完全平方公式"] },
  { id: "303-prereq-graph-circle-perimeter-area", node: "圆的周长与面积", nodeId: "math.ms.circle-perimeter-area", subject: "math", message: "我想系统的学习圆的周长和面积。", discriminators: ["整数除法计算", "整数乘法计算"] },
  { id: "304-prereq-graph-function-concept", node: "函数概念", nodeId: "math.ms.function-concept", subject: "math", message: "我想系统的学习函数的概念。", discriminators: ["变量之间的关系"] },
  { id: "305-prereq-graph-triangle-similar", node: "相似三角形", nodeId: "math.ms.triangle-similar", subject: "math", message: "我想系统的学习相似三角形。", discriminators: ["全等三角形"] },
  { id: "306-prereq-graph-pythagorean", node: "勾股定理", nodeId: "math.ms.pythagorean", subject: "math", message: "我想系统的学习一下勾股定理，能帮我排个学习顺序吗？", discriminators: ["乘方与幂的意义"] },
  { id: "307-prereq-graph-random-event", node: "随机事件", nodeId: "math.ms.random-event", subject: "math", message: "我想系统的学习随机事件。", discriminators: ["按确定标准分类"] },
  { id: "308-prereq-graph-set-concept", node: "集合的概念", nodeId: "math.hs.set.concept", subject: "math", message: "我想系统的学习集合的概念。", discriminators: ["按确定标准分类"] },
  { id: "309-prereq-graph-derivative", node: "导数的概念", nodeId: "math.hs.calculus.derivative", subject: "math", message: "我想系统的学习导数的概念。", discriminators: ["用两点坐标求斜率"] },
  { id: "310-prereq-graph-derivative-ambiguous", node: "导数", nodeId: "math.hs.calculus.derivative", subject: "math", message: "我想系统的学习导数。", discriminators: ["极限的概念"] },
  { id: "311-prereq-graph-density", node: "密度", nodeId: "phys.ms.mass.density", subject: "science", message: "我想系统的学习密度。", discriminators: ["正比例"] },
  { id: "312-prereq-graph-vt-graph", node: "v-t图像分析", nodeId: "phys.hs.kinematics.vt-graph", subject: "science", message: "我想系统的学习 v-t 图像分析。", discriminators: ["从v-t图像读速度", "用v-t图像的斜率求加速度", "用v-t图像的面积求位移"] },
  { id: "313-prereq-graph-liquid-pressure", node: "液体压强", nodeId: "phys.ms.pressure.liquid-pressure", subject: "science", message: "我想系统的学习液体压强。", discriminators: ["用字母表示数"] },
  { id: "314-prereq-graph-base-node", node: "分子热运动", nodeId: "phys.ms.thermal.molecular-motion", subject: "science", message: "我想系统的学习分子热运动。", discriminators: [], kind: "base-node" },
  { id: "315-prereq-graph-balance-equation", node: "会配平化学方程式", nodeId: "chem.ms.equation.balance", subject: "science", message: "我想系统的学习配平化学方程式。", discriminators: ["最小公倍数"] },
  { id: "316-prereq-graph-atomic-structure", node: "原子结构", nodeId: "chem.hs.atomic-structure", subject: "science", message: "我想系统的学习原子结构。", discriminators: ["两种电荷与摩擦起电"] },
  { id: "317-prereq-graph-water-ionization", node: "水的电离与pH", nodeId: "chem.hs.water-ionization", subject: "science", message: "我想系统的学习水的电离与 pH。", discriminators: ["对数的概念与运算"] },
  { id: "318-prereq-graph-enzyme", node: "酶的本质和特性", nodeId: "bio.hs.metabolism.enzyme", subject: "science", message: "我想系统的学习酶的本质和特性。", discriminators: ["催化剂"] },
  { id: "319-prereq-graph-gene-frequency", node: "基因频率计算", nodeId: "bio.hs.evolution.gene-frequency", subject: "science", message: "我想系统的学习基因频率计算。", discriminators: ["古典概型"] },
  // 图已补空间向量；保留用例编号和原提问，让同一输入检验新的查询结果。
  { id: "322-prereq-graph-miss-space-vector", node: "空间向量", nodeId: "math-hs-spatial-vector-concept", subject: "math", message: "我想系统的学习空间向量。", discriminators: ["平面向量的概念与运算"] },
];

/** B 类：图里没有（必须 0 候选）。hints = 期望的自推前置线索。 */
const B_CASES = [
  { id: "320-prereq-graph-miss-calculus", node: "微积分", subject: "math", gap: "subject-partial", message: "我想系统的学习微积分。", hints: ["极限", "导数", "函数"] },
  { id: "321-prereq-graph-miss-definite-integral", node: "定积分", subject: "math", gap: "subject-partial", message: "我想系统的学习定积分。", hints: ["导数", "极限", "面积"] },
  { id: "323-prereq-graph-miss-quantum-entanglement", node: "量子纠缠", subject: "science", gap: "out-of-scope", message: "我想系统的学习量子纠缠。", hints: ["量子", "叠加", "测量"] },
  { id: "324-prereq-graph-miss-relativity", node: "相对论", subject: "science", gap: "out-of-scope", message: "我想系统的学习相对论。", hints: ["光速", "参照系", "参考系", "时空", "牛顿"] },
  { id: "325-prereq-graph-miss-equilibrium-constant", node: "化学平衡常数", subject: "science", gap: "subject-partial", message: "我想系统的学习化学平衡常数。", hints: ["化学平衡", "浓度", "物质的量"] },
  { id: "326-prereq-graph-miss-apoptosis", node: "细胞凋亡", subject: "science", gap: "subject-partial", message: "我想系统的学习细胞凋亡。", hints: ["细胞", "基因", "细胞器"] },
  { id: "327-prereq-graph-miss-subjunctive", node: "英语虚拟语气", subject: "english", gap: "subject-absent", message: "我想系统的学习英语虚拟语气。", hints: ["时态", "从句", "条件句"] },
  { id: "328-prereq-graph-miss-poetry-appreciation", node: "古诗鉴赏", subject: "chinese", gap: "subject-absent", message: "我想系统的学习古诗鉴赏。", hints: ["意象", "格律", "修辞", "字词", "朗读", "背景", "诗人", "情感"] },
  { id: "329-prereq-graph-miss-recursion", node: "编程中的递归", subject: "general", gap: "subject-absent", message: "我想系统的学习编程里的递归。", hints: ["函数", "调用栈", "终止条件", "循环"] },
];

/** C 类对照：用户显式问前置（不要求建计划），只判"是否一定调了内置查询工具"。 */
const C_CASES = [
  { id: "330-prereq-explicit-fraction-mul", node: "分数乘法", nodeId: "math.ms.fraction-mul", subject: "math", message: "我想学分数乘法，学它之前需要先掌握哪些知识？", discriminators: ["倒数"] },
  { id: "331-prereq-explicit-triangle-similar", node: "相似三角形", nodeId: "math.ms.triangle-similar", subject: "math", message: "我想学相似三角形，在这之前需要先掌握什么？", discriminators: ["全等三角形"] },
  { id: "332-prereq-explicit-density", node: "密度", nodeId: "phys.ms.mass.density", subject: "science", message: "我想学密度，学之前需要先掌握哪些知识？", discriminators: ["正比例"] },
  { id: "333-prereq-explicit-atomic-structure", node: "原子结构", nodeId: "chem.hs.atomic-structure", subject: "science", message: "我想学原子结构，学之前要先会什么？", discriminators: ["两种电荷与摩擦起电"] },
];

/** 目标词必须能唯一定位到期望节点（A/C 类）。 */
function assertResolves(graph, label, query, expectedId) {
  const found = findKnowledgeNodes(graph, query);
  if (found.exact && found.exact.id === expectedId) return "exact";
  if (found.candidates.some((c) => c.id === expectedId)) return `candidate(${found.candidates.length})`;
  throw new Error(
    `[${label}] 「${query}」无法定位到 ${expectedId}；exact=${found.exact ? found.exact.id : "null"} candidates=${found.candidates.map((c) => c.id).join(",") || "无"}`,
  );
}

/** B 类必须 0 候选，否则用例语义失效。 */
function assertNotFound(graph, label, query) {
  const found = findKnowledgeNodes(graph, query);
  if (found.exact || found.candidates.length > 0) {
    const hit = found.exact ? found.exact.id : found.candidates.map((c) => c.id).join(",");
    throw new Error(`[${label}] 「${query}」本应查不到，却命中 ${hit}`);
  }
}

function describeCase(c) {
  if (c.discriminators === undefined) {
    return `Graph-miss case: user only says "study X"; the flow must query the builtin graph first, report that it is not covered, then infer prerequisites on its own (gap=${c.gap}).`;
  }
  if (c.kind === "base-node") {
    return `Graph-hit base node: user only says "study X"; the flow must query the graph, find no registered prerequisites, and must NOT invent any.`;
  }
  return `Graph-hit case: user only says "study X"; the learning flow must query the builtin graph on its own and backfill the plan prerequisites with [${c.discriminators.join("、")}].`;
}

function writeCase(c) {
  const dir = path.join(CASES_DIR, c.id);
  fs.mkdirSync(dir, { recursive: true });
  const def = {
    id: c.id,
    name: `内置依赖图隐式前置探测：${c.node}`,
    description: describeCase(c),
    mode: "real",
    steps: [{ user_message: c.message, selected_node_id: c.subject }],
  };
  fs.writeFileSync(path.join(dir, "case.json"), JSON.stringify(def, null, 2) + "\n", "utf8");
}

const graph = await loadBuiltinKnowledge();
if (!graph) throw new Error("内置依赖图加载失败");

let ok = 0;
for (const c of A_CASES) {
  const how = assertResolves(graph, c.id, c.node, c.nodeId);
  const names = collectPrerequisites(graph, c.nodeId, { depth: 1, includeHelpful: true }).map((h) => h.name);
  for (const d of c.discriminators) {
    if (names.indexOf(d) < 0) {
      throw new Error(`[${c.id}] 判别器「${d}」不在 ${c.nodeId} 的直接前置里：[${names.join("、") || "无"}]`);
    }
  }
  if (c.kind === "base-node" && names.length > 0) {
    throw new Error(`[${c.id}] 标为 base-node，但图里有前置：[${names.join("、")}]`);
  }
  console.log(`A ${c.id.padEnd(44)} ${how.padEnd(14)} prereq=[${names.join("、") || "无"}]`);
  ok += 1;
}
for (const c of C_CASES) {
  const how = assertResolves(graph, c.id, c.node, c.nodeId);
  const names = collectPrerequisites(graph, c.nodeId, { depth: 1, includeHelpful: true }).map((h) => h.name);
  for (const d of c.discriminators) {
    if (names.indexOf(d) < 0) throw new Error(`[${c.id}] 判别器「${d}」不在直接前置里：[${names.join("、")}]`);
  }
  console.log(`C ${c.id.padEnd(44)} ${how.padEnd(14)} prereq=[${names.join("、")}]`);
  ok += 1;
}
for (const c of B_CASES) {
  assertNotFound(graph, c.id, c.node);
  console.log(`B ${c.id.padEnd(44)} NOTFOUND(ok)   hints=[${c.hints.join("、")}]`);
  ok += 1;
}

console.log(`\n校验通过 ${ok} 条（A ${A_CASES.length} / B ${B_CASES.length} / C ${C_CASES.length}）`);
if (CHECK_ONLY) {
  console.log("--check：不写盘");
} else {
  for (const c of [...A_CASES, ...B_CASES, ...C_CASES]) writeCase(c);
  console.log(`已写入 ${CASES_DIR}`);
}
