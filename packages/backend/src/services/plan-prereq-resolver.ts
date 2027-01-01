/**
 * plan-prereq-resolver.ts — 建计划时的**确定性前置来源**（隐式前置探测的落点 4）。
 *
 * 背景（用户 2026-10-03 决策）：引导式学习里，前置知识应由流程自己探测，而不是让 LLM
 * 凭印象写。内置依赖图（`knowledge/*.yaml`）覆盖的学科以图为准；图里没有的知识点，
 * 保留 LLM 自推的前置（但回复里必须声明"图未收录"）。
 *
 * 为什么放在服务层（`LearningPlanService.createPlan` 调用）而不是只靠提示词：
 * 提示词是"建议"，模型可以不听（历史证据：12 个真实用例只有 1 个调了工具）。
 * 放在唯一建计划入口做**确定性回填**，无论模型怎么想，图里有的知识点的前置都来自图。
 *
 * 三档规则：
 *   graph-hit      图里有该节点且有前置 → **并集**：图的前置在前（权威、按 required→helpful 排序），
 *                  LLM 自推中图里没有的概念补在后（保留其发现，见下方"为什么不整体替换"）
 *   graph-base     图里有该节点但零前置 → 空数组（基础节点，不得编造）
 *   graph-absent   图里没有该节点       → 保留 LLM 自推（source=llm-inferred）
 *
 * **为什么不整体替换**（实现期踩坑）：首版按"图命中就丢掉 LLM 全部自推"实现，
 * 结果 `learning-plan-service` 的单测立刻红——它们用**图里存在的目标**（勾股定理）
 * 配**图里没有的合法前置**（角度）。事实是：图的直接前置只是**已登记的**一部分，
 * 并非完备集合；整体替换会让"图登记不全"变成"前置凭空消失"，比不一致更糟。
 * 故取并集：图的结论优先且必然在前，LLM 的额外发现不被抹掉。
 * 回归见 `plan-prereq-resolver.test.ts` 的"并集"用例。
 */

import {
  loadBuiltinKnowledge,
  findKnowledgeNodes,
  knowledgeAliasTarget,
  collectPrerequisites,
  type BuiltinKnowledgeGraph,
  type KnowledgeNode,
} from "./builtin-knowledge-service.js";
import type { PlanPrerequisite } from "@knowledge-world/shared";
import { logInfo, logWarn } from "./logger.js";

/** 前置来源（**不进 plan schema**，只用于日志与测试断言）。 */
export type PrereqSource = "builtin-graph" | "graph-base" | "graph-absent" | "graph-unavailable";

export interface ResolvedPrerequisites {
  readonly prerequisites: PlanPrerequisite[];
  readonly source: PrereqSource;
  /** 图命中的节点 id（未命中为 null）——日志/测试用。 */
  readonly matchedNodeId: string | null;
  /** 图命中时，LLM 自推里"图没提到"而被保留下来的条数（仅 source=builtin-graph 有意义）。 */
  readonly llmExtras?: number;
}

/** 单条前置的 id：用 concept 名（与 LLM 路径的 id 语义一致，且复用合并按 id 对齐）。 */
function prereqEntry(concept: string): PlanPrerequisite {
  return {
    id: concept,
    concept,
    ref: null,
    probe_type: "chat",
    status: "pending",
  } as PlanPrerequisite;
}

/**
 * 目标概念的轻量归一（**基线实测驱动**）。
 *
 * LLM 给学习计划起的 goal_concept 常带虚词，与图里的节点名差一两个字符：
 *   "一元一次方程**的**解法" vs 图 "一元一次方程解法"
 *   "圆的周长**和**面积"     vs 图 "圆的周长与面积"
 *   "学习/学会 分数乘法"      vs 图 "分数乘法"
 * 精确名匹配失败 → 图查不到 → 回填失效。故匹配前先做保守归一。
 */
function normalizeConceptForLookup(raw: string): string {
  let s = raw.trim();
  // 动词前缀（与 learning-planner 的 normalizeGoalConcept 同构）
  s = s.replace(/^(学习|学会|了解|理解|掌握|弄懂|搞懂|系统学习|系统地学习)\s*/u, "");
  // 虚词与修饰（保守：只去这些高频噪声，不做词干化）
  s = s.replace(/[的了]/gu, "");
  s = s.replace(/和/gu, "与");
  s = s.replace(/\s+/gu, "");
  return s.trim();
}

/** 归一后的字符串是否"几乎相同"（用于子串兜底时的收窄）。 */
function looseEqual(a: string, b: string): boolean {
  return normalizeConceptForLookup(a) === normalizeConceptForLookup(b);
}

/**
 * 在图里定位目标概念：精确命中 → 归一后精确命中 → 归一后唯一子串命中。
 * 都失败返回 null（多义也返回 null——多义时无法确定学生指哪个，不该按图回填）。
 */
function locateNode(graph: BuiltinKnowledgeGraph, concept: string): KnowledgeNode | null {
  const found = findKnowledgeNodes(graph, concept);
  if (found.exact) return found.exact;
  // 已知别名未收录时，反向子串可能只捡到句中的其他概念（如“三角形的面积”）。
  if (found.candidates.length > 0 || knowledgeAliasTarget(concept)) return null;

  // 归一后重试（图里精确名匹配不上时）
  const norm = normalizeConceptForLookup(concept);
  if (!norm) return null;
  const all = [...graph.nodes.values()];
  const eq = all.filter((n) => looseEqual(n.name, concept));
  if (eq.length === 1) return eq[0]!;
  if (eq.length > 1) return null;
  // 归一后唯一子串
  const partial = all.filter(
    (n) => normalizeConceptForLookup(n.name).includes(norm) || norm.includes(normalizeConceptForLookup(n.name)),
  );
  return partial.length === 1 ? partial[0]! : null;
}

/**
 * 用内置图解析目标概念的前置。
 *
 * @param goalConcept 目标概念名（LLM 给的名字，允许带"的/和"等虚词——内部会归一后匹配）
 * @param llmPrereqs  LLM 自推的前置。图命中 → 图的前置在前 + 这里图没提到的补在后（并集）；
 *                    图未命中 → 原样保留
 * @param opts.includeHelpful 是否带上 helpful（"建议一起学"）关系，默认 true
 * @param opts.maxItems 上限（防计划膨胀），默认 30
 */
export function resolvePlanPrerequisitesFromGraph(
  graph: BuiltinKnowledgeGraph | null,
  goalConcept: string,
  llmPrereqs: readonly PlanPrerequisite[],
  opts: { includeHelpful?: boolean; maxItems?: number } = {},
): ResolvedPrerequisites {
  const maxItems = opts.maxItems ?? 30;
  if (!graph) {
    // 图不可用（数据文件缺失）：退回 LLM 结果，不阻断建计划
    return { prerequisites: [...llmPrereqs], source: "graph-unavailable", matchedNodeId: null };
  }
  const concept = goalConcept.trim();
  if (!concept) {
    return { prerequisites: [...llmPrereqs], source: "graph-absent", matchedNodeId: null };
  }

  // 命中判定：精确 → 归一后精确 → 归一后唯一子串（应对 LLM 命名变体，见 normalizeConceptForLookup）。
  // 多义（多个候选）**不下结论**——无法确定学生指哪一个，交给 LLM 结果，避免张冠李戴。
  const found = findKnowledgeNodes(graph, concept);
  const node = locateNode(graph, concept);
  if (!node) {
    if (!found.exact && found.candidates.length > 0) {
      logInfo("plan-prereq-resolver: 目标概念多义，保留 LLM 前置（不按图回填）", {
        concept,
        candidates: found.candidates.map((c) => c.id),
      });
    }
    // 图里没有这个知识点 → LLM 自推生效（B 类场景）
    return { prerequisites: [...llmPrereqs], source: "graph-absent", matchedNodeId: null };
  }

  // 用图算前置（depth=1 直接前置；required 必带，helpful 默认也带——它是"建议一起学"的教学信息）
  const hits = collectPrerequisites(graph, node.id, {
    depth: 1,
    includeHelpful: opts.includeHelpful ?? true,
  }).slice(0, maxItems);

  if (hits.length === 0) {
    // 图里有、但零前置 = 基础节点 → 空数组，且**不允许** LLM 的自推顶上来（否则等于纵容编造）
    return { prerequisites: [], source: "graph-base", matchedNodeId: node.id };
  }
  const required = hits.filter((h) => h.type === "required");
  const helpful = hits.filter((h) => h.type === "helpful");
  // 先 required 后 helpful（学习顺序上"必须先学"的排在前面；helpful 是同期印证）
  const fromGraph = [...required, ...helpful].map((h) => prereqEntry(h.name));
  // 并集：图的前置在前（权威），LLM 自推里图没提到的补在后（保留其发现，不抹掉合法前置）。
  // 去重按概念名（含轻量归一，避免"一元一次方程"与"一元一次方程的"这类重复条目）。
  const seen = new Set(fromGraph.map((p) => normalizeConceptForLookup(p.concept)));
  const extra = llmPrereqs.filter((p) => {
    const key = normalizeConceptForLookup(p.concept ?? "");
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const merged = [...fromGraph, ...extra].slice(0, maxItems);
  return { prerequisites: merged, source: "builtin-graph", matchedNodeId: node.id, llmExtras: extra.length };
}

/**
 * 便捷包装：自己加载图（带进程内缓存）后解析。
 * 图加载失败不抛错——建计划不该因为内置数据缺失而失败。
 */
export async function resolvePlanPrerequisites(
  goalConcept: string,
  llmPrereqs: readonly PlanPrerequisite[],
  opts: { includeHelpful?: boolean; maxItems?: number } = {},
): Promise<ResolvedPrerequisites> {
  let graph: BuiltinKnowledgeGraph | null = null;
  try {
    graph = await loadBuiltinKnowledge();
  } catch (err) {
    logWarn("plan-prereq-resolver: 内置依赖图加载失败，保留 LLM 前置", {
      err: err instanceof Error ? err.message : String(err),
    });
  }
  const resolved = resolvePlanPrerequisitesFromGraph(graph, goalConcept, llmPrereqs, opts);
  logInfo("plan-prereq-resolver: 前置解析完成", {
    goalConcept,
    source: resolved.source,
    matched: resolved.matchedNodeId,
    count: resolved.prerequisites.length,
    llmCount: llmPrereqs.length,
  });
  return resolved;
}
