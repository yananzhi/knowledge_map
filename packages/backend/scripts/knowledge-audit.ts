/**
 * knowledge-audit.ts — 依赖图端到端审查（用户提出的"长判断链"）。
 *
 * 判断链（每个节点一遍）：
 *   1. 取该节点的讲解要求与测验要求（由真实 LLM 生成"讲解页大纲 + 测验题"）
 *   2. 反过来问：讲这个知识点、做这些题，**必须先掌握哪些前置知识**？（LLM 抽取）
 *   3. 这些前置是否都在依赖图里列为该节点的前置？（集合比对）
 *   4. 差的边 = 真实缺边（讲解/做题必须用到但图里没列）→ 报告
 *
 * 还产出反向对照：图里列了但"讲这个其实用不到"的边（可疑多余边）。
 *
 * 这是**离线审查脚本**，不进 test 套件（要花真 token、跑得慢）。
 * 用法：
 *   node --import tsx packages/backend/scripts/knowledge-audit.ts [--nodes 10] [--subject mathematics]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { createModel, type LLMConfig } from "../src/services/llm/llm.js";
import { generateText } from "ai";
import {
  loadBuiltinKnowledge,
  collectPrerequisites,
  type BuiltinKnowledgeGraph,
  type KnowledgeNode,
} from "../src/services/builtin-knowledge-service.js";
import { loadTestConfig } from "../src/test-cases/_runner/test-config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backendRoot = path.resolve(__dirname, "..");
// 显式加载仓库根 .env（脚本不走 backend config.ts 的初始化路径）
dotenv.config({ path: path.resolve(backendRoot, "..", "..", ".env") });

/** 固定种子随机：让"随机挑 10 个"可复现（换种子就换一批）。 */
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pickNodes(nodes: KnowledgeNode[], n: number, seed: number): KnowledgeNode[] {
  const rnd = mulberry32(seed);
  const pool = [...nodes];
  const out: KnowledgeNode[] = [];
  while (out.length < n && pool.length > 0) {
    const idx = Math.floor(rnd() * pool.length);
    out.push(pool.splice(idx, 1)[0]!);
  }
  return out;
}

interface AuditResult {
  node: KnowledgeNode;
  /** LLM 认为讲/做这个必须先掌握的知识点（自然语言名）。 */
  requiredPrereqs: { name: string; why: string }[];
  /** 图里已列的直接前置名。 */
  graphPrereqs: string[];
  /**
   * 闭包外的项，分两类：
   *  - missingEdge：图里有语义等价节点但没连边（漏边）
   *  - missingNode：图里连等价节点都没有（可能真缺知识点）
   */
  missing: { name: string; why: string; kind: "missingEdge" | "missingNode" }[];
  /** 已被传递闭包覆盖的（LLM 常把间接前置当直接前置报，这些**不是**缺边）。 */
  covered: string[];
  /** 可疑：图里列了、LLM 说讲这个用不到。 */
  extra: string[];
}

async function askLLM(
  model: ReturnType<typeof createModel>,
  system: string,
  prompt: string,
): Promise<string> {
  const r = await generateText({
    model,
    system,
    prompt,
    // muse-spark 等推理模型会把预算大量花在 reasoning 上（实测 200~270 tokens），
    // 项目规范要求推理模型 maxOutputTokens ≥ 4096，否则思考阶段吃光预算、正文为空。
    maxOutputTokens: 8192,
  } as Parameters<typeof generateText>[0]);
  return r.text ?? "";
}

/** 从 LLM 输出里抠 JSON（容忍 ```json 包裹与前后废话）。 */
function extractJson<T>(text: string): T | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const candidate = fenced ? fenced[1]! : text;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1)) as T;
  } catch {
    return null;
  }
}

/** 单节点审查：生成讲解/测验 → 反查前置 → 与图比对。 */
async function auditNode(
  graph: BuiltinKnowledgeGraph,
  node: KnowledgeNode,
  model: ReturnType<typeof createModel>,
): Promise<AuditResult> {
  const graphPrereqIds = (graph.prerequisites.get(node.id) ?? []).slice();
  const graphPrereqs = graphPrereqIds.map((id) => graph.nodes.get(id)?.name ?? id);

  // 第 1 步：让 LLM 站"老师"角度产出讲解要点 + 测验题
  const teach = await askLLM(
    model,
    "你是一位资深数学老师，负责为学习软件设计一个知识点的教学单元。",
    `知识点：「${node.name}」（类型：${node.type === "skill" ? "技能（要会做）" : "概念（要理解）"}）
描述：${node.description ?? "（无）"}

请设计这个知识点的教学单元，输出 JSON：
{
  "explain_outline": ["讲解要点1", "讲解要点2", ...],   // 讲这个知识点时你实际要讲的内容
  "quiz": ["测验题题干1", ...],                          // 3-5 道配套测验题
  "concepts_used": ["讲解与做题过程中，学生必须已经理解的数学概念/技能名", ...]
}
注意：concepts_used 要写"学生必须先会、否则听不懂或做不出"的知识点，不要写本题自身。`,
  );
  const t = extractJson<{ explain_outline?: string[]; quiz?: string[]; concepts_used?: string[] }>(teach);
  const conceptsUsed = Array.isArray(t?.concepts_used) ? t!.concepts_used.filter((s) => typeof s === "string" && s.trim()) : [];

  // 第 2 步：独立再问一遍"必要条件"（避免第一步只是罗列相关词）
  const reverse = await askLLM(
    model,
    "你是数学课程论的评审专家，只做一件事：判断学习前置的必要性。",
    `知识点：「${node.name}」
讲授它时会讲到的内容：${JSON.stringify(t?.explain_outline ?? [])}
配套测验题：${JSON.stringify(t?.quiz ?? [])}
候选的"学生可能已掌握的知识"：${JSON.stringify(conceptsUsed)}

请逐个判断每个候选是不是**必要前置**（学生完全不会它，就无法听懂讲解或做不出题目）。
用"移除测试"：假设学生完全不会 X，还能不能学会「${node.name}」？不能才算必要前置。

输出 JSON：
{
  "required": [{"name":"X","why":"学生不会X则..."}],   // 必要前置
  "optional": ["Y"]                                      // 只是相关，不必要
}`,
  );
  const rev = extractJson<{ required?: { name?: string; why?: string }[]; optional?: string[] }>(reverse);
  const requiredPrereqs = (Array.isArray(rev?.required) ? rev!.required : [])
    .filter((r) => r && typeof r.name === "string" && r.name.trim())
    .map((r) => ({ name: r.name!.trim(), why: String(r.why ?? "").trim() }));

  // 第 3 步：把 LLM 说的前置名对齐到图里的节点
  //
  // ⚠️ 关键口径（第 11 轮修正）：LLM 报的"缺边"**不能直接采信**，必须与
  // **传递闭包**比对，因为：
  //   ① LLM 会把**间接前置**当作"直接前置"报出来 —— 实测「二元一次方程组解法」报的
  //      6 条里有 4 条（一元一次方程解法/等式性质/有理数四则运算/代数式）**已在闭包内**，
  //      只是隔了一层，不是缺边；
  //   ② LLM 用的**名字与图里的节点名不同**（"有理数的四则运算" vs "有理数加减乘除运算"、
  //      "小括号的含义与混合运算顺序" vs "四则混合运算顺序"），按名字直接比对会误判成缺边。
  // 因此这里分三类：
  //   covered      —— 已被传递闭包覆盖（含间接），**不是缺边**
  //   missingEdge  —— 闭包里没有，但图里有语义等价节点 ⇒ 漏边
  //   missingNode  —— 图里连等价节点都没有 ⇒ 可能真缺知识点（最值得看的一类）
  const closureNames = collectPrerequisites(graph, node.id, { depth: 10, includeHelpful: true }).map((h) => h.name);
  const allNodeNames = [...graph.nodes.values()].map((n) => n.name);
  /** 宽松语义对齐：图里的名字与 LLM 的名字互相包含，或共享足够长的前缀。 */
  const alignsWith = (graphName: string, claim: string): boolean => {
    if (graphName === claim) return true;
    if (graphName.includes(claim) || claim.includes(graphName)) return true;
    // 去修饰词后比较核心词（"…的基本性质/的解法/的意义/的运算"等）
    const strip = (s: string): string =>
      s.replace(/（[^）]*）|\([^)]*\)/g, "").replace(/(的基本?性质|的解法|的意义|的运算|的概念|与解的概念)/g, "");
    const a = strip(graphName);
    const b = strip(claim);
    if (a.length >= 2 && b.length >= 2 && (a.includes(b) || b.includes(a))) return true;
    // 共享前 4 字（如「四则混合运算顺序」vs「小括号的含义与混合运算顺序」）
    const p = (s: string): string => strip(s).slice(0, 4);
    return p(a).length === 4 && p(a) === p(b);
  };

  const missing: { name: string; why: string; kind: "missingEdge" | "missingNode" }[] = [];
  const covered: string[] = [];
  const matchedGraphNames = new Set<string>();
  for (const r of requiredPrereqs) {
    // ① 已被传递闭包覆盖（图里已有这条知识，只是可能隔了一层）
    const inClosure = closureNames.find((g) => alignsWith(g, r.name));
    if (inClosure) {
      covered.push(`${r.name} ← 闭包内「${inClosure}」`);
      const directHit = graphPrereqs.find((g) => alignsWith(g, r.name));
      if (directHit) matchedGraphNames.add(directHit);
      continue;
    }
    // ② 闭包外的等价节点（漏边）
    const equivalent = allNodeNames.find((g) => alignsWith(g, r.name));
    missing.push({
      name: r.name,
      why: r.why,
      kind: equivalent ? "missingEdge" : "missingNode",
    });
    if (equivalent) matchedGraphNames.add(equivalent);
  }
  const extra = graphPrereqs.filter(
    (g) => !matchedGraphNames.has(g) && !requiredPrereqs.some((r) => alignsWith(g, r.name)),
  );

  return { node, requiredPrereqs, graphPrereqs, missing, extra, covered };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const getArg = (flag: string, dflt: string): string => {
    const i = args.indexOf(flag);
    return i >= 0 && args[i + 1] ? args[i + 1]! : dflt;
  };
  const nodeCount = Number(getArg("--nodes", "10"));
  const subject = getArg("--subject", "mathematics");
  const seed = Number(getArg("--seed", "20261001"));

  const cfg = (await loadTestConfig())?.real_llm as LLMConfig | undefined;
  // LLMConfig 字段是下划线风格（api_key / base_url），与 .env 的 LLM_API_KEY 等不同名。
  // --llm "<DEV 配置里的名字>" 可直接复用 dev 环境的 LLM 配置（如 muse-spark-1.3-contributor），
  // 免去把 key 抄进 .env；dev 配置路径由 --dev-config 指定。
  const llmName = getArg("--llm", "");
  const devConfigPath = getArg("--dev-config", "D:/work_dir/knowledge_map/packages/backend/data/default/config.json");
  let devLlm: LLMConfig | undefined;
  if (llmName) {
    if (!fs.existsSync(devConfigPath)) {
      console.error(`找不到 dev 配置：${devConfigPath}`);
      process.exit(1);
    }
    const devCfg = JSON.parse(fs.readFileSync(devConfigPath, "utf8")) as {
      llms?: Record<string, Partial<LLMConfig>>;
      active_llm?: string;
    };
    const entry = devCfg.llms?.[llmName];
    if (!entry) {
      console.error(`dev 配置里没有名为「${llmName}」的 LLM。可选：${Object.keys(devCfg.llms ?? {}).join("、")}`);
      process.exit(1);
    }
    devLlm = entry as LLMConfig;
    console.log(`已从 dev 配置加载 LLM「${llmName}」`);
  }
  const llmConfig: LLMConfig =
    devLlm ??
    cfg ?? ({
      protocol: (process.env.LLM_PROTOCOL as LLMConfig["protocol"]) ?? "anthropic",
      provider: process.env.LLM_PROVIDER ?? "anthropic",
      model: process.env.LLM_MODEL ?? "GLM-5.1",
      api_key: process.env.LLM_API_KEY ?? "",
      base_url: process.env.LLM_BASE_URL ?? "",
    } as LLMConfig);
  if (!llmConfig.api_key) {
    console.error("缺少 LLM 配置：用 --llm 指定 dev 配置里的名字，或配 test-config.json / .env 的 LLM_API_KEY");
    process.exit(1);
  }
  console.log(`LLM: ${llmConfig.protocol} / ${llmConfig.model} @ ${llmConfig.base_url}`);
  const model = createModel(llmConfig);

  const graph = await loadBuiltinKnowledge();
  if (!graph) {
    console.error("找不到内置知识目录");
    process.exit(1);
  }
  const candidates = [...graph.nodes.values()].filter((n) => {
    const file = graph.fileOf.get(n.id) ?? "";
    return file.startsWith(subject);
  });
  console.log(`候选节点：${candidates.length}（学科 ${subject}）`);

  // 分层抽样：优先挑有前置的（能检验已有边），也留一部分无前置的（检验是否真基础）
  const withPrereq = candidates.filter((n) => (graph.prerequisites.get(n.id) ?? []).length > 0);
  const withoutPrereq = candidates.filter((n) => (graph.prerequisites.get(n.id) ?? []).length === 0);
  const wantWith = Math.min(Math.ceil(nodeCount * 0.7), withPrereq.length);
  const wantWithout = Math.min(nodeCount - wantWith, withoutPrereq.length);
  const picked = [
    ...pickNodes(withPrereq, wantWith, seed),
    ...pickNodes(withoutPrereq, wantWithout, seed + 1),
  ];
  console.log(`抽样：${picked.length} 个（有前置 ${wantWith} / 无前置 ${wantWithout}，seed=${seed}）\n`);

  const results: AuditResult[] = [];
  for (const [i, node] of picked.entries()) {
    process.stdout.write(`[${i + 1}/${picked.length}] 审查「${node.name}」... `);
    try {
      const r = await auditNode(graph, node, model);
      results.push(r);
      const me = r.missing.filter((m) => m.kind === "missingEdge").length;
      const mn = r.missing.filter((m) => m.kind === "missingNode").length;
      console.log(`漏边 ${me} / 缺知识 ${mn} / 已覆盖 ${r.covered.length} / 可疑 ${r.extra.length}`);
    } catch (err) {
      console.log(`失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 报告
  const outDir = path.join(backendRoot, "src", "test-real", "audit-reports");
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outFile = path.join(outDir, `knowledge-audit-${stamp}.json`);
  fs.writeFileSync(outFile, JSON.stringify({ seed, nodeCount: picked.length, results }, null, 2), "utf8");

  console.log("\n================ 汇总 ================");
  let totalEdge = 0, totalNode = 0, totalCovered = 0;
  for (const r of results) {
    const me = r.missing.filter((m) => m.kind === "missingEdge");
    const mn = r.missing.filter((m) => m.kind === "missingNode");
    totalEdge += me.length;
    totalNode += mn.length;
    totalCovered += r.covered.length;
    const flag = mn.length > 0 ? "⚠" : me.length > 0 ? "•" : "✓";
    console.log(`${flag} ${r.node.name}（图内直接前置 ${r.graphPrereqs.length}，LLM 报必要前置 ${r.requiredPrereqs.length}）`);
    if (mn.length > 0) {
      for (const m of mn) console.log(`     ❗缺知识: ${m.name} — ${m.why.slice(0, 60)}`);
    }
    if (me.length > 0) {
      for (const m of me) console.log(`     漏边: ${m.name} — ${m.why.slice(0, 60)}`);
    }
    if (r.extra.length > 0) console.log(`     可疑多余: ${r.extra.join("、")}`);
  }
  console.log(`\n共 ${results.length} 个节点：漏边 ${totalEdge} 条、疑似缺知识 ${totalNode} 条、`);
  console.log(`已被图内传递闭包覆盖（LLM 误报为缺边）${totalCovered} 条`);
  console.log(`报告已写入：${outFile}`);
}

await main();
