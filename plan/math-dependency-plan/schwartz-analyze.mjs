#!/usr/bin/env node
/**
 * Schwarz Learning Complexity (LC) audit of the math knowledge graph.
 * READ-ONLY: prints to stdout, never writes knowledge/ or dep-map/.
 *
 * Why this script: question 3 of the plan asks whether a few invented
 * "courses" (trig / vectors / ...) could be replaced by Schwarz's LC scale.
 * That is only worth acting on if the numbers move, so measure first.
 *
 * BUILDING BLOCKS (Schwarz / Dikau style, as cited by Zhang 2026)
 *   P (prior)          can be taught beforehand, no personal experience needed
 *   I (informal)       needs personal / real-life experience, cannot be taught
 *   R (representation) synonymy of the object at one level lower; only counts
 *                      when the object is also a symbol (otherwise it is the
 *                      definition of the lower object)
 *   C (concept)        verbal-abstract; adds the LC of the object it abstracts
 *
 * LC SCALE (add 1 for each unit of logic, representation, information,
 *           object understanding)
 *   0 (1.1)  simple constant                  P1          -> 0
 *   0 (1.0)  one formalize of a constant       P1 R1#      -> symbol, 1
 *   1 (1.0)  one formalize / one constant     P1 R1 C1#   -> R#, 1
 *   1 (1.1)  one logical unit + one constant  I1 P1       -> 2
 *   2 (1.0)  one synonymy of a constant        P1 R1 C1    -> 2
 *   2 (1.1)  logical unit + concept + const   I1 P1 C1    -> 3
 *   ...
 * Under this scale, I counts 1, R counts 1, C counts 1, P counts 0.
 *
 * A node's LC is the sum of its components. These are *analytic constraints*,
 * not measured learning outcomes. Use them as a filter, never as a verdict
 * on one edge.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const GRAPH = path.join(ROOT, "dep-map", "data", "graph.json");

/** LC contribution of each building block unit. */
const UNIT = { P: 0, I: 1, R: 1, C: 1 };

const attr = (p, i, r, c) => ({ P: p, I: i, R: r, C: c });

/**
 * Hand encodings from the yaml `description` fields. Anything not listed
 * falls back to the keyword table below, so adding a math node does not
 * require editing this file.
 */
const MANUAL = {
  // 理解整数的含义，知道数位顺序，能读写多位数
  "math.ms.integer-concept": attr(2, 0, 1, 2),
  // 理解分数的意义，知道分数是等分与包含的结果
  "math.ms.fraction-basic": attr(2, 1, 1, 3),
  // 理解数位顺序表，知道十进制计数法，会读写多位数
  "math.ms.place-value": attr(2, 0, 2, 2),
};

const KEYWORDS = [
  [/分数/, attr(2, 1, 1, 3)],
  [/小数|十进制/, attr(1, 0, 1, 2)],
  [/加法|减法|乘法|除法/, attr(0, 1, 0, 1)],
  [/理解|知道|认识|含义|意义/, attr(1, 0, 0, 1)],
  [/计算|方法|技巧|法则/, attr(2, 0, 0, 2)],
];

function encodeNode(node) {
  if (Object.prototype.hasOwnProperty.call(MANUAL, node.id)) return MANUAL[node.id];
  const text = `${node.name} ${node.description ?? ""}`;
  let best = null;
  for (const [pattern, value] of KEYWORDS) {
    if (!pattern.test(text)) continue;
    if (!best) best = value;
    else best = { P: best.P, I: Math.max(best.I, value.I), R: best.R, C: best.C };
  }
  return best ?? attr(1, 0, 0, 1);
}

function lc(name) {
  const encoding = encodeNode({ id: name, name: "", description: "" });
  return encoding;
}

function lcOf(encoding) {
  const parts = [];
  for (const key of ["P", "I", "R", "C"]) {
    const unit = encoding[key];
    if (unit <= 0) continue;
    parts.push(`${key}${unit}`);
  }
  const total = encoding.P * UNIT.P + encoding.I * UNIT.I + encoding.R * UNIT.R + encoding.C * UNIT.C;
  return { total, label: parts.join("+") || "0" };
}

function main() {
  if (!fs.existsSync(GRAPH)) {
    process.stderr.write(`missing ${GRAPH}; run node dep-map/scripts/build.mjs first\n`);
    process.exit(1);
  }
  const graph = JSON.parse(fs.readFileSync(GRAPH, "utf8"));
  const nodes = graph.nodes.filter((n) => n.subject === "mathematics");

  const pairs = [
    {
      label: "整数概念 -[required]-> 分数基本概念",
      from: "math.ms.integer-concept",
      to: "math.ms.fraction-basic",
      extra: [["分数单位 -[required]-> 分数基本概念", "math.ms.fraction-unit", "math.ms.fraction-basic"]],
    },
    {
      label: "数数 -[required]-> 整数概念",
      from: "math.ms.counting",
      to: "math.ms.integer-concept",
    },
  ];

  for (const pair of pairs) {
    const from = nodes.find((n) => n.id === pair.from);
    const to = nodes.find((n) => n.id === pair.to);
    if (!from || !to) {
      process.stdout.write(`SKIP (node missing in this subject): ${pair.label}\n`);
      continue;
    }
    const a = lcOf(encodeNode(from));
    const b = lcOf(encodeNode(to));
    process.stdout.write(`${pair.label}\n  ${from.name}  LC=${a.total}  (${a.label})\n  ${to.name}  LC=${b.total}  (${b.label})\n  gap = ${b.total - a.total}\n`);
  }
}

main();
