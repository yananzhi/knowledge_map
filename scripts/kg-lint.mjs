#!/usr/bin/env node
/**
 * 知识依赖图的结构检查（lint）。
 *
 * 检查的是「这张图作为可排课的前置依赖图是否自洽」，不检查学科内容对不对。
 * 每条规则对应一个可复现的判定，输出可直接当待办清单用。
 *
 * 用法：
 *   node scripts/kg-lint.mjs                 全部规则，人类可读
 *   node scripts/kg-lint.mjs --json          机器可读，用于对比每轮命中数
 *   node scripts/kg-lint.mjs --only=R0,R4    只跑指定规则
 *   node scripts/kg-lint.mjs --domain=physics 只看某学科
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const KNOWLEDGE = path.join(ROOT, "knowledge");

/** 硬门禁：出现即失败，不允许合并。 */
const FATAL_RULES = new Set(["R0"]);

/** 物理量清单：这些词应当有独立节点，而不是只活在别人的 description 里。 */
const QUANTITIES = [
  "压力", "速度", "时间", "路程", "位移", "力臂", "焦距", "物距", "像距", "焦点",
  "频率", "振幅", "周期", "波长", "温度", "热量", "比热容", "磁通量", "折射率", "内阻",
  "电势差", "电荷量", "动量", "冲量", "密度", "体积", "面积", "加速度", "功率", "效率",
];

/** 单节点的 required 前置上限：超过说明该把一组前置打包，否则排课失去操作性。 */
const MAX_REQUIRED_INDEGREE = 6;

function die(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  const opts = { json: false, only: null, domain: null };
  for (const arg of argv.slice(2)) {
    if (arg === "--json") opts.json = true;
    else if (arg.startsWith("--only=")) opts.only = new Set(arg.slice(7).split(",").filter(Boolean));
    else if (arg.startsWith("--domain=")) opts.domain = arg.slice(9);
    else if (arg === "--help" || arg === "-h") {
      process.stdout.write("node scripts/kg-lint.mjs [--json] [--only=R0,R1] [--domain=physics]\n");
      process.exit(0);
    } else die(`未知参数: ${arg}`);
  }
  return opts;
}

/** 极简 yaml 读取：知识图只用 nodes/edges 两段 + 扁平标量字段，不值得引入依赖。 */
function loadGraphFiles(dir) {
  if (!fs.existsSync(dir)) die(`找不到知识库目录: ${dir}`);
  const graphs = [];
  for (const sub of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!sub.isDirectory()) continue;
    const file = path.join(dir, sub.name, `${sub.name}.yaml`);
    if (!fs.existsSync(file)) continue;
    graphs.push({ name: sub.name, file, ...parseGraph(fs.readFileSync(file, "utf8")) });
  }
  if (graphs.length === 0) die(`知识库目录为空: ${dir}`);
  return graphs;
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
    const itemMatch = /^ {2}- (\w+): (.*)$/.exec(line);
    if (itemMatch && section) {
      current = { [itemMatch[1]]: itemMatch[2] };
      (section === "nodes" ? nodes : edges).push(current);
      continue;
    }
    const fieldMatch = /^ {4}(\w+): (.*)$/.exec(line);
    if (fieldMatch && current) {
      current[fieldMatch[1]] = fieldMatch[2];
      continue;
    }
  }
  return { nodes, edges };
}

function buildIndex(graphs) {
  const nodes = new Map();
  const edges = [];
  for (const g of graphs) {
    for (const n of g.nodes) nodes.set(n.id, { ...n, _graph: g.name });
    for (const e of g.edges) edges.push({ ...e, _graph: g.name });
  }
  const pre = new Map([...nodes.keys()].map((id) => [id, []]));
  const post = new Map([...nodes.keys()].map((id) => [id, []]));
  const dangling = [];
  for (const e of edges) {
    if (!nodes.has(e.from) || !nodes.has(e.to)) { dangling.push(e); continue; }
    pre.get(e.to).push(e);
    post.get(e.from).push(e);
  }
  return { nodes, edges, pre, post, dangling };
}

function reachForward(post, start) {
  const seen = new Set();
  const stack = [...(post.get(start) ?? []).map((e) => e.to)];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const e of post.get(cur) ?? []) stack.push(e.to);
  }
  return seen;
}

function closureBackward(pre, start) {
  const seen = new Set();
  const stack = [...(pre.get(start) ?? []).map((e) => e.from)];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const e of pre.get(cur) ?? []) stack.push(e.from);
  }
  return seen;
}

const name = (nodes, id) => nodes.get(id)?.name ?? id;

function ruleCycles({ nodes, post }) {
  const findings = [];
  for (const id of nodes.keys()) {
    if (reachForward(post, id).has(id)) {
      findings.push({ id, message: `${name(nodes, id)} 参与环`, nodes: [id] });
    }
  }
  return findings;
}

function ruleRequiredIndegree({ nodes, pre }) {
  const findings = [];
  for (const id of nodes.keys()) {
    const req = (pre.get(id) ?? []).filter((e) => e.type === "required");
    if (req.length > MAX_REQUIRED_INDEGREE) {
      findings.push({
        id,
        message: `${name(nodes, id)} required 前置 ${req.length} 个（上限 ${MAX_REQUIRED_INDEGREE}）`,
        nodes: [id],
      });
    }
  }
  return findings;
}

function ruleMetadata({ nodes, graphs }) {
  const findings = [];
  for (const [id, n] of nodes) {
    const expectedDomain = n._graph;
    if (n.domain !== expectedDomain) {
      findings.push({ id, message: `${n.name} 位于 ${n._graph} 但 domain=${n.domain}`, nodes: [id] });
    }
    // 只报硬矛盾：名称明确写成「会XX」却标成 concept。命名是否够动词化属于风格问题，不在此列。
    if (/^(会|熟练)/.test(n.name) && n.type !== "skill") {
      findings.push({ id, message: `${n.name} 名称是动作，但 type=${n.type}`, nodes: [id] });
    }
  }
  return findings;
}

/**
 * 概念零出度有两种：章节终点（合理）与断链（缺陷）。
 * 判别方法：如果它的名字出现在别的节点的 description 里，说明下游确实在用它，
 * 却没有边连过去 —— 这才是缺陷。没人提到的零出度概念视为该章节的收尾，不报。
 */
function ruleDeadEnd({ nodes, pre, post }) {
  const findings = [];
  const all = [...nodes.values()];
  for (const [id, n] of nodes) {
    if (n.type !== "concept") continue;
    if ((post.get(id) ?? []).length > 0) continue;
    const core = n.name.replace(/^(会|能)/, "").split(/[与和及]/)[0];
    if (core.length < 2) continue;
    // 只算「上游提到下游」为异常；如果是它自己的前置在描述里提到它，属于正常叙述。
    const upstream = closureBackward(pre, id);
    const referrers = all.filter(
      (other) => other.id !== id && !upstream.has(other.id) && (other.description ?? "").includes(core),
    );
    if (referrers.length > 0) {
      findings.push({
        id,
        message: `${n.name} 没有任何下游，但被 ${referrers.map((r) => r.name).join("、")} 的描述引用`,
        nodes: [id],
      });
    }
  }
  return findings;
}

function loadAllowlist() {
  const file = path.join(KNOWLEDGE, "lint-allowlist.json");
  if (!fs.existsSync(file)) return { redundant: new Set() };
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  const redundant = new Set((raw.redundantEdges ?? []).map((e) => `${e.from}->${e.to}`));
  const described = new Set((raw.descriptionContradiction ?? []).map((e) => `${e.id}::${e.term}`));
  return { redundant, described };
}

function ruleRedundantEdges({ nodes, edges, post }, allowlist) {
  const reach = new Map();
  const reachOf = (id) => {
    if (!reach.has(id)) reach.set(id, reachForward(post, id));
    return reach.get(id);
  };
  const findings = [];
  for (const e of edges) {
    if (!nodes.has(e.from) || !nodes.has(e.to)) continue;
    if (allowlist.redundant.has(`${e.from}->${e.to}`)) continue;
    const alternatives = (post.get(e.from) ?? [])
      .map((o) => o.to)
      .filter((mid) => mid !== e.to && reachOf(mid).has(e.to));
    if (alternatives.length > 0) {
      findings.push({
        id: `${e.from}->${e.to}`,
        message: `${name(nodes, e.from)} → ${name(nodes, e.to)}（${e.type}）可经 ${name(nodes, alternatives[0])} 绕到`,
        nodes: [e.from, e.to],
      });
    }
  }
  return findings;
}

function bigrams(text) {
  const set = new Set();
  for (let i = 0; i < text.length - 1; i += 1) set.add(text.slice(i, i + 2));
  return set;
}

function jaccard(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const g of a) if (b.has(g)) shared += 1;
  return shared / (a.size + b.size - shared);
}

/**
 * 真重复 vs 正常结构：
 * - 「概念 + 同名技能」（牛顿第二定律 / 牛顿第二定律应用）是正常的两层，不算重复；
 * - 「两个同型节点讲同一件事」（牛顿第一定律与二力平衡 / 二力平衡）才是重复。
 * 因此比较 description 的二元组重叠，而不是仅比名称。
 */
function ruleNearDuplicates({ nodes }) {
  const entries = [...nodes].map(([id, n]) => ({
    id,
    n,
    nameGrams: bigrams(n.name),
    descGrams: bigrams((n.description ?? "").replace(/\s+/g, "")),
  }));
  const findings = [];
  for (let i = 0; i < entries.length; i += 1) {
    for (let j = i + 1; j < entries.length; j += 1) {
      const a = entries[i];
      const b = entries[j];
      if (a.n.type !== b.n.type || a.n.level !== b.n.level) continue;
      const nameScore = jaccard(a.nameGrams, b.nameGrams);
      const descScore = jaccard(a.descGrams, b.descGrams);
      if (descScore >= 0.5 || (nameScore >= 0.8 && descScore >= 0.35)) {
        findings.push({
          id: `${a.id}->${b.id}`,
          message: `疑似重复：${a.n.name} / ${b.n.name}（名称 ${nameScore.toFixed(2)}，描述 ${descScore.toFixed(2)}）`,
          nodes: [a.id, b.id],
        });
      }
    }
  }
  return findings;
}

function ruleMissingQuantities({ nodes, fullNodes }) {
  const findings = [];
  const covered = (term) => [...fullNodes.values()].some((n) => n.name.includes(term));
  for (const term of QUANTITIES) {
    if (covered(term)) continue;
    const users = [...nodes.values()].filter((n) => (n.description ?? "").includes(term));
    if (users.length === 0) continue;
    findings.push({
      id: term,
      message: `缺物理量节点「${term}」，但被 ${users.map((u) => u.name).join("、")} 引用`,
      nodes: users.map((u) => u.id),
    });
  }
  return findings;
}

function ruleDescriptionContradiction({ nodes, pre, post }, allowlist) {
  const findings = [];
  const byName = [...nodes].map(([id, n]) => ({ id, n, core: n.name.replace(/^(会|能)/, "").split(/[与和及]/)[0] }));
  for (const [id, n] of nodes) {
    const text = (n.description ?? "").replace(/\s+/g, "");
    const up = closureBackward(pre, id);
    const down = reachForward(post, id);
    const direct = new Set((pre.get(id) ?? []).map((e) => e.from));
    const hits = [];
    for (const cand of byName) {
      if (cand.id === id) continue;
      if (cand.core.length < 2 || !text.includes(cand.core)) continue;
      if (cand.n.level !== n.level) continue;
      if (up.has(cand.id) || down.has(cand.id) || direct.has(cand.id)) continue;
      hits.push(cand.n.name);
    }
    const kept = hits.filter((term) => !allowlist.described.has(`${id}::${term}`));
    if (kept.length > 0) {
      findings.push({ id, message: `${n.name} 描述提到 ${kept.join("、")} 但无前置路径`, nodes: [id] });
    }
  }
  return findings;
}

const RULES = [
  ["R0", "环检测（硬门禁）", ruleCycles],
  ["R1", "required 入度上限", ruleRequiredIndegree],
  ["R2", "元数据一致性", ruleMetadata],
  ["R3", "概念死胡同", ruleDeadEnd],
  ["R4", "纯传递冗余边", ruleRedundantEdges],
  ["R5", "同名近重复节点", ruleNearDuplicates],
  ["R6", "缺失物理量节点", ruleMissingQuantities],
  ["R7", "描述与前置矛盾", ruleDescriptionContradiction],
];

function main() {
  const opts = parseArgs(process.argv);
  const graphs = loadGraphFiles(KNOWLEDGE);
  const index = buildIndex(graphs);
  const fullNodes = new Map(index.nodes);
  if (opts.domain) {
    const keep = new Set([...index.nodes.keys()].filter((id) => index.nodes.get(id)._graph === opts.domain));
    if (keep.size === 0) die(`没有匹配 --domain=${opts.domain} 的节点`);
    for (const id of [...index.nodes.keys()]) if (!keep.has(id)) index.nodes.delete(id);
    index.edges = index.edges.filter((e) => keep.has(e.from) && keep.has(e.to));
  }

  const allowlist = loadAllowlist();
  const results = [];
  index.fullNodes = fullNodes;
  for (const [code, title, fn] of RULES) {
    if (opts.only && !opts.only.has(code)) continue;
    const findings = fn(index, allowlist).filter((f) => f.nodes.length === 0 || f.nodes.some((id) => index.nodes.has(id)));
    results.push({ code, title, findings });
  }

  const summary = {
    graph: { nodes: index.nodes.size, edges: index.edges.length, dangling: index.dangling.length },
    rules: results.map((r) => ({ code: r.code, title: r.title, count: r.findings.length })),
    fatal: results.filter((r) => FATAL_RULES.has(r.code) && r.findings.length > 0).map((r) => r.code),
  };

  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ summary, results }, null, 2)}\n`);
  } else {
    process.stdout.write(`图规模：${summary.graph.nodes} 节点 / ${summary.graph.edges} 边\n\n`);
    for (const r of results) {
      process.stdout.write(`${r.code} ${r.title}：${r.findings.length}\n`);
      for (const f of r.findings.slice(0, 200)) process.stdout.write(`   - ${f.message}\n`);
      if (r.findings.length > 200) process.stdout.write(`   … 其余 ${r.findings.length - 200} 条省略\n`);
      process.stdout.write("\n");
    }
    if (index.dangling.length > 0) {
      process.stdout.write(`悬空边 ${index.dangling.length} 条（端点不存在）：\n`);
      for (const e of index.dangling.slice(0, 20)) process.stdout.write(`   - ${e.from} -> ${e.to}\n`);
    }
  }

  if (summary.fatal.length > 0) {
    process.stderr.write(`\n硬门禁失败：${summary.fatal.join(", ")}\n`);
    process.exit(2);
  }
}

main();
