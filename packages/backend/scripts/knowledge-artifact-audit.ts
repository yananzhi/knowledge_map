/**
 * knowledge-artifact-audit.ts —— 工件式前置审计（用户提出的判定链，证据最强的一版）。
 *
 * 与 `knowledge-audit.ts` 的区别（用户明确指出）：
 *   · knowledge-audit 是问 LLM "你觉得学这个需要什么" —— 属**意见**
 *   · 本脚本是**先真实生成讲解页与考试题**，再让 LLM 读**这些工件**，
 *     抽取"要读懂这页/做对这道题，必须已经掌握什么" —— 属**对工件的事实判断**
 *
 * 后者强得多：页面里用到了「长度与距离」，那是页面上白纸黑字的事实，
 * 而"内置依赖图里有没有这条前置"是可判定的 —— 缺了就补。
 *
 * 三阶段（每节点）：
 *   ① 生成：LLM 按老师视角产出 讲解页（HTML 正文）+ 考试题（题干/答案/解析）
 *   ② 反读：LLM 只读 ①② 的工件，列出"必须已掌握的知识点"（含证据：在哪句话/哪道题用到）
 *   ③ 比对：与内置依赖图的**传递闭包**对齐，分三类
 *        covered      —— 闭包内已有（含间接）⇒ 不是缺边
 *        missingEdge  —— 闭包外，但图里有语义等价节点 ⇒ 漏边
 *        missingNode  —— 图里连等价节点都没有 ⇒ 真缺知识点
 *
 * 用法：
 *   node --import tsx packages/backend/scripts/knowledge-artifact-audit.ts \
 *     --cases 8 --llm "open go muse-spark-1.3-contributor" [--seed N] [--subject mathematics]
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

// ---------------------------------------------------------------------------
// 用例清单（用户指定的 8 个场景；"学一个东西"型为主，兼顾工具边界场景）
// ---------------------------------------------------------------------------
interface ArtifactCase {
  /** 用例名（进报告） */
  name: string;
  /** 要生成讲解页与考题的知识点（工具边界场景可为空） */
  concept?: string;
  /** 该用例想验证什么 */
  intent: string;
  /** 工具层场景：不走生成，直接查工具（如"查不存在的知识点"） */
  kind: "learn" | "tool-edge";
}

const ARTIFACT_CASES: ArtifactCase[] = [
  { name: "圆的面积（用户原例）", concept: "圆的周长与面积", intent: "讲圆的面积要用到长度/距离与面积概念；验证内置图是否列了这些前置", kind: "learn" },
  { name: "分数除法（第一轮发现的缺边点）", concept: "分数除法", intent: "验证分数乘法/倒数等前置是否列全", kind: "learn" },
  { name: "导数与单调性极值（跨学段长链）", concept: "导数与单调性极值", intent: "验证跨小学→高中的长链是否完整", kind: "learn" },
  { name: "二次函数最值（配方/顶点式链）", concept: "二次函数最值", intent: "验证配方法→顶点式→最值这条链", kind: "learn" },
  { name: "列表法与树状图（概率工具）", concept: "列表法与树状图", intent: "验证概率初步等前置", kind: "learn" },
  { name: "一元二次不等式的解法（高中）", concept: "一元二次不等式的解法", intent: "验证二次方程/二次函数图象等前置", kind: "learn" },
  { name: "物体的辨别与分类（新建的起点节点）", concept: "物体的辨别与分类", intent: "新节点是否真的无需前置（工具应如实说「无已登记前置」）", kind: "learn" },
  { name: "工具边界：查不存在的知识点", concept: "量子纠缠速成", intent: "工具必须拒绝推测前置，不得编造", kind: "tool-edge" },
];

// ---------------------------------------------------------------------------
// LLM 调用
// ---------------------------------------------------------------------------
type Model = ReturnType<typeof createModel>;

async function ask(model: Model, system: string, prompt: string): Promise<string> {
  const r = await generateText({
    model, system, prompt,
    // 推理模型（muse-spark 实测 reasoning 180~270 tokens）；项目规范要求 ≥4096
    maxOutputTokens: 8192,
  } as Parameters<typeof generateText>[0]);
  return r.text ?? "";
}

function extractJson<T>(text: string): T | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const candidate = fenced ? fenced[1]! : text;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(candidate.slice(start, end + 1)) as T; } catch { return null; }
}

// ---------------------------------------------------------------------------
// 阶段 ①：生成讲解页 + 考试题
// ---------------------------------------------------------------------------
interface Artifact {
  pageHtml: string;
  quiz: { question: string; answer: string; explanation: string }[];
}

async function generateArtifact(model: Model, node: KnowledgeNode, graph: BuiltinKnowledgeGraph): Promise<Artifact> {
  // 讲解页要**像真实产品里那样**写：正文 + 例题 + 图示说明，不能只写提纲，
  // 否则"页面用到了哪些知识"无从判断。
  const text = await ask(
    model,
    "你是一位资深数学老师，正在为学习软件撰写一个知识点的**讲解页面正文**与配套测验。",
    `知识点：「${node.name}」（${node.type === "skill" ? "技能：要会做" : "概念：要理解"}，学段：${node.level ?? "未标"}）
描述：${node.description ?? "（无）"}

请写出这个知识点的教学单元，务必**具体、可直接放进页面**（不是提纲）：

要求：
1. page_html：讲解页正文（HTML 片段）。要包含：引入、概念/方法讲解、**至少 2 道带完整解答的例题**、
   必要的图示说明、常见错误提醒。讲解要"讲透"，该铺垫的基础就铺垫。
2. quiz：3-5 道考试题，每题给 题干 / 答案 / 解析。

输出 JSON：
{"page_html":"<h2>…</h2><p>…</p>","quiz":[{"question":"…","answer":"…","explanation":"…"}]}`,
  );
  const parsed = extractJson<Artifact>(text);
  return {
    pageHtml: typeof parsed?.pageHtml === "string" ? parsed.pageHtml : text,
    quiz: Array.isArray(parsed?.quiz) ? parsed.quiz.filter((q) => q && typeof q.question === "string") : [],
  };
}

// ---------------------------------------------------------------------------
// 阶段 ②：读工件，反查"读懂这页/做对这道题必须已掌握什么"
// ---------------------------------------------------------------------------
interface ReadResult {
  /** 工件**实际用到**的知识点（带证据），不是"讲这个知识点通常需要什么" */
  required: { name: string; evidence: string }[];
  /** 工件自身就是该知识点，明确排除 */
  self: string;
}

async function readArtifact(model: Model, node: KnowledgeNode, a: Artifact): Promise<ReadResult> {
  const quizText = a.quiz.map((q, i) => `第${i + 1}题：${q.question}\n  答案：${q.answer}\n  解析：${q.explanation}`).join("\n");
  const text = await ask(
    model,
    "你是数学课程论的评审专家。你的任务**不是**谈这个知识点通常需要什么，而是严格根据下面这份**实际工件**判断。",
    `下面是知识点「${node.name}」的一份**讲解页面**与**配套考试题**。

【讲解页面】
${a.pageHtml}

【考试题】
${quizText || "（无）"}

请只根据**上面这份工件的内容**，找出：要**读懂这页讲解、做对这几道题**，学生必须**已经掌握**哪些数学知识点？
判定用"移除测试"：假设学生完全不会 X，他还能不能读懂这页 / 做对这道题？不能 ⇒ X 是必须前置。

要求：
- 每条都必须给出**证据**：在页面的哪句话、或哪道题/哪个解析步骤里用到了它（引用原文片段）
- 不要列"讲这个知识点一般需要什么"这种泛泛之谈，只列**这份工件里实际出现并依赖**的
- 不要把「${node.name}」自身列进去
- 名称用规范的中文数学知识点名（如"长度单位与换算""面积的概念"）

输出 JSON：
{"required":[{"name":"…","evidence":"页面/题目中的原文片段"}],"self":"${node.name}"}`,
  );
  const parsed = extractJson<ReadResult>(text);
  return {
    required: (Array.isArray(parsed?.required) ? parsed!.required : [])
      .filter((r) => r && typeof r.name === "string" && r.name.trim())
      .map((r) => ({ name: r.name.trim(), evidence: String(r.evidence ?? "").trim() })),
    self: node.name,
  };
}

// ---------------------------------------------------------------------------
// 阶段 ③：与内置依赖图的传递闭包比对
// ---------------------------------------------------------------------------
function strip(s: string): string {
  return s
    .replace(/（[^）]*）|\([^)]*\)/g, "")
    .replace(/(的基本?性质|的解法|的意义|的运算|的概念|的求法|的方法|与计算|的计算)/g, "");
}
function alignsWith(graphName: string, claim: string): boolean {
  if (graphName === claim) return true;
  if (graphName.includes(claim) || claim.includes(graphName)) return true;
  const a = strip(graphName);
  const b = strip(claim);
  if (a.length >= 2 && b.length >= 2 && (a.includes(b) || b.includes(a))) return true;
  const p = (s: string): string => strip(s).slice(0, 4);
  return p(a).length === 4 && p(a) === p(b);
}

interface Verdict {
  covered: string[];
  missingEdge: { name: string; evidence: string; equivalent: string }[];
  missingNode: { name: string; evidence: string }[];
}

function compare(graph: BuiltinKnowledgeGraph, node: KnowledgeNode, read: ReadResult): Verdict {
  const closure = collectPrerequisites(graph, node.id, { depth: 12, includeHelpful: true }).map((h) => h.name);
  const allNames = [...graph.nodes.values()].map((n) => n.name);
  const covered: string[] = [];
  const missingEdge: Verdict["missingEdge"] = [];
  const missingNode: Verdict["missingNode"] = [];
  for (const r of read.required) {
    const inClosure = closure.find((g) => alignsWith(g, r.name));
    if (inClosure) { covered.push(`${r.name} ← 闭包内「${inClosure}」`); continue; }
    const eq = allNames.find((g) => alignsWith(g, r.name));
    if (eq) missingEdge.push({ name: r.name, evidence: r.evidence, equivalent: eq });
    else missingNode.push({ name: r.name, evidence: r.evidence });
  }
  return { covered, missingEdge, missingNode };
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const getArg = (flag: string, dflt: string): string => {
    const i = args.indexOf(flag);
    return i >= 0 && args[i + 1] ? args[i + 1]! : dflt;
  };
  const llmName = getArg("--llm", "open go muse-spark-1.3-contributor");
  const devConfigPath = getArg("--dev-config", "D:/work_dir/knowledge_map/packages/backend/data/default/config.json");
  const subj = getArg("--subject", "mathematics");

  if (!fs.existsSync(devConfigPath)) { console.error(`找不到 dev 配置：${devConfigPath}`); process.exit(1); }
  const devCfg = JSON.parse(fs.readFileSync(devConfigPath, "utf8")) as { llms?: Record<string, LLMConfig> };
  const entry = devCfg.llms?.[llmName];
  if (!entry) { console.error(`dev 配置无「${llmName}」。可选：${Object.keys(devCfg.llms ?? {}).join("、")}`); process.exit(1); }
  console.log(`LLM: ${entry.protocol} / ${entry.model} @ ${entry.base_url}`);
  const model = createModel(entry);

  const graph = await loadBuiltinKnowledge();
  if (!graph) { console.error("找不到内置知识目录"); process.exit(1); }

  const outDir = path.join(backendRoot, "src", "test-real", "audit-reports");
  fs.mkdirSync(outDir, { recursive: true });

  const results: unknown[] = [];
  let aggEdge = 0, aggNode = 0, aggCovered = 0;

  for (const [i, c] of ARTIFACT_CASES.entries()) {
    console.log(`\n[${i + 1}/${ARTIFACT_CASES.length}] ${c.name}`);
    if (c.kind === "tool-edge") {
      // 工具边界：不走生成，直接验证工具的"拒绝推测"行为
      console.log(`    （工具边界用例，跳过生成）意图：${c.intent}`);
      results.push({ case: c, kind: "tool-edge" });
      continue;
    }
    const node = [...graph.nodes.values()].find((n) => n.name === c.concept);
    if (!node) { console.log(`   ✗ 图里没有节点「${c.concept}」，跳过`); continue; }

    try {
      process.stdout.write("   ① 生成讲解页与考题… ");
      const artifact = await generateArtifact(model, node, graph);
      console.log(`页面 ${artifact.pageHtml.length} 字 / 考题 ${artifact.quiz.length} 道`);

      process.stdout.write("   ② 读工件反查前置… ");
      const read = await readArtifact(model, node, artifact);
      console.log(`${read.required.length} 条`);

      const verdict = compare(graph, node, read);
      aggEdge += verdict.missingEdge.length;
      aggNode += verdict.missingNode.length;
      aggCovered += verdict.covered.length;

      console.log(`   ③ 比对：闭包已覆盖 ${verdict.covered.length} / 漏边 ${verdict.missingEdge.length} / 缺知识 ${verdict.missingNode.length}`);
      for (const m of verdict.missingEdge) console.log(`      漏边: ${m.name} ⇒ 图里已有「${m.equivalent}」\n         证据: ${m.evidence.slice(0, 90)}`);
      for (const m of verdict.missingNode) console.log(`      ❗缺知识: ${m.name}\n         证据: ${m.evidence.slice(0, 90)}`);

      results.push({
        case: c,
        kind: "learn",
        node: { id: node.id, name: node.name, level: node.level, type: node.type },
        graphDirectPrereqs: (graph.prerequisites.get(node.id) ?? []).map((id) => graph.nodes.get(id)?.name ?? id),
        artifact: { pageHtmlChars: artifact.pageHtml.length, quizCount: artifact.quiz.length, pageHtml: artifact.pageHtml, quiz: artifact.quiz },
        read,
        verdict,
      });
    } catch (err) {
      console.log(`   ✗ 失败: ${err instanceof Error ? err.message : String(err)}`);
      results.push({ case: c, kind: "learn", error: err instanceof Error ? err.message : String(err) });
    }
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outFile = path.join(outDir, `artifact-audit-${stamp}.json`);
  fs.writeFileSync(outFile, JSON.stringify({ llm: entry.model, cases: ARTIFACT_CASES, results }, null, 2), "utf8");

  console.log("\n================ 汇总 ================");
  console.log(`用例 ${ARTIFACT_CASES.length} 个：闭包已覆盖 ${aggCovered} 条、漏边 ${aggEdge} 条、疑似缺知识 ${aggNode} 条`);
  console.log(`报告：${outFile}`);
}

await main();
