#!/usr/bin/env node
/**
 * Math "learning dependency" read-only analysis.
 *
 * Plan doc: plan/math-dependency-plan/2026-11-23-math-dependency-plan.md
 * Reads dep-map/data/graph.json only and prints; writes no files.
 *
 * Rebuild first if knowledge/*.yaml changed, then run with Node v20.19.1:
 *   node dep-map/scripts/build.mjs
 *   node plan/math-dependency-plan/analyze.mjs [subject]
 *
 * Sections:
 *   1 scale and edge types
 *   2 in-degree 0 nodes (real entry vs never mentioned by anyone)
 *   3 required-predecessor closure: vocabulary (all transitive) vs distinctive
 *   4 distinctive source edges (which edges actually separate successors)
 *   5 dead ends (has predecessors but contributes no distinctive edge)
 *   6 cross-subject centrality
 *   7 level relations (same / predecessor earlier / predecessor later)
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const GRAPH = path.join(ROOT, "dep-map", "data", "graph.json");
const SUBJECT = process.argv[2] ?? "mathematics";

const LEVELS = ["elementary", "middle-school", "high-school", "unknown"];
const LEVEL_CN = { elementary: "E", "middle-school": "M", "high-school": "H", unknown: "?" };
const rankOf = (level) => LEVELS.indexOf(level);
const pad = (text, width) => String(text).padEnd(width);
const num = (value, width = 4) => String(value).padStart(width);
const fmtLevel = (level) => `${LEVEL_CN[level] ?? "?"}(${level})`;

if (!fs.existsSync(GRAPH)) {
  process.stderr.write(`missing ${GRAPH}; run node dep-map/scripts/build.mjs first\n`);
  process.exit(1);
}

const graph = JSON.parse(fs.readFileSync(GRAPH, "utf8"));
const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
const nodes = graph.nodes.filter((n) => n.subject === SUBJECT);
const idSet = new Set(nodes.map((n) => n.id));
const edges = graph.edges.filter((e) => idSet.has(e.from) && idSet.has(e.to));

const down = new Map(nodes.map((n) => [n.id, []]));
const up = new Map(nodes.map((n) => [n.id, []]));
for (const e of edges) {
  if (e.type !== "required") continue;
  down.get(e.to).push(e.from);
  up.get(e.from).push(e.to);
}

function closure(adj, start) {
  const seen = new Set();
  const stack = [...adj.get(start)];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const next of adj.get(cur)) stack.push(next);
  }
  return seen;
}

const preClosure = new Map(nodes.map((n) => [n.id, closure(down, n.id)]));
const postClosure = new Map(nodes.map((n) => [n.id, closure(up, n.id)]));

// Distinctive prerequisite: p is the only direct parent that supplies t.
// If t -> p is bypassed by a longer path, p fails to separate successors (same idea as kg-lint R4).
const distinctive = new Map(nodes.map((n) => [n.id, []]));
for (const e of edges) {
  if (e.type !== "required") continue;
  if (!down.has(e.to) || !down.has(e.from)) continue;
  const others = new Set();
  for (const parent of down.get(e.to)) {
    if (parent === e.from) continue;
    others.add(parent);
    for (const ancestor of preClosure.get(parent)) others.add(ancestor);
  }
  if (!others.has(e.to)) distinctive.get(e.to).push(e.from);
}

const say = (text) => process.stdout.write(`${text}\n`);
const head = (text) => say(`\n===== ${text} =====`);

/* ---------------------------------------------------------------- 1 */
head(`1 scale and edge types: ${SUBJECT}`);
const typeCount = new Map();
for (const n of nodes) typeCount.set(n.type, (typeCount.get(n.type) ?? 0) + 1);
const edgeCount = new Map();
for (const e of edges) edgeCount.set(e.type, (edgeCount.get(e.type) ?? 0) + 1);
const levelCount = new Map();
for (const n of nodes) levelCount.set(n.level, (levelCount.get(n.level) ?? 0) + 1);
const crossSubject = graph.edges.filter((e) => idSet.has(e.from) !== idSet.has(e.to)).length;

say(`nodes ${nodes.length}: ${[...typeCount].map(([k, v]) => `${k} ${v}`).join(" / ")}`);
say(`levels: ${[...levelCount].map(([k, v]) => `${fmtLevel(k)} ${v}`).join(" / ")}`);
say(`internal edges ${edges.length}: ${[...edgeCount].map(([k, v]) => `${k} ${v}`).join(" / ")}`);
say(`cross-subject edges touching this subject: ${crossSubject}`);
const badType = nodes.filter((n) => !["concept", "skill"].includes(n.type));
if (badType.length > 0) say(`WARN node type outside concept|skill: ${badType.map((n) => n.name).join(", ")}`);
say(`note: dep-map snapshot has no required_level in its edge shape; see yaml / builtin-knowledge-service for that`);

/* ---------------------------------------------------------------- 2 */
head("2 in-degree 0 (no required predecessor)");
const roots = nodes.filter((n) => down.get(n.id).length === 0);
for (const r of roots.sort((a, b) => rankOf(a.level) - rankOf(b.level))) {
  const successors = up.get(r.id).length;
  const crossOut = edges.filter((e) => e.from === r.id && !idSet.has(e.to)).length;
  say(`${pad(r.name, 14)} ${pad(r.id, 34)} ${fmtLevel(r.level)} required-successors=${num(successors)}`);
}

/* ---------------------------------------------------------------- 3 */
head("3 required closure per level: vocabulary vs distinctive");
for (const level of LEVELS) {
  const group = nodes.filter((n) => n.level === level);
  if (group.length === 0) continue;
  const vocab = group.reduce((s, n) => s + preClosure.get(n.id).size, 0) / group.length;
  const dist = group.reduce((s, n) => s + distinctive.get(n.id).length, 0) / group.length;
  say(`${pad(level, 13)} nodes=${num(group.length)} vocabulary-avg=${vocab.toFixed(1)} distinctive-avg=${dist.toFixed(1)}`);
}

head("3b top vocabulary closures");
const topVocab = [...nodes]
  .map((n) => ({ n, vocab: preClosure.get(n.id).size, dist: distinctive.get(n.id).length }))
  .sort((a, b) => b.vocab - a.vocab)
  .slice(0, 18);
for (const r of topVocab) say(`${pad(r.n.name, 16)} ${pad(fmtLevel(r.n.level), 5)} vocabulary=${num(r.vocab)} distinctive=${num(r.dist)}`);

head("3c top distinctive closures (edges that really separate successors)");
const topDist = [...nodes]
  .map((n) => ({ n, vocab: preClosure.get(n.id).size, dist: distinctive.get(n.id).length }))
  .sort((a, b) => b.dist - a.dist || b.vocab - a.vocab)
  .slice(0, 12);
for (const r of topDist) say(`${pad(r.n.name, 16)} ${pad(fmtLevel(r.n.level), 5)} distinctive=${num(r.dist)} vocabulary=${num(r.vocab)}`);

/* ---------------------------------------------------------------- 4 */
head("4 source edges: how much of the required graph actually separates successors");
const allEdges = edges.filter((e) => e.type === "required");
const sourceCount = [...nodes].filter((n) => distinctive.get(n.id).length > 0).length;
say(`required edges ${allEdges.length}; nodes supplying at least one distinctive edge ${sourceCount}/${nodes.length}`);
const foreign = allEdges.filter((e) => !preClosure.has(e.from));
say(`required edges whose source is outside this subject: ${foreign.length}`);
const outs = new Map();
for (const e of allEdges) outs.set(e.from, (outs.get(e.from) ?? 0) + up.get(e.from).length);
for (const n of [...nodes].sort((a, b) => distinctive.get(b.id).length - distinctive.get(a.id).length).slice(0, 10)) {
  say(`  ${pad(n.name, 16)} ${pad(fmtLevel(n.level), 5)} supplies=${num(distinctive.get(n.id).length)} successors=${num(up.get(n.id).length)}`);
}

/* ---------------------------------------------------------------- 5 */
head("5 dead ends: has required predecessors, supplies none");
const dead = nodes.filter((n) => down.get(n.id).length > 0 && distinctive.get(n.id).length === 0);
say(`dead ends: ${dead.length}/${nodes.length - roots.length}`);
const deadByLevel = new Map();
for (const n of dead) deadByLevel.set(n.level, (deadByLevel.get(n.level) ?? 0) + 1);
say(`by level: ${[...deadByLevel].map(([k, v]) => `${fmtLevel(k)} ${v}`).join(" / ")}`);
const orphans = nodes.filter((n) => up.get(n.id).length === 0 && down.get(n.id).length > 0);
say(`no successor at all (terminal): ${orphans.length}`);
for (const n of orphans.slice(0, 20)) say(`  ${pad(n.name, 16)} ${fmtLevel(n.level)}`);

/* ---------------------------------------------------------------- 6 */
head("6 cross-subject centrality");
const crossPairs = new Map();
const incomingCross = new Map();
for (const e of graph.edges) {
  if (!idSet.has(e.from) && idSet.has(e.to)) {
    const key = `${nodeById.get(e.from).subject} -> ${SUBJECT}`;
    crossPairs.set(key, (crossPairs.get(key) ?? 0) + 1);
    incomingCross.set(e.to, [...(incomingCross.get(e.to) ?? []), e.from]);
  }
}
for (const [k, v] of crossPairs) say(`${k}: ${v}`);
const hubs = [...incomingCross].map(([id, froms]) => ({ n: nodeById.get(id), froms })).sort((a, b) => b.froms.length - a.froms.length).slice(0, 8);
for (const h of hubs) say(`  ${pad(h.n.name, 16)} referenced ${num(h.froms.length)}x by: ${h.froms.map((f) => nodeById.get(f).name).join(", ")}`);

/* ---------------------------------------------------------------- 7 */
head("7 level relations (predecessor earlier / same / later)");
const rel = { earlier: 0, same: 0, later: 0 };
for (const e of allEdges) {
  const from = nodes.find((n) => n.id === e.from);
  const to = nodes.find((n) => n.id === e.to);
  if (!from || !to) continue;
  const d = rankOf(from.level) - rankOf(to.level);
  if (d < 0) rel.earlier += 1;
  else if (d === 0) rel.same += 1;
  else rel.later += 1;
}
say(`predecessor earlier than target: ${rel.earlier}`);
say(`same level: ${rel.same}`);
say(`predecessor later than target: ${rel.later}`);
  say(`(later-than-target edges are the "level inversion" kg-lint and knowledge-diagnose look for)`);



/* 6 cross-subject centrality (math -> other subjects) */
head("6 cross-subject centrality: math nodes most referenced by other subjects");
const outCitation = new Map();
for (const e of graph.edges) {
  if (!idSet.has(e.from) || idSet.has(e.to)) continue;
  outCitation.set(e.from, (outCitation.get(e.from) ?? 0) + 1);
}
say(`math nodes cited by other subjects: ${outCitation.size}`);
for (const [id, count] of [...outCitation].sort((a, b) => b[1] - a[1]).slice(0, 12)) {
  const n = graph.nodes.find((x) => x.id === id);
  say(`  ${pad(n.name, 14)} ${pad(fmtLevel(n.level), 5)} cited ${num(count)}x`);
}
