/**
 * knowledge-multi-agent-review.ts —— 多 Agent 串行审查（用户指定的 4 个维度）。
 *
 * 与工件式审查互补：工件审查是"深挖单个知识点"，本脚本是"横向扫全局"。
 *
 * 四个 Agent **串行**执行，前一个的结论作为后一个的输入：
 *   ① 抽查前置：随机抽 N 个节点，按"移除测试"核对每条**直接前置边**是否真必要
 *   ② 抽查后置：随机抽 N 个节点，核对"该依赖它的节点"是否漏了谁（反向查漏）
 *   ③ skill 覆盖：逐 concept 检查是否有配对 skill；skill 是否"可单独教"
 *   ④ **模拟学习（最终验收）**：扮演"我要学 X"，用工具查前置链，判断
 *      "是否前置都学会了还是学不会 X" ⇒ 说明缺前置
 *
 * 用法：
 *   node --import tsx packages/backend/scripts/knowledge-multi-agent-review.ts \
 *     [--n 6] [--llm "open go muse-spark-1.3-contributor"] [--seed N]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { generateText } from "ai";
import { createModel, type LLMConfig } from "../src/services/llm/llm.js";
import {
  loadBuiltinKnowledge,
  collectPrerequisites,
  type BuiltinKnowledgeGraph,
  type KnowledgeNode,
} from "../src/services/builtin-knowledge-service.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backendRoot = path.resolve(__dirname, "..");
dotenv.config({ path: path.resolve(backendRoot, "..", "..", ".env") });

type Model = ReturnType<typeof createModel>;

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function pick<T>(arr: T[], n: number, seed: number): T[] {
  const rnd = mulberry32(seed);
  const pool = [...arr];
  const out: T[] = [];
  while (out.length < n && pool.length > 0) out.push(pool.splice(Math.floor(rnd() * pool.length), 1)[0]!);
  return out;
}

async function ask(model: Model, system: string, prompt: string): Promise<string> {
  const r = await generateText({ model, system, prompt, maxOutputTokens: 8192 } as Parameters<typeof generateText>[0]);
  return r.text ?? "";
}
function extractJson<T>(t: string): T | null {
  const f = /```(?:json)?\s*([\s\S]*?)```/.exec(t);
  const c = f ? f[1]! : t;
  const s = c.indexOf("{"), e = c.lastIndexOf("}");
  if (s < 0 || e <= s) return null;
  try { return JSON.parse(c.slice(s, e + 1)) as T; } catch { return null; }
}

const nameOf = (g: BuiltinKnowledgeGraph, id: string): string => g.nodes.get(id)?.name ?? id;

// ---------------------------------------------------------------------------
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const getArg = (flag: string, dflt: string): string => {
    const i = args.indexOf(flag);
    return i >= 0 && args[i + 1] ? args[i + 1]! : dflt;
  };
  const llmName = getArg("--llm", "open go muse-spark-1.3-contributor");
  const devConfigPath = getArg("--dev-config", "D:/work_dir/knowledge_map/packages/backend/data/default/config.json");
  const subject = getArg("--subject", "mathematics");
  const n = Number(getArg("--n", "6"));
  const seed = Number(getArg("--seed", "20261002"));

  const devCfg = JSON.parse(fs.readFileSync(devConfigPath, "utf8")) as { llms?: Record<string, LLMConfig> };
  const entry = devCfg.llms?.[llmName];
  if (!entry) { console.error(`dev 配置无「${llmName}」`); process.exit(1); }
  console.log(`LLM: ${entry.protocol} / ${entry.model}`);
  const model = createModel(entry);

  const graph = await loadBuiltinKnowledge();
  if (!graph) { console.error("找不到内置知识目录"); process.exit(1); }
  const nodes = [...graph.nodes.values()].filter((x) => (graph.fileOf.get(x.id) ?? "").startsWith(subject));
  console.log(`学科 ${subject}：${nodes.length} 个节点，每维度抽 ${n} 个，seed=${seed}\n`);

  const report: Record<string, unknown> = { llm: entry.model, seed, n, subject };

  // ---------------- Agent ① 抽查前置 ----------------
  console.log("=".repeat(60));
  console.log("Agent ① 抽查前置（每条直接前置边是否真必要）");
  console.log("=".repeat(60));
  const withPre = nodes.filter((x) => (graph.prerequisites.get(x.id) ?? []).length > 0);
  const sample1 = pick(withPre, n, seed);
  const a1: unknown[] = [];
  for (const node of sample1) {
    const preIds = graph.prerequisites.get(node.id) ?? [];
    const preNames = preIds.map((id) => nameOf(graph, id));
    const txt = await ask(
      model,
      "你是数学课程论评审专家，只判断前置的必要性。",
      `知识点「${node.name}」（${node.level ?? ""}）：${node.description ?? ""}
内置依赖图列出的**直接前置**：${preNames.join("、") || "（无）"}

请对每条直接前置做**移除测试**：假设学生完全不会 X，他还能不能学会「${node.name}」？
能 ⇒ 不是必要前置（应为 helpful 或删除）；不能 ⇒ 保留。

输出 JSON：
{"verdicts":[{"prereq":"X","necessary":true,"reason":"…"}],"missing":["图里没列但实为必要的前置名"]}`,
    );
    const parsed = extractJson<{ verdicts?: { prereq?: string; necessary?: boolean; reason?: string }[]; missing?: string[] }>(txt);
    const unnecessary = (parsed?.verdicts ?? []).filter((v) => v && v.necessary === false);
    const missing = (parsed?.missing ?? []).filter((m) => typeof m === "string" && m.trim());
    console.log(`  【${node.name}】前置 ${preNames.length} 条 → 非必要 ${unnecessary.length} / 疑似漏 ${missing.length}`);
    for (const u of unnecessary) console.log(`     非必要: ${u.prereq} — ${String(u.reason ?? "").slice(0, 70)}`);
    for (const m of missing) console.log(`     疑似漏: ${m}`);
    a1.push({ node: node.name, prereqs: preNames, unnecessary, missing });
  }
  report.agent1_checkPrereqs = a1;

  // ---------------- Agent ② 抽查后置 ----------------
  console.log("\n" + "=".repeat(60));
  console.log("Agent ② 抽查后置（谁该依赖它但没连）");
  console.log("=".repeat(60));
  const sample2 = pick(nodes, n, seed + 1);
  const a2: unknown[] = [];
  for (const node of sample2) {
    const depNames = (graph.dependents.get(node.id) ?? []).map((id) => nameOf(graph, id));
    // 给一批"同领域候选"让它判断是否该依赖本节点
    const sameLevel = nodes.filter((x) => x.level === node.level && x.id !== node.id).map((x) => x.name);
    const txt = await ask(
      model,
      "你是数学课程论评审专家，只判断依赖关系的完整性。",
      `知识点「${node.name}」（${node.level ?? ""}）：${node.description ?? ""}
内置依赖图里，**依赖它的节点**有：${depNames.join("、") || "（无）"}

下面是同学段的部分知识点，请判断其中**哪些其实应该以「${node.name}」为前置**（学它必须先会本知识点），
但内置图里**没有**列出来（即漏了这条边）。
只列真正必要的（移除测试：不会本知识点就学不会它），不要凑数。

候选：${sameLevel.join("、")}

输出 JSON：{"shouldDependOnIt":["候选里的名字"],"reason":"…"}`,
    );
    const parsed = extractJson<{ shouldDependOnIt?: string[]; reason?: string }>(txt);
    const missingDeps = (parsed?.shouldDependOnIt ?? []).filter((x) => typeof x === "string" && x.trim());
    console.log(`  【${node.name}】当前被 ${depNames.length} 个节点依赖 → 疑似漏 ${missingDeps.length} 个`);
    if (missingDeps.length) console.log(`     ${missingDeps.join("、")}`);
    a2.push({ node: node.name, dependents: depNames, shouldDependOnIt: missingDeps, reason: parsed?.reason });
  }
  report.agent2_checkDependents = a2;

  // ---------------- Agent ③ skill 覆盖 ----------------
  console.log("\n" + "=".repeat(60));
  console.log("Agent ③ skill 覆盖（每个 concept 是否有可单独教的配对 skill）");
  console.log("=".repeat(60));
  const famOf = (id: string): string => { const s = id.split("."); return s.length > 2 ? s.slice(0, -1).join(".") : id; };
  const fams = new Map<string, KnowledgeNode[]>();
  for (const x of nodes) {
    const f = famOf(x.id);
    if (!fams.has(f)) fams.set(f, []);
    fams.get(f)!.push(x);
  }
  // 抽 n 个"有 concept 的族"深度检查
  const famsWithConcept = [...fams.entries()].filter(([, m]) => m.some((x) => x.type === "concept"));
  const sample3 = pick(famsWithConcept, n, seed + 2);
  const a3: unknown[] = [];
  for (const [fam, members] of sample3) {
    const list = members.map((x) => `[${x.type === "skill" ? "技能" : "概念"}] ${x.name}：${x.description ?? ""}`).join("\n");
    const txt = await ask(
      model,
      "你是数学教研专家，评估「概念—技能」配套与可教性。",
      `下面是内置依赖图里同一族（${fam}）的知识点：

${list}

请评估：
1. 每个**概念**是否都有对应的**技能**（可单独练的东西）？缺的列出来。
2. 现有每个**技能**是否"假设前置已掌握时能单独教"（有明确可练的操作，不是空泛）？不合格的列出。

判据：技能要能"出题练"（如"会计算…""会判定…"），不能只是把概念换个说法。

输出 JSON：{"conceptsWithoutSkill":["概念名"],"weakSkills":[{"name":"技能名","why":"…"}]}`,
    );
    const parsed = extractJson<{ conceptsWithoutSkill?: string[]; weakSkills?: { name?: string; why?: string }[] }>(txt);
    const noSkill = (parsed?.conceptsWithoutSkill ?? []).filter((x) => typeof x === "string");
    const weak = parsed?.weakSkills ?? [];
    console.log(`  【${fam}】${members.length} 个节点 → 缺技能的概念 ${noSkill.length} / 偏弱的技能 ${weak.length}`);
    if (noSkill.length) console.log(`     缺技能: ${noSkill.join("、")}`);
    for (const w of weak) console.log(`     偏弱: ${w.name} — ${String(w.why ?? "").slice(0, 60)}`);
    a3.push({ family: fam, members: members.map((m) => `${m.name}(${m.type})`), conceptsWithoutSkill: noSkill, weakSkills: weak });
  }
  report.agent3_skillCoverage = a3;

  // ---------------- Agent ④ 模拟学习（最终验收） ----------------
  console.log("\n" + "=".repeat(60));
  console.log("Agent ④ 模拟学习（最终验收：前置齐了还会不会学不会）");
  console.log("=".repeat(60));
  const sample4 = pick(withPre, n, seed + 3);
  const a4: unknown[] = [];
  for (const node of sample4) {
    const hits = collectPrerequisites(graph, node.id, { depth: 10 });
    const chain = hits.map((h) => `${"  ".repeat(Math.min(h.depth - 1, 4))}depth${h.depth} ${h.name}`).join("\n");
    const txt = await ask(
      model,
      "你在模拟一个学生用学习软件学数学。你只能看到软件给出的前置清单。",
      `我想学「${node.name}」（${node.level ?? ""}）。${node.description ?? ""}

软件通过内置依赖树给出的**前置清单**（depth=1 是直接前置，越深越基础）：
${chain || "（软件说：没有已登记的前置）"}

请你扮演这个学生，回答：
1. 如果我把上面清单里的知识**全部学会**，我能不能学会「${node.name}」？
2. 如果不能，**还缺什么前置**（清单里没列、但我实际必须会的）？给出具体知识名 + 为什么必须。
3. 清单里有没有"其实不必要"的（学了也白学）？

输出 JSON：{"canLearn":true/false,"stillMissing":["…"],"unnecessary":["…"],"reason":"…"}`,
    );
    const parsed = extractJson<{ canLearn?: boolean; stillMissing?: string[]; unnecessary?: string[]; reason?: string }>(txt);
    const stillMissing = (parsed?.stillMissing ?? []).filter((x) => typeof x === "string" && x.trim());
    const unnecessary = (parsed?.unnecessary ?? []).filter((x) => typeof x === "string" && x.trim());
    const ok = parsed?.canLearn !== false;
    console.log(`  ${ok ? "✓" : "⚠"} 【${node.name}】前置 ${hits.length} 个 → ${ok ? "能学会" : "仍学不会"}；仍缺 ${stillMissing.length} / 多余 ${unnecessary.length}`);
    for (const m of stillMissing) console.log(`     仍缺: ${m}`);
    for (const u of unnecessary) console.log(`     多余: ${u}`);
    a4.push({ node: node.name, prereqCount: hits.length, canLearn: ok, stillMissing, unnecessary, reason: parsed?.reason });
  }
  report.agent4_simulateLearning = a4;

  // ---------------- 报告 ----------------
  const outDir = path.join(backendRoot, "src", "test-real", "audit-reports");
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outFile = path.join(outDir, `multi-agent-review-${stamp}.json`);
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2), "utf8");

  console.log("\n================ 汇总 ================");
  const cnt = (arr: unknown[], picker: (x: never) => number): number => arr.reduce((s, x) => s + picker(x as never), 0);
  console.log(`① 前置抽查：非必要 ${cnt(a1, (x: { unnecessary: unknown[] }) => x.unnecessary.length)} 条 / 疑似漏 ${cnt(a1, (x: { missing: unknown[] }) => x.missing.length)} 条`);
  console.log(`② 后置抽查：疑似漏 ${cnt(a2, (x: { shouldDependOnIt: unknown[] }) => x.shouldDependOnIt.length)} 条`);
  console.log(`③ skill 覆盖：缺技能的概念 ${cnt(a3, (x: { conceptsWithoutSkill: unknown[] }) => x.conceptsWithoutSkill.length)} 个 / 偏弱技能 ${cnt(a3, (x: { weakSkills: unknown[] }) => x.weakSkills.length)} 个`);
  console.log(`④ 模拟学习：仍学不会 ${a4.filter((x) => !(x as { canLearn: boolean }).canLearn).length} / ${a4.length} 个节点`);
  console.log(`报告：${outFile}`);
}

await main();
