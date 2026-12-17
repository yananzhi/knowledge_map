#!/usr/bin/env node
/**
 * 拓扑分层 + 并行簇。
 *
 * 分层：同一层内没有依赖关系，可以任意换序；跨层必须逐层推进 —— 这就是学习顺序。
 * 并行簇：同层且共享多个前置的节点，学完共同前置后可以一起学。
 *
 * 用法：
 *   node scripts/kg-layers.mjs                  分层概览
 *   node scripts/kg-layers.mjs --domain=physics 只看某学科（跨学科前置视为已具备）
 *   node scripts/kg-layers.mjs --verbose        打印每层全部节点
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KNOWLEDGE = path.resolve(HERE, "..", "knowledge");

function parseArgs(argv) {
  const opts = { domain: null, verbose: false };
  for (const arg of argv.slice(2)) {
    if (arg.startsWith("--domain=")) opts.domain = arg.slice(9);
    else if (arg === "--verbose" || arg === "-v") opts.verbose = true;
  }
  return opts;
}

function parseGraph(text) {
  const nodes = [];
  const edges = [];
  let section = null;
  let current = null;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line === "nodes:") { section = "nodes"; current = null; continue; }
    if (line === "edges:") { section = "edges"; current = null; continue; }
    const item = /^ {2}- (\w+): (.*)$/.exec(line);
    if (item && section) {
      current = { [item[1]]: item[2] };
      (section === "nodes" ? nodes : edges).push(current);
      continue;
    }
    const f = /^ {4}(\w+): (.*)$/.exec(line);
    if (f && current) current[f[1]] = f[2];
  }
  return { nodes, edges };
}

function load() {
  const nodes = new Map();
  const edges = [];
  for (const sub of fs.readdirSync(KNOWLEDGE, { withFileTypes: true })) {
    if (!sub.isDirectory()) continue;
    const file = path.join(KNOWLEDGE, sub.name, `${sub.name}.yaml`);
    if (!fs.existsSync(file)) continue;
    const g = parseGraph(fs.readFileSync(file, "utf8"));
    for (const n of g.nodes) nodes.set(n.id, { ...n, _graph: sub.name });
    edges.push(...g.edges);
  }
  return { nodes, edges };
}

function main() {
  const opts = parseArgs(process.argv);
  const { nodes, edges } = load();
  const scoped = opts.domain
    ? new Set([...nodes.keys()].filter((id) => nodes.get(id)._graph === opts.domain))
    : new Set(nodes.keys());

  // 只统计范围内的节点；范围外的前置视为「已具备」（例如物理图里的数学前置）
  const pre = new Map([...scoped].map((id) => [id, []]));
  const post = new Map([...scoped].map((id) => [id, []]));
  for (const e of edges) {
    if (!scoped.has(e.from) || !scoped.has(e.to)) continue;
    pre.get(e.to).push(e.from);
    post.get(e.from).push(e.to);
  }

  const layer = new Map();
  const visit = (id, stack = new Set()) => {
    if (layer.has(id)) return layer.get(id);
    const parents = pre.get(id) ?? [];
    if (parents.length === 0) { layer.set(id, 0); return 0; }
    if (stack.has(id)) return 0;
    stack.add(id);
    let max = 0;
    for (const p of parents) max = Math.max(max, visit(p, stack) + 1);
    layer.set(id, max);
    return max;
  };
  for (const id of scoped) visit(id);

  const depth = Math.max(...[...layer.values()]);
  const byLayer = new Map();
  for (const id of scoped) {
    const l = layer.get(id);
    if (!byLayer.has(l)) byLayer.set(l, []);
    byLayer.get(l).push(id);
  }

  const indegrees = [...scoped].map((id) => pre.get(id).length).sort((a, b) => a - b);
  const median = indegrees[Math.floor(indegrees.length / 2)];
  const mean = (indegrees.reduce((a, b) => a + b, 0) / indegrees.length).toFixed(2);

  process.stdout.write(`节点 ${scoped.size}，边 ${edges.filter((e) => scoped.has(e.from) && scoped.has(e.to)).length}\n`);
  process.stdout.write(`深度 ${depth} 层；直接前置 中位数 ${median}、均值 ${mean}、最大 ${indegrees.at(-1)}\n\n`);

  for (let l = 0; l <= depth; l += 1) {
    const ids = byLayer.get(l) ?? [];
    const names = ids.map((id) => nodes.get(id).name);
    process.stdout.write(`L${l}（${ids.length}）${opts.verbose ? "" : "：" + names.slice(0, 8).join("、") + (names.length > 8 ? "…" : "")}\n`);
    if (opts.verbose) process.stdout.write(`    ${names.join("、")}\n`);

    // 并行簇：同层 + 共享前置 >= 2
    const clusters = [];
    const used = new Set();
    for (let i = 0; i < ids.length; i += 1) {
      if (used.has(ids[i])) continue;
      const group = [ids[i]];
      const base = new Set(pre.get(ids[i]));
      for (let j = i + 1; j < ids.length; j += 1) {
        if (used.has(ids[j])) continue;
        const shared = pre.get(ids[j]).filter((p) => base.has(p));
        if (shared.length >= 2) {
          group.push(ids[j]);
          used.add(ids[j]);
        }
      }
      if (group.length >= 2) {
        used.add(ids[i]);
        clusters.push(group);
      }
    }
    for (const group of clusters) {
      const sharedNames = pre.get(group[0]).filter((p) => group.every((g) => pre.get(g).includes(p)))
        .map((p) => nodes.get(p).name);
      process.stdout.write(`    并行 ${group.map((g) => nodes.get(g).name).join(" + ")}（共同前置：${sharedNames.join("、")}）\n`);
    }
  }
}

main();
