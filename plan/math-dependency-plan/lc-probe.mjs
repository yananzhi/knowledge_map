#!/usr/bin/env node
/**
 * Schwarz Learning Complexity (LC) probe for the math dependency graph.
 * READ-ONLY: prints only, never writes knowledge/ or dep-map/.
 *
 * Purpose: question 3 of the plan asks whether Schwarz's LC scale could
 * replace "horizon" courses (trig / vectors / ...). Before deciding, test one
 * hand-verified edge: is  整数概念 -> 分数基本概念  justified?
 *
 * Encodings (Dikau 201 GCC8 style; sum per the plan's building blocks):
 *   P  prior           can be taught beforehand, personal experience NOT needed
 *   I  informal        needs personal / real-life experience, cannot be taught
 *   R  representation  synonymy of the object at one level lower; only counts as
 *                      an LC contribution when the object is also a symbol
 *   C  concept         verbal-abstract; adds the LC of its underlying object
 * Values: constant=0, symbol=1, concept-of-constant=1, symbol+concept=2,
 *         informal act+concept(+symbol)=2/3 ...
 *
 * IMPORTANT (honesty): these numbers are *analytic constraints*, not measured
 * learning outcomes. They gate one edge and one candidate split; they do not
 * license a rewrite of the graph.
 */

const attr = (p, i, r, c) => ({ P: p, I: i, R: r, C: c });

// Building blocks, encoded by hand from the yaml `description` (no LLM).
const A = {
  // 理解整数的含义，知道数位顺序，能读写多位数
  integerConcept: attr(2, 0, 1, 2),
  // 理解分数的意义，知道分数是等分与包含的结果
  fractionBasic: attr(2, 1, 1, 3),

  // --- one candidate split of 整数概念 into a representation-free constant
  // 认数 / 会念，不涉及数位与写出来的符号
  numberConstant: attr(1, 0, 0, 0),
  // 多位数 = 数位 × 十进制计数法（只表达位值与按位权值相加）
  positionalNumeral: attr(1, 0, 1, 1),
  // 分数的记号 a/b = 等分结果（把 a 份平均分成 b 份）
  fractionSymbol: attr(1, 0, 1, 1),
  // 分数的意义 = 等分 + 包含，两个逻辑单元
  fractionMeaning: attr(0, 1, 0, 2),
};

// Component -> LC contribution.
const W_R_SYMBOL = 1;
const W_I = 1;
const lc = ({ P, I, R, C }, note) => {
  const parts = [];
  let total = 0;
  if (I) { total += I * W_I; parts.push(`I${I}`); }
  if (P) { total += P; parts.push(`P${P}`); }
  if (R) { total += W_R_SYMBOL; parts.push(`R${R}`); }
  if (C) { total += C; parts.push(`C${C}`); }
  void note;
  return { total, parts: parts.join("+") };
};

const edges = [
  ["整数概念 -[required]-> 分数基本概念", "integerConcept", "fractionBasic"],
  ["数位与十进制计数法 -[required]-> 整数概念", "integerConcept", "integerConcept"],
  ["分数单位 -[required]-> 分数基本概念", "integerConcept", "fractionBasic"],
];

for (const [name, from, to] of edges) {
  process.stdout.write(`${name}\n  ${from} LC=${lc(A[from]).total}  ${to} LC=${lc(A[to]).total}\n`);
}

// The edge we actually care about:
const gap = lc(A.fractionBasic).total - lc(A.integerConcept).total;
process.stdout.write(`\nLC gap 整数概念 -> 分数基本概念 = ${gap} (>0 means non-trivial)\n`);
process.stdout.write(`With positional-numeral as the from-end: LC gap = ${lc(A.fractionBasic).total - lc(A.positionalNumeral).total}\n`);

// Climb the path with the LC scale alone and see where it bottoms out.
const path = ["integerConcept", "numberConstant"];
for (const id of path) {
  process.stdout.write(`  ${id}: LC=${lc(A[id]).total} (${lc(A[id]).parts || "no components"})\n`);
}
process.stdout.write(
  `\nVerdict: climbing with LC alone terminates at "${path[path.length - 1]}" (LC=${lc(A[path[path.length - 1]]).total}) ` +
  `before reaching a real learning task. LC says whether the discontinuity is real; ` +
  `it cannot by itself name the task ${path[path.length - 1]} -> 分数 was missing. ` +
  `So LC is usable as a cost/homogeneity measure for course gaps (Q3), not as a replacement for the prerequisite relation (Q1).\n`,
);
