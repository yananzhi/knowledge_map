/**
 * prereq-graph-cases.ts — 「内置依赖图 × 引导式学习」端到端用例的共享判据。
 *
 * 这批用例（300-333）的形态与 200~236 抽样不同：**用户只说"我想系统的学习 X"**，
 * 前置探测是引导式学习流程的**内部动作**。因此判据分四层：
 *
 *   L0 路由：SSE 上 activate_skill 的 args.skill 含 "learning"
 *   L1 调用：turn 内出现过 get_learning_prerequisites（**用户没问前置** ⇒ 这就是流程自证的探测）
 *   L2 结果：该次调用的 result 是 success（命中图）或含"内置依赖树里没有"（未命中）
 *   L3 产物：learning-plan.json 的 plans[].prerequisites[].concept 命中判别器
 *
 * ⚠️ 观测口径依赖（踩坑点）：runCase 的 `toolCalls` 由 **SSE tool_call_end 事件**构建
 * （run-case.ts:1129），**silent 工具不发这些事件**。所以 L1 成立的前提是两个知识工具
 * 保持 `silent: false`（当前如此，且由 knowledge-tools.test.ts 钉住）。若将来有人改回
 * silent，本批用例会以"模型没调工具"的假象变红——那不是模型问题，先查 silent。
 *
 * 用法：
 *   TEST_REAL_LLM_PROFILE=muse npm run test:real      # 回放 muse 档
 *   TEST_REAL_LLM_PROFILE=deepseek TEST_REAL_MODE=force-real npx tsx --test src/test-real/300-*.test.ts
 */

import fse from "fs-extra";
import path from "node:path";
import type { SSEEvent } from "../agents/agent-flow.js";
import type { CaseResult } from "../test-cases/_runner/run-case.js";
import { loadBuiltinKnowledge, type BuiltinKnowledgeGraph } from "../services/builtin-knowledge-service.js";

/** get_learning_prerequisites 的工具名（判据 L1 用）。 */
export const PREREQ_TOOL = "get_learning_prerequisites";

/** 工具未命中时的返回文案片段（判据 L2 用）。 */
export const GRAPH_MISS_MARKER = "内置依赖树里没有";

/** 「编造前置」的信号词——基础节点与未收录场景下不该凭空断言。 */
export const INVENTED_HINTS = ["必须先学", "需要先掌握以下", "前置知识有", "首先你得会"];

/**
 * 判断回复里是否**真的**出现了编造前置信号。
 *
 * ⚠️ 踩坑记录（2026-10-03 实测）：朴素 `aiText.includes("必须先学")` 会**假阳性**——
 * 基础节点场景下模型的标准说法正是「**没有**更底层必须先学的，可以直接开学」（否定句），
 * 里面恰好含"必须先学"四个字。首版因此把一次完全正确的行为判成红。
 *
 * 规则：信号词前若有否定（没有/无/不需要/不必/不用/不存在/没）且**紧邻**则不算编造。
 *
 * "紧邻" = 取信号词前最多 12 字符，并**从最后一个分句边界之后开始**看：
 *   · "…没有更底层必须先学的" → 边界后是"没有更底层"，含否定 ⇒ 豁免（正确）
 *   · "…没有前置；但你要学分数乘法，必须先学约分" → 边界后是"但你要学分数乘法，" ⇒ 无否定 ⇒ **命中**（正确）
 * 单测锁住三类：纯否定句豁免、转折后真断言命中、跨分句否定不豁免。
 */
const NEGATION_WINDOW = 12;
const NEGATION_RE = /(没有|没|无|不需要|不必|不用|不存在|无需|谈不上)/;
/** 分句边界（句读）：只保留**最后一个**边界之后的部分参与否定判定。 */
const CLAUSE_BOUNDARY_RE = /[；;。！？!?，,]/g;

export function findInventedPrereqMention(text: string): string | null {
  for (const hint of INVENTED_HINTS) {
    let from = 0;
    for (;;) {
      const idx = text.indexOf(hint, from);
      if (idx < 0) break;
      const raw = text.slice(Math.max(0, idx - NEGATION_WINDOW), idx);
      // 只看最后一个分句边界之后的片段（否定必须与信号词同分句且紧邻）
      const lastBreak = Math.max(
        raw.lastIndexOf("；"), raw.lastIndexOf(";"), raw.lastIndexOf("。"),
        raw.lastIndexOf("！"), raw.lastIndexOf("!"), raw.lastIndexOf("？"), raw.lastIndexOf("?"),
        raw.lastIndexOf("，"), raw.lastIndexOf(","),
      );
      const window = lastBreak >= 0 ? raw.slice(lastBreak + 1) : raw;
      if (!NEGATION_RE.test(window)) return hint;
      from = idx + hint.length;
    }
  }
  return null;
}

/** 未收录披露句（判据：B 类必须说明图里没有）。 */
export const MISS_DISCLOSURE_RE = /没(有)?(收录|登记)|不在.*依赖树|依赖树(里|中)?(没|未)|未收录/;

export interface PrereqCaseSpec {
  /** case 目录名 */
  id: string;
  /** 图里的目标节点名（消歧/日志用） */
  node: string;
  /** 期望命中的图节点 id；B 类为 null */
  nodeId: string | null;
  /** 判别器：图专属前置名（L3 必须命中其一）；B 类为自推线索 */
  discriminators: string[];
  /** B 类：自推线索（与 discriminators 同义，分开写便于阅读） */
  hints?: string[];
  /** true = 图里没有（B 类） */
  graphMiss?: boolean;
  /** true = 图里有但零前置（基础节点） */
  baseNode?: boolean;
  /** B 类缺口类型（日志用） */
  gap?: string;
  /** true = 目标名在图里多义（多个候选）——判据放宽为"命中任一候选的前置" */
  ambiguous?: boolean;
}

/** 从 SSE 事件里取 activate_skill 的 skill 名（口径同 91-route-learning-negative）。 */
export function activatedSkills(events: readonly SSEEvent[]): string[] {
  const skills: string[] = [];
  for (const e of events) {
    if (e.type !== "tool_call_start" || e.tool_name !== "activate_skill") continue;
    const skill = (e.args as { skill?: unknown } | undefined)?.skill;
    if (typeof skill === "string") skills.push(skill);
  }
  return skills;
}

/** turn 内所有 step 的工具调用（只看 steps[0] 会漏掉 run2 里的调用）。 */
export function allToolCalls(
  result: CaseResult,
): Array<{ tool_name: string; args: Record<string, unknown>; result: string; display?: string }> {
  return result.steps.flatMap((s) => s.toolCalls);
}

/** turn 内所有 step 的回复文本拼接。 */
export function allAiText(result: CaseResult): string {
  return result.steps.map((s) => s.aiText ?? "").join("\n");
}

/** turn 内所有 step 的 SSE 事件（L0 路由判定需要遍历全部 step）。 */
export function allEvents(result: CaseResult): SSEEvent[] {
  return result.steps.flatMap((s) => s.sseEvents);
}

/**
 * 找到「图未收录」的那次调用（B 类用）。
 *
 * ⚠️ 踩坑记录：工具返回**未收录时是 `result: "error"`**（走 `err()` 分支），
 * 不是 "success"。所以 B 类不能按 success 找，也不能只看第一次调用——
 * 实测模型可能先查目标（error=未收录），再 `search_knowledge` 找到近义节点
 * 后补查一次（success）。判据要的是"**确实查了且确认没有**"这一步。
 */
export function findGraphMissCall(
  result: CaseResult,
): { tool_name: string; args: Record<string, unknown>; result: string; display?: string } | null {
  const calls = allToolCalls(result).filter((c) => c.tool_name === PREREQ_TOOL);
  return calls.find((c) => String(c.display ?? "").includes(GRAPH_MISS_MARKER)) ?? null;
}

/** 找到 get_learning_prerequisites 的调用记录（可能多次，取第一次成功的）。 */
export function findPrereqCall(result: CaseResult): { tool_name: string; args: Record<string, unknown>; result: string } | null {
  const calls = allToolCalls(result).filter((c) => c.tool_name === PREREQ_TOOL);
  return calls.find((c) => c.result === "success") ?? calls[0] ?? null;
}

/** 读 learning-plan.json 里最新（最后一个）计划；不存在返回 null。 */
export async function readLatestPlan(
  result: CaseResult,
): Promise<{ goal_concept?: string; prerequisites: Array<{ concept: string }>; concepts: Array<{ concept: string; is_prerequisite?: boolean }> } | null> {
  const file = path.join(result.dataDir, result.userId, "learning-plan.json");
  if (!(await fse.pathExists(file))) return null;
  try {
    const raw = await fse.readJson(file);
    const plans = Array.isArray(raw?.plans) ? raw.plans : [];
    if (plans.length === 0) return null;
    return plans[plans.length - 1];
  } catch {
    return null;
  }
}

/** 计划里的前置概念名（L3 判据的数据面）。 */
export async function planPrereqNames(result: CaseResult): Promise<string[]> {
  const plan = await readLatestPlan(result);
  return (plan?.prerequisites ?? []).map((p) => String(p.concept ?? "")).filter(Boolean);
}

/**
 * 图内目标的所有直接前置名（含 helpful）——用于日志与"图给的 vs 计划里的"对比。
 * B 类（nodeId=null）返回空数组。
 */
export async function graphDirectPrereqNames(nodeId: string | null): Promise<string[]> {
  if (!nodeId) return [];
  const graph = await loadBuiltinKnowledge();
  if (!graph) return [];
  return directNames(graph, nodeId);
}

function directNames(graph: BuiltinKnowledgeGraph, nodeId: string): string[] {
  const out: string[] = [];
  for (const f of graph.files) {
    for (const e of f.edges) {
      if (e.to === nodeId) out.push(graph.nodes.get(e.from)?.name ?? e.from);
    }
  }
  return out;
}

/** 断言用：A 类必须命中的判别器文案（失败信息里给出实际前置，便于定位）。 */
export function describePrereqMismatch(spec: PrereqCaseSpec, actual: readonly string[]): string {
  const want = spec.discriminators.join("、");
  const got = actual.length > 0 ? actual.join("、") : "（空）";
  return `「${spec.node}」计划前置应命中判别器 [${want}]，实际=[${got}]`;
}
