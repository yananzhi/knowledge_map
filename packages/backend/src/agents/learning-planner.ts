/**
 * learning-planner.ts — 最小实验原型（docs/profile/08-实验原型.md §2）
 *
 * decomposeLearningGoal(goal)：一次 streamText 调用，让 LLM 把"学 X"拆成
 * Plan 骨架（overview + prerequisites + concepts + applications，v2.2 固定模板）。
 *
 * 设计要点：
 * - 一次 streamText（项目约定：部分代理对 generateText 支持差，streamText 通用）
 * - JSON 提取复用 extractJSONObject（围栏/大括号匹配/截断容错）
 * - Zod 结构校验 + 语义校验（depends_on / parent_id / involves 引用必须存在）
 * - 任何失败（网络/非 JSON/结构非法/引用悬空）→ fallback（目标概念本身，isFallback=true），永不抛错
 * - 简单任务关 thinking（anthropic 协议），maxOutputTokens >= 4096
 */

import { streamText } from "ai";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import { z } from "zod";
import {
  type PlanOverview,
  type PlanPrerequisite,
  type LearningConceptEntry,
  type PlanApplication,
  type PlanExtension,
  PlanOverviewSchema,
  PlanPrerequisiteSchema,
  LearningConceptEntrySchema,
  PlanApplicationSchema,
  PlanExtensionSchema,
} from "@knowledge-world/shared";
import { createModel, type LLMConfig } from "../services/llm/llm.js";
import { extractJSONObject } from "./llm-text-utils.js";
import { logInfo, logWarn } from "../services/logger.js";

// ---------------------------------------------------------------------------
// 对外类型
// ---------------------------------------------------------------------------

export interface DecomposeResult {
  /** 目标范围判定（09 §4.1）：too_broad = 学科级/多单元，应走 G2 细化引导而非建 plan */
  goal_scope: "suitable" | "too_broad";
  /** too_broad 时的细化方向建议（教学单元粒度，≤6 条）；suitable 时为空 */
  narrowing_suggestions: string[];
  /** 用途概览（v2.2） */
  overview: PlanOverview;
  /** 前置概念（需先会的更基础概念） */
  prerequisites: PlanPrerequisite[];
  /** 核心知识点（含 id/parent_id/depends_on/is_prerequisite），按学习顺序 */
  concepts: LearningConceptEntry[];
  /** 综合应用题（v2.2） */
  applications: PlanApplication[];
  /** 向外连接（B 方案：当前知识与其他知识的结合点，可选） */
  extensions: PlanExtension[];
  /** true = LLM 失败或输出非法，使用兜底结果（语义 = 视为 suitable 直接开学） */
  isFallback: boolean;
}

export interface DecomposeOptions {
  /** 用户已掌握的概念名（来自 Profile），提示 LLM 不必重复拆 */
  knownConcepts?: string[];
  /** 学生年级/学段（来自 Profile L1，goal_scope 判定参考：同一目标对不同年级范围不同） */
  studentLevel?: string;
  /** 注入 model（测试用 mock / recording model）；不传则由 llmConfig 构建 */
  modelOverride?: LanguageModelV3;
  /** 取消信号 */
  signal?: AbortSignal;
}

// ---------------------------------------------------------------------------
// LLM 原始输出 schema（比 shared LearningPlan 窄：只要骨架四段）
// ---------------------------------------------------------------------------

// 原始结构 schema（只校形状；数量约束在前置概念补入后再校，避免前置漏列 concepts 时误杀）
const RawConceptSchema = z.object({
  concept: z.string().min(1),
  parent_id: z.string().nullable(),
  depends_on: z.array(z.string()),
});

const RawExtensionSchema = z.object({
  title: z.string(),
  /** 宽松收字符串，归一化时非法值回落为 combine（kind 只影响展示，不值得整包 fallback） */
  kind: z.string(),
  relates_to: z.array(z.string()).default([]),
  outside: z.array(z.string()).default([]),
  why: z.string().default(""),
});

const RawDecomposeSchema = z.object({
  /** optional（非 default）：缺省时由归一化推断——空骨架 + 有建议 → too_broad，否则 suitable。
   *  不用 default 是为了让"LLM 忘写"与"明确说 suitable"可区分（旧 fixture 回放兼容） */
  goal_scope: z.enum(["suitable", "too_broad"]).optional(),
  narrowing_suggestions: z.array(z.string()).default([]),
  /** too_broad 时允许空（min(1) 校验移到归一化的 suitable 分支）。
   *  骨架四段带 default：LLM 判 too_broad 时常整体省略骨架键（prompt 只是"建议"给空值），
   *  键缺失不应把 too_broad 打死进 fallback（G2 引导被静默绕过 = P0-1 同类事故）；
   *  suitable 分支的 purpose 非空 / 数量约束在归一化中照常兜住，default 不放松任何校验 */
  overview: z.object({ purpose: z.string() }).default({ purpose: "" }),
  prerequisites: z.array(z.object({ concept: z.string().min(1) })).default([]),
  concepts: z.array(RawConceptSchema).default([]),
  applications: z.array(
    z.object({
      title: z.string().min(1),
      involves: z.array(z.string().min(1)).min(1),
    }),
  ).default([]),
  extensions: z.array(RawExtensionSchema).default([]),
});

// 数量约束（03-Agent §1.1；实验分支 tudy-plan-profile：前置不限数量，按真实依赖展开）
const MIN_CONCEPTS = 3;
const MAX_CONCEPTS = 8;
/** 细化建议上限（09 §4.1：too_broad 时 3-6 个方向，超出裁剪不整包拒绝） */
const MAX_NARROWING_SUGGESTIONS = 6;
/** 向外连接上限（B 方案：超出裁剪前 N 条，不整包拒绝；0 条合法，加分项不是必答题） */
const MAX_EXTENSIONS = 4;

type RawDecompose = z.infer<typeof RawDecomposeSchema>;

// ---------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------

function buildPrompt(goal: string, knownConcepts: string[], studentLevel: string | undefined): string {
  const known = knownConcepts.length > 0 ? knownConcepts.join("、") : "无";
  const grade = studentLevel?.trim() || "未知";
  return `你是一个面向小学生的学习规划助手。用户想学习一个知识，请先判定目标范围，再决定输出内容。

第一步：判定目标范围 goal_scope（参考学生年级：同一目标对不同年级范围不同，如"分数"对四年级是合适单元、对高中生偏大）：
- suitable：目标是一个紧耦合教学单元，能拆出 3-8 个子知识点、不限数量的前置概念（按真实学科依赖展开，可跨学科）
- too_broad：目标是学科级/学期级/多个教学单元的组合（如"数学""几何""初中物理"），应给出 narrowing_suggestions 建议缩小到单教学单元

学生年级：${grade}

第二步：按 goal_scope 输出 JSON：
- 若 goal_scope 为 "too_broad"：narrowing_suggestions 给 3-6 个更具体的学习方向（教学单元粒度、通俗中文），overview/prerequisites/concepts/applications/extensions 可留空（purpose 给空串、数组给空数组）
- 若 goal_scope 为 "suitable"：narrowing_suggestions 留空数组，输出学习计划骨架，包含：

1. overview：这个知识的实际用途（1 句话，为什么值得学）
2. prerequisites：前置概念列表（用户需先会的更基础概念，可跨学科，如物理速度依赖数学的一元一次方程），每个含 concept 名
3. concepts：需要按顺序学习的核心概念列表（含目标本身），每个包含：
   - concept：概念名（通俗中文，细粒度，如"直角三角形"而不是"几何"）
   - parent_id：父概念名（root 概念为 null）
   - depends_on：该概念依赖的概念名列表（必须是列表中出现过的概念名，可跨学科前置）
4. applications：综合应用题列表（把该知识各概念交叉起来用），每个含 title 和 involves（涉及的概念名）
5. extensions：向外连接列表（当前知识与其他知识的结合点，帮用户把新知识挂到已有知识网上），2-4 条，每条包含：
   - title：结合点标题（通俗中文，如"三角形的外接圆"）
   - kind：结合类型四选一 —— variant（变体/同级形态，如同心圆、等圆）| combine（与其他知识组合，如圆+三角形=外接圆、圆+直线=切线）| generalize（向后续/高维推广，如圆→球）| realworld（现实映射，如车轮、井盖）
   - relates_to：本计划内的相关概念名列表（必须是 concepts 列表中出现过的概念名）
   - outside：本计划之外的相关概念名列表（1-3 个自由文本，如"三角形""球体"；plan 外的概念只能写在这里，不要写进 relates_to）
   - why：一句话说明为什么这两者相关

 要求：
- 前置概念不限数量，按真实认知依赖展开 2-3 层（含间接前置，可跨学科）：概念前置（定义/性质）与技能前置（运算/变形/解法步骤）都要覆盖；若学 X 需先会 A 而学 A 又需先会 B，则 B 也要列为前置。不要为凑 3-8 而省略底层技能；前置中若某概念可独立成单元（如分数运算、整式运算）保持独立表述以便后续建议新建计划
- 核心概念（concepts）3-8 个，范围紧耦合，不要太大（整学科）也不要太小
- 目标概念放在 concepts 最后
- prerequisites 中的概念必须同时出现在 concepts 列表中
- depends_on、parent_id、applications.involves 引用的概念名都必须在 concepts 列表中存在
- extensions.relates_to 只能引用 concepts 内的概念名（悬空引用会被自动丢弃）；plan 外的概念一律写进 outside
- 示例：用户学"勾股定理"（goal_scope=suitable），输出：
  {
    "goal_scope": "suitable",
    "narrowing_suggestions": [],
    "overview": {"purpose": "勾股定理用于测量直角三角形的边长，如测旗杆高度"},
    "prerequisites": [{"concept": "角度"}, {"concept": "直角三角形"}],
    "concepts": [
      {"concept":"角度","parent_id":null,"depends_on":[]},
      {"concept":"直角三角形","parent_id":null,"depends_on":["角度"]},
      {"concept":"勾股定理","parent_id":null,"depends_on":["直角三角形"]}
    ],
    "applications": [{"title":"勾股定理的实际测量","involves":["角度","直角三角形","勾股定理"]}],
    "extensions": [{"title":"直径所对的圆周角是直角","kind":"combine","relates_to":["直角三角形","勾股定理"],"outside":["圆","圆周角"],"why":"以直径为斜边的直角三角形顶点在圆上"}]
  }
- 只输出 JSON，不要其他文字

用户目标：${goal}
已知用户已掌握的概念：${known}`;
}

// ---------------------------------------------------------------------------
// 归一化 + 语义校验
// ---------------------------------------------------------------------------

const GOAL_PREFIX_RE = /^(学习|学会|了解|理解|掌握|弄懂|搞懂)\s*/;

/** 剥离 goal 里的动词前缀，得到概念名本身 */
export function normalizeGoalConcept(goal: string): string {
  const trimmed = goal.trim();
  return trimmed.replace(GOAL_PREFIX_RE, "").trim() || trimmed;
}

/** depends_on 图是否有环（DFS 三色标记） */
function hasDependencyCycle(concepts: { concept: string; depends_on: string[] }[]): boolean {
  const adj = new Map<string, string[]>();
  for (const c of concepts) adj.set(c.concept.trim(), c.depends_on.map((d) => d.trim()));
  const WHITE = 0, GRAY = 1, BLACK = 2;
  const color = new Map<string, number>();
  for (const id of adj.keys()) color.set(id, WHITE);

  const visit = (id: string): boolean => {
    color.set(id, GRAY);
    for (const dep of adj.get(id) ?? []) {
      const c = color.get(dep) ?? WHITE;
      if (c === GRAY) return true; // back edge → cycle
      if (c === WHITE && visit(dep)) return true;
    }
    color.set(id, BLACK);
    return false;
  };

  for (const id of adj.keys()) {
    if (color.get(id) === WHITE && visit(id)) return true;
  }
  return false;
}

/** parent_id 链是否有环（沿父指针追踪，超过节点数必有环） */
function hasParentCycle(concepts: { concept: string; parent_id: string | null }[]): boolean {
  const parentOf = new Map<string, string | null>();
  for (const c of concepts) parentOf.set(c.concept.trim(), c.parent_id === null ? null : c.parent_id.trim());
  for (const id of parentOf.keys()) {
    let cur: string | null = id;
    let steps = 0;
    const max = parentOf.size + 1;
    while (cur !== null) {
      if (++steps > max) return true;
      cur = parentOf.get(cur) ?? null;
    }
  }
  return false;
}

/**
 * 把 LLM 原始输出归一化为 DecomposeResult。
 * - goal_scope 分支（P0-1 红线，09 §4.1）：too_broad 跳过全部骨架校验（数量/引用/DAG），
 *   只要求有效建议 ≥1，骨架一律置空（LLM 顺带输出的骨架忽略，防 Agent 误用）；
 *   缺省 goal_scope 时空骨架+有建议 → 推断 too_broad，否则 suitable
 * - prerequisites 中若有概念不在 concepts 中，补到 concepts 头部
 * - is_prerequisite：在 prerequisites 中的概念 → true；其余（含目标）→ false
 * - 引用完整性（depends_on / parent_id / involves）全部校验，悬空 → null
 */
function normalizeAndValidate(raw: RawDecompose): DecomposeResult | null {
  // 打回即记原因：线上曾出现"suitable 骨架被整包丢弃但日志只写 goal"的
  // 哑谜（2026-09-24 力学：悬空引用/数量/空purpose 共用一条"dangling refs"，
  // 且不带 responsePreview，无法复盘是哪条规则）。各 return null 处必经此处。
  const fail = (reason: string, detail: Record<string, unknown> = {}): null => {
    logWarn("learning-planner: normalizeAndValidate rejected", { reason, ...detail });
    return null;
  };
  const suggestions = raw.narrowing_suggestions
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, MAX_NARROWING_SUGGESTIONS);
  const effectiveScope: "suitable" | "too_broad" =
    raw.goal_scope ??
    (raw.concepts.length === 0 && suggestions.length > 0 ? "too_broad" : "suitable");

  if (effectiveScope === "too_broad") {
    // too_broad 是合法一等结果（isFallback=false），但空建议无行动价值 → null 走 fallback
    if (suggestions.length === 0) return fail("too_broad_empty_suggestions");
    return {
      goal_scope: "too_broad",
      narrowing_suggestions: suggestions,
      overview: PlanOverviewSchema.parse({ purpose: "" }),
      prerequisites: [],
      concepts: [],
      applications: [],
      extensions: [],
      isFallback: false,
    };
  }

  // suitable 分支：原骨架校验（含 purpose 非空——raw schema 已放宽 min(1)，此处补）
  if (!raw.overview.purpose.trim()) return fail("empty_purpose");

  // 前置去重（同概念只保留一个）
  const seenPre = new Set<string>();
  const uniquePrerequisites = raw.prerequisites.filter((p) => {
    const name = p.concept.trim();
    if (seenPre.has(name)) return false;
    seenPre.add(name);
    return true;
  });

  const conceptNames = new Set(raw.concepts.map((c) => c.concept.trim()));

  // 补入 prerequisite 中缺失的概念（LLM 常见变体：前置列了但 concepts 漏了）
  const extraConcepts: RawDecompose["concepts"] = [];
  for (const pre of uniquePrerequisites) {
    const name = pre.concept.trim();
    if (!conceptNames.has(name)) {
      extraConcepts.push({ concept: name, parent_id: null, depends_on: [] });
      conceptNames.add(name);
    }
  }

  // concepts 按概念名去重（保留首次出现）
  const seenConcept = new Set<string>();
  const dedupedConcepts = raw.concepts.filter((c) => {
    const name = c.concept.trim();
    if (seenConcept.has(name)) return false;
    seenConcept.add(name);
    return true;
  });

  const orderedConcepts = [...extraConcepts, ...dedupedConcepts];

  // 数量约束（前置补入后再校；tudy-plan-profile：前置不限数量）
  if (
    orderedConcepts.length < MIN_CONCEPTS ||
    orderedConcepts.length > MAX_CONCEPTS ||
    raw.applications.length < 1
  ) {
    return fail("count_constraint", {
      concepts: orderedConcepts.length,
      min: MIN_CONCEPTS,
      max: MAX_CONCEPTS,
      applications: raw.applications.length,
    });
  }

  // 引用完整性：depends_on / parent_id 必须指向 concepts 中存在的概念
  for (const c of orderedConcepts) {
    if (c.parent_id !== null && !conceptNames.has(c.parent_id.trim()))
      return fail("dangling_parent", { concept: c.concept, parent_id: c.parent_id });
    for (const dep of c.depends_on) {
      if (!conceptNames.has(dep.trim())) return fail("dangling_depends_on", { concept: c.concept, dep });
    }
  }
  // applications.involves 必须指向存在的概念
  for (const app of raw.applications) {
    for (const inv of app.involves) {
      if (!conceptNames.has(inv.trim())) return fail("dangling_involves", { app: app.title, involves: inv });
    }
  }

  // DAG 无环检测（depends_on 边）
  if (hasDependencyCycle(orderedConcepts)) return fail("dependency_cycle");
  // parent_id 树无环检测
  if (hasParentCycle(orderedConcepts)) return fail("parent_cycle");

  const preNames = new Set(uniquePrerequisites.map((p) => p.concept.trim()));

  // 概念名即 DAG 节点 id（plan 内唯一，depends_on/parent_id 直接引用概念名）
  const concepts: LearningConceptEntry[] = orderedConcepts.map((c) =>
    LearningConceptEntrySchema.parse({
      id: c.concept.trim(),
      concept: c.concept.trim(),
      parent_id: c.parent_id === null ? null : c.parent_id.trim(),
      depends_on: c.depends_on.map((d) => d.trim()),
      is_prerequisite: preNames.has(c.concept.trim()),
    }),
  );

  const prerequisites: PlanPrerequisite[] = uniquePrerequisites.map((p) =>
    PlanPrerequisiteSchema.parse({ id: p.concept.trim(), concept: p.concept.trim() }),
  );

  const applications: PlanApplication[] = raw.applications.map((a, i) =>
    PlanApplicationSchema.parse({
      id: `app-${i + 1}`,
      title: a.title.trim(),
      involves: a.involves.map((x) => x.trim()),
    }),
  );

  // 向外连接（B 方案）：单条宽松语义 —— 坏条只丢/修该条，永不整包 fallback。
  // - title 空 / outside 为空 → 丢该条（没有外部输入的结合点失去意义）
  // - relates_to 悬空项 → 只过滤该项（与 depends_on/involves 的整包拒绝不同）
  // - kind 非法 → 回落为 combine（只影响展示分类，不值得丢内容）
  // - 超过上限 → 裁剪前 MAX_EXTENSIONS 条；0 条合法（加分项不是必答题）
  const VALID_EXTENSION_KINDS = new Set(["variant", "combine", "generalize", "realworld"]);
  const extensions: PlanExtension[] = [];
  for (const e of raw.extensions) {
    const title = e.title.trim();
    const outside = e.outside.map((x) => x.trim()).filter(Boolean);
    if (!title || outside.length === 0) continue;
    const relates_to = e.relates_to.map((x) => x.trim()).filter((x) => conceptNames.has(x));
    const kind = VALID_EXTENSION_KINDS.has(e.kind.trim()) ? e.kind.trim() : "combine";
    extensions.push(
      PlanExtensionSchema.parse({
        id: "ext-" + (extensions.length + 1),
        title,
        kind,
        relates_to,
        outside,
        why: e.why.trim(),
      }),
    );
    if (extensions.length >= MAX_EXTENSIONS) break;
  }

  return {
    goal_scope: "suitable",
    narrowing_suggestions: [],
    overview: PlanOverviewSchema.parse({ purpose: raw.overview.purpose.trim() }),
    prerequisites,
    concepts,
    applications,
    extensions,
    isFallback: false,
  };
}

/** 兜底结果：目标概念本身，无前置、无应用、无向外连接（goal_scope=suitable——LLM 失败宁可开学不卡流程，09 §4.3）。
 * 复合目标（含：、，等分隔符，如 ask_user 选项拼出的"力的初步认识：认识力、重力、弹力、摩擦力"）
 * 按分隔符拆成多个概念——整串当单个概念名会导致下游计划出现冒号概念名，且 LLM 还得自己再拆。
 * 不编造依赖边（depends_on 留空），只保信息不丢。 */
const FALLBACK_CONCEPT_SPLIT_RE = /[：:、，,；;]+/;

export function fallbackResult(goal: string): DecomposeResult {
  const concept = normalizeGoalConcept(goal);
  const parts = concept
    .split(FALLBACK_CONCEPT_SPLIT_RE)
    .map((s) => s.trim())
    .filter(Boolean);
  const names = [...new Set(parts)].slice(0, MAX_CONCEPTS);
  const list = names.length > 0 ? names : [concept];
  return {
    goal_scope: "suitable",
    narrowing_suggestions: [],
    overview: PlanOverviewSchema.parse({ purpose: "" }),
    prerequisites: [],
    concepts: list.map((name) =>
      LearningConceptEntrySchema.parse({
        id: name,
        concept: name,
        parent_id: null,
        depends_on: [],
        is_prerequisite: false,
      }),
    ),
    applications: [],
    extensions: [],
    isFallback: true,
  };
}

// ---------------------------------------------------------------------------
// 主函数
// ---------------------------------------------------------------------------

export async function decomposeLearningGoal(
  goal: string,
  llmConfig: LLMConfig,
  opts: DecomposeOptions = {},
): Promise<DecomposeResult> {
  const trimmedGoal = goal.trim();
  if (!trimmedGoal) {
    logWarn("learning-planner: empty goal, returning fallback", {});
    return fallbackResult(goal);
  }

  const knownConcepts = (opts.knownConcepts ?? []).map((c) => c.trim()).filter(Boolean);
  const prompt = buildPrompt(trimmedGoal, knownConcepts, opts.studentLevel);

  const protocol = llmConfig.protocol;

  logInfo("learning-planner: sending prompt", {
    goal: trimmedGoal,
    knownConcepts,
    studentLevel: opts.studentLevel ?? null,
    promptLength: prompt.length,
  });

  let text: string;
  try {
    const model = opts.modelOverride ?? createModel(llmConfig);
    // 完全放开：前置推断需 2-3 层深度 + 跨学科，推理链长；用配置值或至少 16384，避免 4096/8192 截断导致 fallback
    const maxTokens = llmConfig.max_tokens && llmConfig.max_tokens > 0 ? llmConfig.max_tokens : 16384;
    const streamTextOptions: Record<string, unknown> = {
      model,
      prompt,
      maxOutputTokens: Math.max(maxTokens, 16384),
    };
    if (!opts.modelOverride && protocol === "anthropic") {
      // 简单结构化任务，关 thinking 省 token、避免输出空 text
      streamTextOptions.providerOptions = {
        anthropic: { thinking: { type: "disabled" } },
      };
    }
    if (opts.signal) {
      streamTextOptions.abortSignal = opts.signal;
    }
    const result = streamText(streamTextOptions as Parameters<typeof streamText>[0]);
    text = (await result.text)?.trim() ?? "";
  } catch (err) {
    logWarn("learning-planner: LLM call failed, using fallback", {
      goal: trimmedGoal,
      err: err instanceof Error ? err.message : String(err),
    });
    return fallbackResult(trimmedGoal);
  }

  if (!text) {
    logWarn("learning-planner: empty LLM response, using fallback", { goal: trimmedGoal });
    return fallbackResult(trimmedGoal);
  }

  const parsed = extractJSONObject<unknown>(text);
  if (!parsed) {
    logWarn("learning-planner: no JSON in response, using fallback", {
      goal: trimmedGoal,
      responsePreview: text.slice(0, 300),
    });
    return fallbackResult(trimmedGoal);
  }

  const zodResult = RawDecomposeSchema.safeParse(parsed);
  if (!zodResult.success) {
    logWarn("learning-planner: schema validation failed, using fallback", {
      goal: trimmedGoal,
      issues: zodResult.error.issues.map((i) => `${i.path.join(".")}:${i.message}`),
      responsePreview: text.slice(0, 300),
    });
    return fallbackResult(trimmedGoal);
  }

  const normalized = normalizeAndValidate(zodResult.data);
  if (!normalized) {
    logWarn("learning-planner: semantic validation failed, using fallback", {
      goal: trimmedGoal,
      responsePreview: text.slice(0, 300),
    });
    return fallbackResult(trimmedGoal);
  }

  logInfo("learning-planner: decompose succeeded", {
    goal: trimmedGoal,
    goalScope: normalized.goal_scope,
    conceptCount: normalized.concepts.length,
    prerequisiteCount: normalized.prerequisites.length,
    applicationCount: normalized.applications.length,
    narrowingCount: normalized.narrowing_suggestions.length,
  });
  return normalized;
}
