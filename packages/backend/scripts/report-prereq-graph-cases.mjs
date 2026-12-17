#!/usr/bin/env node
/**
 * report-prereq-graph-cases.mjs — 汇总 A/B/C 三类用例的实测结果（读盘，不再打真机）。
 *
 * 判据与测试文件同口径，输出一张矩阵：
 *   learning=是否激活Skill  prereq=是否查图  miss=是否确认未收录  plan=是否建计划
 *   planPrereq=计划里的前置名（A 类应与图一致；B 类应是自推/或改写后的近义节点）
 *
 * 用法：node --import tsx packages/backend/scripts/report-prereq-graph-cases.mjs [--dir data-test]
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadBuiltinKnowledge, collectPrerequisites } from "../src/services/builtin-knowledge-service.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..", "..", "..");
const argv = process.argv.slice(2);
const dirArg = argv.indexOf("--dir");
const DATA_ROOT = path.join(ROOT, dirArg >= 0 ? argv[dirArg + 1] : "data-test");

const IDS = fs
  .readdirSync(DATA_ROOT, { withFileTypes: true })
  .filter((d) => d.isDirectory() && /^3[0-3][0-9]-prereq/.test(d.name))
  .map((d) => d.name)
  .sort();

const graph = await loadBuiltinKnowledge();

/** 建计划里 goal_concept 对应的图节点直接前置名（找不到返回 null）。 */
function graphPrereqs(goalConcept) {
  if (!graph || !goalConcept) return null;
  const nodes = [...graph.nodes.values()];
  const node =
    nodes.find((n) => n.name.trim() === goalConcept.trim()) ??
    nodes.find((n) => n.name.includes(goalConcept) || goalConcept.includes(n.name));
  if (!node) return null;
  return collectPrerequisites(graph, node.id, { depth: 1, includeHelpful: true }).map((h) => h.name);
}

function readPlan(caseDir) {
  // data-test/<caseId>/<userId>/learning-plan.json
  const users = fs.readdirSync(caseDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  for (const u of users) {
    const f = path.join(caseDir, u.name, "learning-plan.json");
    if (!fs.existsSync(f)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(f, "utf8"));
      const plans = Array.isArray(raw.plans) ? raw.plans : [];
      if (plans.length > 0) return plans[plans.length - 1];
    } catch {
      /* 损坏跳过 */
    }
  }
  return null;
}

/** 递归收集目录下所有文件。 */
function walkFiles(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkFiles(p, out);
    else if (e.isFile()) out.push(p);
  }
  return out;
}

/** 从 trace 日志提取流程行为（learning 激活 / 查图 / 确认未收录）。 */
function readTrace(caseDir) {
  const out = { learning: false, prereq: false, miss: false, searched: false };
  for (const u of fs.readdirSync(caseDir, { withFileTypes: true }).filter((d) => d.isDirectory())) {
    const tdir = path.join(caseDir, u.name, "traces");
    if (!fs.existsSync(tdir)) continue;
    for (const f of walkFiles(tdir)) {
      let text;
      try {
        text = fs.readFileSync(f, "utf8");
      } catch {
        continue;
      }
      if (text.includes('"skill":"learning"') || text.includes("Skill「learning」已激活")) out.learning = true;
      if (text.includes('"tool_name":"get_learning_prerequisites"')) {
        out.prereq = true;
        if (text.includes("内置依赖树里没有")) out.miss = true;
      }
      if (text.includes('"tool_name":"search_knowledge"')) out.searched = true;
    }
  }
  return out;
}

console.log(`data root: ${DATA_ROOT}`);
console.log(`cases found: ${IDS.length}\n`);
const header = ["case", "learning", "prereq", "miss", "search", "plan", "goal_concept", "planPrereq", "graphPrereq"];
console.log(header.join("\t"));

for (const id of IDS) {
  const caseDir = path.join(DATA_ROOT, id);
  const trace = readTrace(caseDir);
  const plan = readPlan(caseDir);
  const goalConcept = plan?.goal_concept ?? "";
  const planPrereq = (plan?.prerequisites ?? []).map((p) => p.concept).join("、");
  const gp = graphPrereqs(goalConcept);
  console.log(
    [
      id,
      trace.learning ? "Y" : "-",
      trace.prereq ? "Y" : "-",
      trace.miss ? "Y" : "-",
      trace.searched ? "Y" : "-",
      plan ? "Y" : "-",
      goalConcept || "(无)",
      planPrereq || "(空)",
      gp === null ? "(图无此节点)" : gp.join("、") || "(图零前置)",
    ].join("\t"),
  );
}
