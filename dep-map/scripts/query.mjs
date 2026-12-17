#!/usr/bin/env node
/**
 * query.mjs — 前置依赖地图的命令行查询接口（给人也给 AI 用）。
 *
 * 数据来源默认 dep-map/data/graph.json，可用 --data 指向别的地图。
 * 所有子命令都支持 --json：结构化输出，便于程序 / Agent 解析。
 *
 * 用法：
 *   node dep-map/scripts/query.mjs stats
 *   node dep-map/scripts/query.mjs search 分数
 *   node dep-map/scripts/query.mjs node 整数除法计算
 *   node dep-map/scripts/query.mjs prereq 整数除法计算 --depth 3
 *   node dep-map/scripts/query.mjs dependents 数数 --depth 2
 *   node dep-map/scripts/query.mjs path 数数 整数除法计算
 *   node dep-map/scripts/query.mjs plan 整数除法计算 --known 数数,整数概念
 *   node dep-map/scripts/query.mjs critical --limit 10
 *   node dep-map/scripts/query.mjs validate
 *
 * 退出码：0 成功；2 查询无结果/有歧义；1 数据或参数错误。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const core = require(path.join(__dirname, "../viewer/core/depmap-core.js"));

const argv = process.argv.slice(2);
const command = argv[0] || "help";
const json = argv.includes("--json");

function flagValue(name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}
function flagNumber(name, fallback) {
  const v = Number(flagValue(name));
  return Number.isFinite(v) && v > 0 ? v : fallback;
}
function positional() {
  const out = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) continue;
    const prev = argv[i - 1];
    if (prev && ["--depth", "--limit", "--subject", "--known", "--data", "--type"].includes(prev)) continue;
    out.push(a);
  }
  return out;
}

const dataPath = path.resolve(flagValue("--data") || path.join(__dirname, "../data/graph.json"));
let SUBJECT_NAMES = {};

function subjectName(id) {
  return SUBJECT_NAMES[id] || id || "未标注";
}

function load() {
  if (!fs.existsSync(dataPath)) {
    fail(`找不到数据文件：${dataPath}\n先运行 node dep-map/scripts/build.mjs`, 1);
  }
  const raw = JSON.parse(fs.readFileSync(dataPath, "utf8"));
  SUBJECT_NAMES = Object.fromEntries((raw.subjects || []).map((x) => [x.id, x.name]));
  return { raw, dep: core.createDepMap(raw) };
}

function fail(message, code) {
  if (json) console.log(JSON.stringify({ ok: false, error: message }, null, 2));
  else console.error(message);
  process.exit(code || 1);
}

function out(payload) {
  if (json) {
    console.log(JSON.stringify({ ok: true, ...payload }, null, 2));
    return;
  }
  console.log(payload.text);
}

/** 解析用户输入的名称/ID；有歧义时把候选列清楚，绝不瞎猜。 */
function resolve(dep, query) {
  const res = dep.getNode(query);
  if (res.exact) return res.exact;

  if (res.candidates.length === 0) {
    if (json) {
      console.log(JSON.stringify({ ok: false, error: "NOT_FOUND", query, candidates: [] }, null, 2));
    } else {
      console.error(`找不到「${query}」。试试 search 子命令，或使用完整 ID。`);
    }
    process.exit(2);
  }

  const candidates = res.candidates.map((c) => ({
    id: c.id,
    name: c.name,
    subject: c.subject,
    level: c.level,
  }));
  if (json) {
    console.log(JSON.stringify({ ok: false, error: "AMBIGUOUS", query, candidates }, null, 2));
  } else {
    console.error(`「${query}」有 ${res.candidates.length} 个候选，请用 ID 或更精确的名称：`);
    res.candidates.slice(0, 20).forEach((c) => {
      console.error(`  - ${c.name}  (${c.id})  ${c.subject || ""} ${c.level || ""}`);
    });
  }
  process.exit(2);
}

function typeName(t) {
  return core.NODE_TYPE_LABELS[t] || t;
}
function levelName(l) {
  return core.LEVEL_LABELS[l] || l || "未标注";
}
function edgeName(t) {
  return core.EDGE_TYPE_LABELS[t] || t;
}

function nodeLine(dep, hit) {
  const n = dep.nodeById.get(hit.id);
  const meta = [typeName(n.type), levelName(n.level), subjectName(n.subject)].filter(Boolean).join(" / ");
  return `- ${n.name}（\`${n.id}\`，${meta}）`;
}

// ---------------------------------------------------------------------------
// 子命令
// ---------------------------------------------------------------------------

function cmdStats() {
  const { raw, dep } = load();
  const s = dep.stats();
  const text = [
    `# 前置依赖地图统计`,
    ``,
    `- 标题：${raw.title || "未命名"}`,
    `- 数据版本：${raw.schema}${raw.source && raw.source.commit ? ` ｜ commit ${raw.source.commit}` : ""}`,
    `- 生成时间：${raw.generatedAt || "未知"}`,
    `- 学科：${(raw.subjects || []).map((x) => `${x.name}(${x.nodeCount})`).join("、")}`,
    `- 节点：${s.nodeCount} ｜ 依赖边：${s.edgeCount}（必需 ${s.requiredCount} / 建议 ${s.helpfulCount}）`,
    `- 跨学科边：${s.crossSubjectCount}`,
    `- 基础节点（无前置）：${s.rootCount} ｜ 末端节点（无后继）：${s.leafCount}`,
    `- 最大依赖深度：${s.maxDepth} ｜ 环：${s.cycleCount} ｜ 孤立节点：${s.isolatedCount}`,
  ].join("\n");
  out({ text, stats: s, subjects: raw.subjects || [] });
}

function cmdSearch() {
  const q = positional().join(" ");
  if (!q) fail("用法：query.mjs search <关键词>", 1);
  const { dep } = load();
  const hits = dep.search(q, {
    subject: flagValue("--subject"),
    level: flagValue("--level"),
    type: flagValue("--type"),
    limit: flagNumber("--limit", 20),
  });
  if (hits.length === 0) {
    out({ text: `没有匹配「${q}」的知识点。`, results: [] });
    return;
  }
  const text = [
    `# 搜索「${q}」：${hits.length} 个结果`,
    ``,
    ...hits.map((n) => {
      const pre = dep.directPrerequisites(n.id).length;
      const post = dep.directDependents(n.id).length;
      return `- ${n.name}（\`${n.id}\`，${typeName(n.type)} / ${levelName(n.level)} / ${subjectName(n.subject)}）前置 ${pre} · 后继 ${post}`;
    }),
  ].join("\n");
  out({
    text,
    results: hits.map((n) => ({ id: n.id, name: n.name, type: n.type, level: n.level, subject: n.subject })),
  });
}

function cmdNode() {
  const q = positional().join(" ");
  if (!q) fail("用法：query.mjs node <名称或ID>", 1);
  const { dep } = load();
  const n = resolve(dep, q);
  out({ text: dep.report(n.id), node: n, report: dep.report(n.id) });
}

function cmdPrereq() {
  const q = positional().join(" ");
  if (!q) fail("用法：query.mjs prereq <名称或ID> [--depth N] [--required-only]", 1);
  const { dep } = load();
  const n = resolve(dep, q);
  const depth = flagNumber("--depth", 3);
  const includeHelpful = !argv.includes("--required-only");
  const hits = dep.prerequisites(n.id, { depth, includeHelpful });
  const text = hits.length
    ? [
        `# 「${n.name}」的前置知识（深度 ≤ ${depth}${includeHelpful ? "" : "，只看必需"}）：${hits.length} 个`,
        ``,
        ...hits.map((h) => `${nodeLine(dep, h)} ｜ 深度 ${h.depth} ｜ ${edgeName(h.type)}${h.via ? ` ｜ 经由 ${(dep.nodeById.get(h.via) || {}).name || h.via}` : ""}`),
      ].join("\n")
    : `「${n.name}」在深度 ${depth} 内没有前置知识 —— 它是基础节点。`;
  out({
    text,
    node: { id: n.id, name: n.name },
    prerequisites: hits.map((h) => ({ ...h, subject: (dep.nodeById.get(h.id) || {}).subject })),
  });
}

function cmdDependents() {
  const q = positional().join(" ");
  if (!q) fail("用法：query.mjs dependents <名称或ID> [--depth N] [--required-only]", 1);
  const { dep } = load();
  const n = resolve(dep, q);
  const depth = flagNumber("--depth", 2);
  const includeHelpful = !argv.includes("--required-only");
  const hits = dep.dependents(n.id, { depth, includeHelpful });
  const text = hits.length
    ? [
        `# 依赖「${n.name}」的后续知识（深度 ≤ ${depth}）：${hits.length} 个`,
        ``,
        ...hits.map((h) => `${nodeLine(dep, h)} ｜ 深度 ${h.depth} ｜ ${edgeName(h.type)}`),
      ].join("\n")
    : `「${n.name}」没有后继知识 —— 它是末端节点。`;
  out({
    text,
    node: { id: n.id, name: n.name },
    dependents: hits.map((h) => ({ ...h, subject: (dep.nodeById.get(h.id) || {}).subject })),
  });
}

function cmdPath() {
  const args = positional();
  if (args.length < 2) fail("用法：query.mjs path <起点> <目标>", 1);
  const { dep } = load();
  const a = resolve(dep, args[0]);
  const b = resolve(dep, args[1]);
  const p = dep.path(a.id, b.id);
  if (!p) {
    const plan = dep.learningPlan([a.id], b.id);
    const text =
      `「${a.name}」不是「${b.name}」的前置，两者之间没有有向学习路径。\n` +
      (plan && plan.missing.length
        ? `「${b.name}」的必需前置还缺 ${plan.missing.length} 个：${plan.missing.slice(0, 8).map((m) => m.name).join("、")}…`
        : "");
    out({ text, found: false, from: a.id, to: b.id });
    return;
  }
  const steps = p.nodes.map((n, i) => `${i + 1}. ${n.name}（\`${n.id}\`）`);
  out({
    text: [`# 学习路径：${a.name} → ${b.name}（${p.ids.length - 1} 步 / ${p.ids.length} 个节点）`, "", ...steps].join("\n"),
    found: true,
    path: p.nodes.map((n) => ({ id: n.id, name: n.name })),
  });
}

function cmdPlan() {
  const q = positional().join(" ");
  if (!q) fail(`用法：query.mjs plan <目标> [--known "已掌握A,已掌握B"]`, 1);
  const { dep } = load();
  const target = resolve(dep, q);
  const knownRaw = flagValue("--known") || "";
  const known = [];
  for (const name of knownRaw.split(/[,，]/).map((s) => s.trim()).filter(Boolean)) {
    const r = dep.getNode(name);
    if (r.exact) known.push(r.exact.id);
    else if (r.candidates.length === 1) known.push(r.candidates[0].id);
    else console.error(`⚠️ 忽略无法唯一识别的已掌握项「${name}」`);
  }
  const plan = dep.learningPlan(known, target.id);
  const text = [
    `# 学「${target.name}」还缺什么`,
    ``,
    `- 必需前置共 ${plan.needCount} 个，已具备 ${plan.knownCount} 个，还缺 ${plan.missing.length} 个`,
    ``,
    `## 学习顺序（由基础到目标）`,
    ``,
    ...plan.order.map((item, i) => `${i + 1}. ${item.name}${item.type === "target" ? "（目标）" : `（深度 ${item.depth}）`}`),
  ].join("\n");
  out({ text, plan });
}

function cmdCritical() {
  const { dep } = load();
  const list = dep.criticalNodes({
    limit: flagNumber("--limit", 15),
    subject: flagValue("--subject"),
  });
  const text = [
    `# 关键基础节点（按传递后继数排序）`,
    ``,
    `| # | 知识点 | 学科 | 直接影响 | 总影响 |`,
    `| ---: | --- | --- | ---: | ---: |`,
    ...list.map((c, i) => `| ${i + 1} | ${c.name} | ${subjectName(c.subject)} | ${c.direct} | ${c.total} |`),
  ].join("\n");
  out({ text, nodes: list });
}

function cmdValidate() {
  const { dep } = load();
  const res = dep.validate();
  const s = dep.stats();
  const text = res.ok
    ? `# 校验通过\n\n- 节点 ${s.nodeCount}，边 ${s.edgeCount}，环 0，无悬空边 / 重复 id。`
    : `# 校验失败（${res.issues.length} 个问题）\n\n` + res.issues.map((i) => `- [${i.code}] ${i.message}`).join("\n");
  out({ text, ok: res.ok, issues: res.issues });
  if (!res.ok) process.exit(2);
}

function cmdHelp() {
  console.log(
    [
      "前置依赖地图查询接口",
      "",
      "用法：node dep-map/scripts/query.mjs <命令> [参数] [--json]",
      "",
      "  stats                       数据总览",
      "  search <关键词>             搜索知识点（--subject/--level/--type/--limit）",
      "  node <名称|ID>              单节点完整报告",
      "  prereq <名称|ID>            前置闭包（--depth 3，--required-only）",
      "  dependents <名称|ID>        后继闭包（--depth 2，--required-only）",
      "  path <起点> <目标>          有向学习路径",
      "  plan <目标>                 学目标还缺什么（--known \"A,B\"）",
      "  critical                    关键基础节点（--limit 15，--subject）",
      "  validate                    校验 DAG 合法性",
      "",
      "通用选项：--data <graph.json> 指定地图数据；--json 输出结构化结果",
      "",
      "示例：",
      "  node dep-map/scripts/query.mjs prereq 整数除法计算 --depth 3",
      "  node dep-map/scripts/query.mjs plan 分数除法 --known \"整数除法计算,分数基本概念\"",
      "  node dep-map/scripts/query.mjs path 数数 整数除法计算 --json",
    ].join("\n"),
  );
}

const COMMANDS = {
  stats: cmdStats,
  search: cmdSearch,
  node: cmdNode,
  prereq: cmdPrereq,
  dependents: cmdDependents,
  path: cmdPath,
  plan: cmdPlan,
  critical: cmdCritical,
  validate: cmdValidate,
  help: cmdHelp,
  "--help": cmdHelp,
  "-h": cmdHelp,
};

const fn = COMMANDS[command];
if (!fn) {
  console.error(`未知命令：${command}\n`);
  cmdHelp();
  process.exit(1);
}
fn();
