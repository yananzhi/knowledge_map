/**
 * Learning tools — 学习计划闭环七工具（docs/profile/09 §10.1 / 03-Agent设计 §1）。
 *
 * 职责边界：LLM 只在决策/生成点介入（decompose 出骨架、出问卷、判答案），
 * 数据与状态全部走确定性服务（ProfileService / LearningPlanService）。
 */

import { jsonSchema } from "ai";
import type { LLMConfig } from "../../services/llm/llm.js";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import { decomposeLearningGoal, normalizeGoalConcept } from "../learning-planner.js";
import {
  generateProbeQuestions,
  assessProbeSubmissions,
  buildProbeQuizHtml,
  type ProbeSubmission,
} from "../learning-probe.js";
import { computeNext, normalizeGoalForDedup } from "../../services/learning-plan-service.js";
import { startUnifiedBatch } from "../orchestrator/unified-batch.js";
import { PHYSICS_GROUPS_INPUT_SCHEMA, validatePhysicsGroups, validatePhysicsOutlines } from "../skills/physics-station/outline.js";
import { discardPendingDecisionsForPlan } from "../learning-to-batch.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { logWarn, logInfo } from "../../services/logger.js";
import { buildHtmlDocument } from "../html-templates.js";
import { normalizeHtmlFileName } from "../path-guard.js";
import { CURRENT_DATA_VERSION, NODE_ID_RE } from "@knowledge-world/shared";
import type { ToolContext } from "./context.js";
import type { ToolResult, AgentToolDef } from "./types.js";
import type {
  KnowledgePointNode,
  LearningPlanStatus,
  SubjectRecord,
} from "@knowledge-world/shared";

/** 概念画像判定结果：pass=已掌握免测；gap=有记录（薄弱/在学）直接记缺口 */
interface KnownConcept {
  concept: string;
  mastery: string;
  treatment: "pass" | "gap";
}

/**
 * 地图归拢 + 直链回填提示（运行时 display 文案，不进 prompt hash）。
 *
 * create_learning_plan 成功后告诉 LLM：本计划的核心概念/任务/应用页要归拢到
 * goal_concept 父节点下、前置可按分类放别处、每建好一页就用 update_learning_plan
 * 回填对应条目 node_id（面板直链依赖它，删节点时系统自动清理）。刻意放在 display
 * 而非系统提示词/工具描述里——后两者参与录制 hash（guided-learning-hash.test.ts 守护），
 * 改一字即全量 recorded-responses 失效；display 是运行时文本，不影响 hash。
 */
const PLAN_MAP_LINK_HINT =
  "。本计划的核心概念/任务/应用页（含 overview 介绍页）请归拢到一个父节点下（按 goal_concept 查找，没有就新建，label 即 goal_concept，后续 create_node 的 parent_id 挂其下）；前置知识点可按学科分类归到其它合适的已有节点下，不必挂到本计划父节点下，需新建前置页时挂对应学科节点下；每建好一页就用 update_learning_plan 把对应条目（concept/prerequisite/task/application）的 node_id 回填到计划中。";
const PHYSICS_PLAN_BUILD_HINT =
  "。物理精讲的板块、知识点和页面由学习计划的 prebuild 在后台创建并回填；执行轮不要直接创建或修改这一批节点。多板块时为每个知识点传入 physics_groups，后台会按知识点分别规划精讲子节点。";

/** 预构建追问提示（运行时 display 文案，不进 prompt hash）：计划收尾主动问全量/第一批 */
const PREBUILD_ASK_HINT =
  "计划讨论收尾时请主动问用户：全部页面提前建好（全量，默认），还是只建第一批？用户确认后用 advance_learning_plan 的 prebuild 动作启动（scope=full/first，附上概念名到英文意译的 slugs 映射）。";

function walkTree(nodes: KnowledgePointNode[], fn: (node: KnowledgePointNode) => void): void {
  for (const node of nodes) {
    fn(node);
    walkTree(node.children, fn);
  }
}

/** 按概念名（trim 相等）在画像全树查 mastery；未命中返回 null */
function findMastery(subjects: SubjectRecord[], concept: string): string | null {
  const key = concept.trim();
  let found: string | null = null;
  for (const subject of subjects) {
    walkTree(subject.knowledge_tree, (node) => {
      if (found === null && node.name.trim() === key) found = node.mastery;
    });
    if (found !== null) break;
  }
  return found;
}

function llmConfigOf(ctx: ToolContext): { llmConfig: LLMConfig; modelOverride: LanguageModelV3 | undefined } | null {
  const override = ctx.learningModelOverride as LanguageModelV3 | undefined;
  const llmConfig = ctx.llmConfig as LLMConfig | undefined;
  if (!llmConfig && !override) return null;
  return { llmConfig: llmConfig ?? ({} as LLMConfig), modelOverride: override };
}

/**
 * 归一 concepts 骨架条目（LLM 常见变体兜底）：
 * - 纯字符串条目 → {id, concept} 对象
 * - 缺 concept 用 id 补、缺 id 用 concept 补
 * - 缺 parent_id 补 null、缺/非数组 depends_on 补 []（二者在 service 层 zod parse
 *   前后各有一道校验，漏了会报错循环：sanitizeConcepts 遍历 undefined TypeError、
 *   LearningPlanSchema parent_id Required——线上 trace 实锤 LLM 高频漏传）
 * - 归一后概念名为空的垃圾条目剔除（不得产生空名概念——shared schema 对 concept 无 min(1) 校验）
 */
function normalizeConceptEntries(raw: unknown[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      const name = item.trim();
      if (name) out.push({ id: name, parent_id: null, concept: name, depends_on: [] });
    } else if (item !== null && typeof item === "object") {
      const entry = item as Record<string, unknown>;
      const id = String(entry.id ?? entry.concept ?? entry.name ?? "").trim();
      const concept = String(entry.concept ?? entry.name ?? id).trim();
      if (concept) {
        out.push({
          ...entry,
          id,
          concept,
          // DAG 父指针缺省 null（root 概念）；字符串/数字强转（与 depends_on 的 .map(String)
          // 对称），其余类型降级 null——LLM 漏传时 zod 曾因 required 报整坨 issues
          parent_id:
            typeof entry.parent_id === "string" || typeof entry.parent_id === "number"
              ? String(entry.parent_id)
              : null,
          // 依赖边兜底为字符串数组：service 复用合并与防环归一在 zod 填默认值之前读该字段
          depends_on: Array.isArray(entry.depends_on) ? entry.depends_on.map(String) : [],
          // tasks 兜底为空数组：service 复用合并（mergeConceptProgress）在 zod 填默认值
          // **之前**读 c.tasks.map——decompose 骨架不带 tasks，同 goal 二次 create 会 TypeError
          tasks: Array.isArray(entry.tasks) ? entry.tasks : [],
        });
      }
    }
  }
  return out;
}

/** 兼容旧调用把非必需的经验写在 reason 里；不能用 done 或“已会”判断是否必需。 */
function explicitlyOptional(entry: Record<string, unknown>): boolean {
  if (entry.required === false) return true;
  return entry.required === undefined && typeof entry.reason === "string"
    && /(?:非必[需须要]|不(?:是|属于|作为)必[需须要]的?前置)/u.test(entry.reason);
}

/** 只接收需要检查的概念；图的直接前置由 createPlan 独立补齐，进度由服务端决定。 */
function normalizePrereqEntries(raw: unknown[]): Array<{ id: string; concept: string }> {
  const out: Array<{ id: string; concept: string }> = [];
  for (const item of raw) {
    if (typeof item === "string") {
      const name = item.trim();
      if (name) out.push({ id: name, concept: name });
    } else if (item !== null && typeof item === "object") {
      const entry = item as Record<string, unknown>;
      if (explicitlyOptional(entry)) continue;
      const concept = String(entry.concept ?? entry.name ?? entry.id ?? "").trim();
      if (concept) out.push({ id: String(entry.id ?? concept).trim() || concept, concept });
    }
  }
  return out;
}

/**
 * 归一 applications 条目（与 normalizeConceptEntries 对称）。
 * - id 是系统字段，LLM 不必传：缺失/非法时按保留顺序补 `app-${n}`（n 从 1 起连续编号，
 *   与 decomposeLearningGoal 的 planner 侧编号一致）；显式传的合法 id 保留（trim 后）
 * - id 只接受 string/number（对象/null 等 String() 化会产出 "[object Object]"/"null" 垃圾，
 *   按缺失处理）；自动编号跳过已被显式 id 占用的 `app-N`，同批次无重复 id
 * - title 为空的垃圾条目剔除（shared schema 对 title 无 min(1) 校验，不得产生空标题应用）
 * - involves 只收 string/number 元素（去空白去空；非数组 → []，与 service 层 zod default 对称）
 * - 其余透传字段（node_id/status 等）保留
 */
function toCleanString(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function normalizeApplicationEntries(raw: unknown[]): Array<Record<string, unknown>> {
  // 第一遍：显式 id 占位，自动编号时跳过（防 [{title:A},{id:"app-1",title:B}] 产出双 app-1）
  const taken = new Set<string>();
  for (const item of raw) {
    if (item !== null && typeof item === "object") {
      const id = toCleanString((item as Record<string, unknown>).id);
      if (id) taken.add(id);
    }
  }
  let auto = 0;
  const nextAutoId = (): string => {
    do { auto += 1; } while (taken.has(`app-${auto}`));
    const id = `app-${auto}`;
    taken.add(id);
    return id;
  };
  const out: Array<Record<string, unknown>> = [];
  const keptIds = new Set<string>();
  for (const item of raw) {
    if (typeof item === "string") {
      const title = item.trim();
      if (!title) continue;
      const id = nextAutoId();
      keptIds.add(id);
      out.push({ id, title, involves: [] });
    } else if (item !== null && typeof item === "object") {
      const entry = item as Record<string, unknown>;
      const title = toCleanString(entry.title);
      if (!title) continue;
      const explicit = toCleanString(entry.id);
      // 显式 id 重复出现（如 LLM 两次写 app-1）时第二个按缺失补号，保证同批次唯一
      const id = explicit && !keptIds.has(explicit) ? explicit : nextAutoId();
      keptIds.add(id);
      out.push({
        ...entry,
        id,
        title,
        involves: Array.isArray(entry.involves)
          ? entry.involves.map(toCleanString).filter((s) => s.length > 0)
          : [],
      });
    }
  }
  return out;
}

/**
 * 归一 extensions 条目（与 normalizeApplicationEntries 对称，B 方案）。
 * - id 是系统字段：缺失/非法时补 `ext-${n}`（与 planner 侧编号一致）；显式 id 保留，同批次去重
 * - title 为空 → 丢条；outside 为空 → 丢条（没有外部输入的结合点失去意义，与 planner 同语义）
 * - kind 非法 → 回落 combine；relates_to/outside 只收 string/number（去空白去空）
 * - 其余透传字段（node_id/status/why 等）保留；relates_to 悬空由 service 层按 concepts 过滤
 */
function normalizeExtensionEntries(raw: unknown[]): Array<Record<string, unknown>> {
  const taken = new Set<string>();
  for (const item of raw) {
    if (item !== null && typeof item === "object") {
      const id = toCleanString((item as Record<string, unknown>).id);
      if (id) taken.add(id);
    }
  }
  let auto = 0;
  const nextAutoId = (): string => {
    do { auto += 1; } while (taken.has(`ext-${auto}`));
    const id = `ext-${auto}`;
    taken.add(id);
    return id;
  };
  const out: Array<Record<string, unknown>> = [];
  const keptIds = new Set<string>();
  const VALID_KINDS = new Set(["variant", "combine", "generalize", "realworld"]);
  for (const item of raw) {
    if (item !== null && typeof item === "object") {
      const entry = item as Record<string, unknown>;
      const title = toCleanString(entry.title);
      if (!title) continue;
      const outside = Array.isArray(entry.outside)
        ? entry.outside.map(toCleanString).filter((s) => s.length > 0)
        : [];
      if (outside.length === 0) continue;
      const explicit = toCleanString(entry.id);
      const id = explicit && !keptIds.has(explicit) ? explicit : nextAutoId();
      keptIds.add(id);
      const kind = toCleanString(entry.kind);
      out.push({
        ...entry,
        id,
        title,
        kind: VALID_KINDS.has(kind) ? kind : "combine",
        relates_to: Array.isArray(entry.relates_to)
          ? entry.relates_to.map(toCleanString).filter((s) => s.length > 0)
          : [],
        outside,
        why: toCleanString(entry.why),
      });
    }
  }
  return out;
}

/** advance_learning_plan 的 action 白名单及各 action 必填字段（service switch 无 default，未知 type 会静默 no-op 成功） */
const ADVANCE_ACTIONS: Record<string, string[]> = {
  start: [],
  pause: [],
  resume: [],
  abandon: [],
  set_prerequisite_status: ["prerequisite_id", "status"],
  task_done: ["concept_id"],
  skip_concept: ["concept_id"],
  set_application_status: ["application_id", "status"],
  set_extension_status: ["extension_id", "status"],
  prebuild: ["scope"],
};

/** list_learning_plans 的合法 status 过滤值（非法值报错让 LLM 自纠，而非静默返回空列表） */
const VALID_LIST_STATUSES = new Set<string>([
  "probing", "planning", "active", "paused", "completed", "abandoned",
]);

/** A方案会话级语义检索：归一相等判同，否则一次轻量 LLM 判同（仅 fastPath 未命中时） */
function isSameByNormalize(a: string, b: string): boolean {
  const na = normalizeGoalForDedup(a);
  const nb = normalizeGoalForDedup(b);
  // 空归一（仅前缀/括号/标点）不得误判同——与 service 层 isSameNonEmpty 对称
  if (na === "" || nb === "") return false;
  return na === nb;
}

async function checkSemanticSameViaLLM(
  goalA: string,
  goalB: string,
  llmConfig: LLMConfig,
  modelOverride: LanguageModelV3 | undefined,
  signal: AbortSignal | undefined,
): Promise<boolean | null> {
  try {
    const { createModel } = await import("../../services/llm/llm.js");
    const { streamText } = await import("ai");
    const model = modelOverride ?? createModel(llmConfig);
    // 用 JSON.stringify 转义目标中的引号/换行，避免提示词注入破坏 JSON 结构
    const prompt = `判断以下两个学习目标是否指同一主题（同义、包含、口语化、加/去掉修饰语如“够用即可”算同一；完全不同主题算不同）。\nA=${JSON.stringify(goalA)}\nB=${JSON.stringify(goalB)}\n仅输出 JSON：{"same":true/false}`;
    const result = streamText({
      model,
      prompt,
      maxOutputTokens: 128,
      providerOptions: llmConfig.protocol === "anthropic" ? { anthropic: { thinking: { type: "disabled" } } } : undefined,
      abortSignal: signal,
    } as Parameters<typeof streamText>[0]);
    const text = (await result.text)?.trim() ?? "";
    const m = text.match(/\{[^}]+\}/);
    if (!m) return null;
    const parsed = JSON.parse(m[0]) as { same?: boolean };
    return typeof parsed.same === "boolean" ? parsed.same : null;
  } catch {
    return null;
  }
}

async function findExistingPlanBySemanticGoal(
  goal: string,
  goalConcept: string,
  plansService: import("../../services/learning-plan-service.js").LearningPlanService,
  userId: string,
  llmConfig: LLMConfig | undefined,
  modelOverride: LanguageModelV3 | undefined,
  signal: AbortSignal | undefined,
): Promise<import("@knowledge-world/shared").LearningPlan | null> {
  const inProgress = await plansService.listPlans(userId);
  // fastPath：归一相等
  for (const summary of inProgress) {
    const full = await plansService.getPlan(userId, summary.id);
    if (!full) continue;
    if (
      isSameByNormalize(full.goal, goal) ||
      isSameByNormalize(full.goal_concept, goalConcept) ||
      isSameByNormalize(full.goal, goalConcept) ||
      isSameByNormalize(full.goal_concept, goal)
    ) {
      return full;
    }
  }
  // slowPath：LLM 判同（仅当 fastPath 未命中且有 LLM 配置）
  if (!llmConfig) return null;
  // 空归一主题不走 LLM：避免 "" 与任意主题被 LLM 误判为 same
  if (normalizeGoalForDedup(goalConcept || goal) === "") return null;
  for (const summary of inProgress) {
    const full = await plansService.getPlan(userId, summary.id);
    if (!full) continue;
    const same = await checkSemanticSameViaLLM(goalConcept || goal, full.goal_concept || full.goal, llmConfig, modelOverride, signal);
    if (same === true) return full;
    // fail-open：null 表示解析失败，不视作 same
  }
  return null;
}

/** 8 学习工具名（C2 写保护唯一真源；与下方 makeLearningTools 返回键一致） */
export const LEARNING_TOOL_NAMES = [
  "decompose_learning_goal",
  "probe_concept_mastery",
  "assess_probe_answers",
  "create_learning_plan",
  "update_learning_plan",
  "advance_learning_plan",
  "get_learning_plan",
  "list_learning_plans",
] as const;

export function makeLearningTools(ctx: ToolContext): Record<string, AgentToolDef> {  const { userId, profileService, abortSignal } = ctx;
  // 装配点 createAgentTools 总是注入 learningPlanService；但 makeLearningTools 是导出工厂，
  // 直接以 partial ctx 调用（其他路由/测试）时不做非空断言——各 execute 内部判空优雅报错
  const plans = ctx.learningPlanService;

  const getProfileSubjects = async (): Promise<SubjectRecord[]> => {
    if (!profileService) return [];
    const profile = await profileService.getProfile(userId, { depth: 2 });
    return (profile.subjects ?? []) as SubjectRecord[];
  };

  return {
    // ========================================================================
    // decompose_learning_goal — 入口范围判定 + 骨架拆解（09 §4）
    // ========================================================================
    decompose_learning_goal: {
      description:
        "把用户想学的目标拆成学习计划骨架：先判定目标范围（goal_scope），合适则输出前置/核心/应用/向外连接（结合点），过宽则输出细化方向。目标明确且画像充足时可直接建计划不必先分解；范围不确定或过宽时再调本工具。以返回的 goal_scope 为准。",
      // decompose 是只读判定，画像充足时可跳过，不必每学必调
      readOnly: true,
      inputSchema: jsonSchema({
        type: "object" as const,
        properties: {
          goal: { type: "string" as const, description: "学习目标，如'学习勾股定理'" },
        },
        required: ["goal"],
      }),
      execute: async (rawArgs): Promise<ToolResult> => {
        const goal = String(rawArgs.goal ?? "").trim();
        if (!goal) return { success: false, result: "error", display: "缺少必要参数：goal" };
        const llm = llmConfigOf(ctx);
        if (!llm) {
          return { success: false, result: "error", display: "学习规划需要 LLM 配置（llmConfig 缺失）" };
        }
        try {
          const subjects = await getProfileSubjects();
          const knownConcepts: string[] = [];
          let studentLevel: string | undefined;
          for (const subject of subjects) {
            walkTree(subject.knowledge_tree, (node) => {
              if (node.mastery === "mastered") knownConcepts.push(node.name);
            });
          }
          if (profileService) {
            const l1 = await profileService.getProfile(userId, { depth: 1 });
            const student = l1.student;
            const inferred = l1.inferred_student;
            studentLevel =
              student?.grade?.trim() || student?.level ||
              inferred?.grade?.trim() || inferred?.level || undefined;
          }
          const result = await decomposeLearningGoal(goal, llm.llmConfig, {
            knownConcepts,
            studentLevel,
            modelOverride: llm.modelOverride,
            signal: abortSignal,
          });
          const display =
            result.goal_scope === "too_broad"
              ? `目标范围过大，建议细化：${result.narrowing_suggestions.join("、")}`
              : `拆解完成：${result.concepts.map((c) => c.concept).join(" → ")}（前置 ${result.prerequisites.length} 个，向外连接 ${result.extensions.length} 个）`;
          return {
            success: true,
            result: "success",
            display: result.isFallback ? `拆解失败，已降级为仅目标概念（${display}）` : display,
            data: {
              goal_scope: result.goal_scope,
              narrowing_suggestions: result.narrowing_suggestions,
              overview: result.overview,
              prerequisites: result.prerequisites,
              concepts: result.concepts,
              applications: result.applications,
              extensions: result.extensions,
              isFallback: result.isFallback,
            },
          };
        } catch (err) {
          return { success: false, result: "error", display: `拆解失败: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    },

    // ========================================================================
    // probe_concept_mastery — 前置诊断问卷（09 §6.1/§6.2）
    // ========================================================================
    probe_concept_mastery: {
      description:
        "按需为前置概念生成选择题摸底卷（≤6 题，每题 4 选项末项为“我不会（还没学过）”）并自动创建 page:quiz 测验页。会自动查画像：已掌握的跳过（pass）、薄弱/在学的记为缺口（gap）不再重测，只对未知概念出题。画像信息充足时可跳过本工具（见准则）；调用后返回 quiz_link/profile_coverage，成功时把链接发给用户。出题失败 fallback=true 时在聊天里逐概念提问。",
      // 按需探测：画像充足（unknown少）可不调；返回 profile_coverage 供决策
      mapDirty: true,
      inputSchema: jsonSchema({
        type: "object" as const,
        properties: {
          concepts: { type: "array" as const, items: { type: "string" as const }, description: "待诊断的前置概念名列表" },
          plan_id: { type: "string" as const, description: "关联的学习计划 id（可选）" },
        },
        required: ["concepts"],
      }),
      execute: async (rawArgs): Promise<ToolResult> => {
        // 归一：trim + 去空白 + 去重（保序）——空白/重复概念不得混入出题与画像分流
        const concepts = [
          ...new Set(
            (Array.isArray(rawArgs.concepts) ? rawArgs.concepts as unknown[] : [])
              .map((c) => String(c).trim())
              .filter(Boolean),
          ),
        ];
        if (concepts.length === 0) return { success: false, result: "error", display: "缺少必要参数：concepts（不能为空或全空白）" };
        const planId = rawArgs.plan_id ? String(rawArgs.plan_id) : undefined;
        try {
          const subjects = await getProfileSubjects();
          const known: KnownConcept[] = [];
          const toProbe: string[] = [];
          for (const concept of concepts) {
            const mastery = findMastery(subjects, concept);
            if (mastery === "mastered") {
              known.push({ concept, mastery, treatment: "pass" });
            } else if (mastery === "weak" || mastery === "learning") {
              known.push({ concept, mastery, treatment: "gap" });
            } else {
              toProbe.push(concept);
            }
          }

          const profile_coverage = {
            total: concepts.length,
            pass: known.filter((k) => k.treatment === "pass").length,
            gap: known.filter((k) => k.treatment === "gap").length,
            unknown: toProbe.length,
          };
          if (toProbe.length === 0) {
            return {
              success: true,
              result: "success",
              display: `全部概念画像已有记录（${profile_coverage.pass} 个已掌握、${profile_coverage.gap} 个待补），无需问卷`,
              data: { questions: [], known, fallback: false, profile_coverage },
            };
          }

          const llm = llmConfigOf(ctx);
          const generated = llm
            ? await generateProbeQuestions(toProbe, llm.llmConfig, {
                modelOverride: llm.modelOverride,
                signal: abortSignal,
              })
            : { questions: [], isFallback: true };

          if (planId && plans) {
            // 发卷标记：读一次快照即可（条目 id 本 turn 内稳定，advancePlan 内部自行加锁重读）
            const snapshot = await plans.getPlan(userId, planId).catch(() => null);
            for (const q of generated.questions) {
              const pre = snapshot?.prerequisites.find((p) => p.concept.trim() === q.concept);
              // 只把 pending 置 active：done（判定已通过）/skipped（明确跳过）不因再次发卷回退
              if (!pre || pre.status !== "pending") continue;
              try {
                await plans.advancePlan(userId, planId, { type: "set_prerequisite_status", prerequisite_id: pre.id, status: "active" });
              } catch (err) {
                // 单条回写失败（如终态锁定）不阻塞其余条目与出题结果
                logWarn("learning-tools: probe plan marking failed (non-blocking)", {
                  userId, planId, prerequisite: pre.id,
                  err: err instanceof Error ? err.message : String(err),
                });
              }
            }
          }

          // 摸底卷 HTML 自动建页（不再依赖 LLM 二次调 create_node）
          let quizLink: string | undefined;
          let quizNodeId: string | undefined;
          if (!generated.isFallback && generated.questions.length > 0 && ctx.mapService) {
            try {
              const html = buildProbeQuizHtml(generated.questions, { title: `前置摸底：${toProbe.join("、")}` });
              // 选择父节点：优先 selectedNodeId 所在学科，其次 math，次 general，最后 root。
              // 背景：旧逻辑硬编码 math，science 等学科的摸底卷会被错放到 math 下
              // （id 也是 math-probe- 前缀，与学科前缀校验自洽地错）。
              const candidateParents: string[] = [];
              // selectedNodeId 首段即学科（如 math-fraction-add→math，science→science）；
              // 归一小写 + NODE_ID_RE 白名单，防止大小写 FS / 路径穿越污染 id。
              const rawSubject = ctx.selectedNodeId
                ? (ctx.selectedNodeId.split("-")[0] ?? "").toLowerCase()
                : "";
              const selectedSubject = rawSubject !== "root" && NODE_ID_RE.test(rawSubject)
                ? rawSubject
                : null;
              if (selectedSubject) {
                candidateParents.push(selectedSubject);
              }
              candidateParents.push(...["math", "general"].filter((s) => s !== selectedSubject), "root");
              let parentId = "root";
              for (const candidate of candidateParents) {
                try {
                  if (candidate === "root") {
                    parentId = "root";
                    break;
                  }
                  await ctx.mapService.readNode(userId, candidate);
                  parentId = candidate;
                  break;
                } catch {
                  // 该候选学科节点不存在，试下一个
                }
              }
              const suffix = `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 4)}`;
              const idPrefix = parentId === "root" ? "general" : parentId;
              quizNodeId = `${idPrefix}-probe-${suffix}`;
              const nodeLabel = `前置摸底：${toProbe.slice(0, 2).join("、")}${toProbe.length > 2 ? "等" : ""}`;
              const filename = normalizeHtmlFileName(undefined, quizNodeId);
              await ctx.mapService.addNode(userId, parentId, {
                id: quizNodeId,
                label: nodeLabel,
                parent: parentId === "root" ? undefined : parentId,
                status: "unvisited",
                children: [],
                relations: [],
                level: "general",
                tags: [],
                node_type: "page:quiz",
                html_files: [filename],
                _version: CURRENT_DATA_VERSION,
              });
              const fullHtml = buildHtmlDocument(nodeLabel, html, quizNodeId, filename);
              await ctx.mapService.addHtmlFile(userId, quizNodeId, filename, fullHtml);
              quizLink = `/api/pages/${userId}/${quizNodeId}/${filename}`;
            } catch (err) {
              logWarn("learning-tools: probe quiz auto-create failed (non-blocking)", {
                userId, err: err instanceof Error ? err.message : String(err),
              });
            }
          }

          return {
            success: true,
            result: "success",
            display: generated.isFallback
              ? `出题失败，请在聊天中直接逐概念提问：${toProbe.join("、")}`
              : quizLink
                ? `诊断摸底卷已生成（${generated.questions.length} 题，选择题含“我不会”），已创建测验页「${quizNodeId}」：[点击打开摸底测验](${quizLink}) — 请让用户打开完成并点击“提交答案”→“评估并录入错题本”`
                : `诊断问卷已生成（${generated.questions.length} 题），请在聊天中作答`,
            data: { questions: generated.questions, known, fallback: generated.isFallback, quiz_node_id: quizNodeId, quiz_link: quizLink, profile_coverage },
          };
        } catch (err) {
          return { success: false, result: "error", display: `诊断问卷生成失败: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    },

    // ========================================================================
    // assess_probe_answers — 批量判定 + 回写画像（09 §6.3）
    // ========================================================================
    assess_probe_answers: {
      description:
        "批量判定用户对诊断问卷的回答：逐概念给出 mastered/weak/learning，并写入学生画像（probe 证据）。传 plan_id 时 mastered 的前置条目自动标记通过。注意：判定失败会返回错误（不会乱写画像），可让用户重答或按对话自行判断。",
      mapDirty: true,
      inputSchema: jsonSchema({
        type: "object" as const,
        properties: {
          submissions: {
            type: "array" as const,
            items: {
              type: "object" as const,
              properties: {
                concept: { type: "string" as const },
                question: { type: "string" as const },
                user_answer: { type: "string" as const },
              },
              required: ["concept", "user_answer"],
            },
          },
          subject: { type: "string" as const, description: "学科名（如'数学'，按学科归属表确定）" },
          plan_id: { type: "string" as const },
        },
        required: ["submissions", "subject"],
      }),
      execute: async (rawArgs): Promise<ToolResult> => {
        // 归一：缺字段/空白的提交条目剔除（concept 与 user_answer 都必须有内容，防 TypeError/空判定谎报成功）
        const submissions: ProbeSubmission[] = (Array.isArray(rawArgs.submissions) ? rawArgs.submissions as unknown[] : [])
          .map((s) => {
            const entry = (s ?? {}) as Record<string, unknown>;
            return {
              concept: String(entry.concept ?? "").trim(),
              question: entry.question === undefined || entry.question === null ? undefined : String(entry.question),
              user_answer: String(entry.user_answer ?? "").trim(),
            };
          })
          .filter((s) => s.concept.length > 0 && s.user_answer.length > 0);
        const subject = String(rawArgs.subject ?? "").trim();
        const planId = rawArgs.plan_id ? String(rawArgs.plan_id) : undefined;
        if (submissions.length === 0) return { success: false, result: "error", display: "缺少有效 submissions（concept 与 user_answer 均不能为空）" };
        if (!subject) return { success: false, result: "error", display: "缺少必要参数：subject（学科名）" };
        if (!profileService) return { success: false, result: "error", display: "画像服务不可用，无法记录诊断结果" };
        const llm = llmConfigOf(ctx);
        if (!llm) return { success: false, result: "error", display: "答案判定需要 LLM 配置（llmConfig 缺失）" };
        try {
          const { verdicts, isFallback } = await assessProbeSubmissions(submissions, llm.llmConfig, {
            modelOverride: llm.modelOverride,
            signal: abortSignal,
          });
          if (isFallback) {
            return { success: false, result: "error", display: "答案判定失败（不写画像）——请让用户重答，或根据对话内容自行判断掌握情况" };
          }
          await profileService.recordProbeEvidence(userId, {
            subject,
            entries: verdicts.map((v) => ({ concept: v.concept, signal: v.signal, note: v.note, source_label: "前置诊断" })),
          });

          // LLM 漏判的概念显式暴露（写入的是部分画像，Agent 需对 missing 概念补问）
          const judged = new Set(verdicts.map((v) => v.concept));
          const missing = [...new Set(submissions.map((s) => s.concept))].filter((c) => !judged.has(c));

          if (planId && plans) {
            // mastered → 前置条目置 done；快照读一次（条目 id 本 turn 内稳定），已 done 幂等跳过
            const snapshot = await plans.getPlan(userId, planId).catch(() => null);
            for (const v of verdicts) {
              if (v.signal !== "mastered") continue;
              const pre = snapshot?.prerequisites.find((p) => p.concept.trim() === v.concept);
              if (!pre || pre.status === "done") continue;
              try {
                await plans.advancePlan(userId, planId, { type: "set_prerequisite_status", prerequisite_id: pre.id, status: "done" });
              } catch (err) {
                // plan 状态回写失败不阻塞画像记录
                logWarn("learning-tools: assess plan marking failed (non-blocking)", {
                  userId, planId, prerequisite: pre.id,
                  err: err instanceof Error ? err.message : String(err),
                });
              }
            }
          }

          const gap = verdicts.filter((v) => v.signal !== "mastered").map((v) => v.concept);
          return {
            success: true,
            result: "success",
            display: `诊断完成：${verdicts.filter((v) => v.signal === "mastered").length} 个已掌握；待补 ${gap.length} 个${gap.length > 0 ? `（${gap.join("、")}）` : ""}${missing.length > 0 ? `；${missing.length} 个概念未判定（${missing.join("、")}），需追问补判` : ""}——画像已更新`,
            data: { per_concept: verdicts, gap, missing },
          };
        } catch (err) {
          return { success: false, result: "error", display: `判定失败: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    },

    // ========================================================================
    // create_learning_plan — 建计划（probing 起步，09 §6.4）
    // ========================================================================
    create_learning_plan: {
      description:
        "根据 decompose_learning_goal 的骨架创建学习计划（初始 probing 状态）。同 goal 的进行中计划会自动复用并保留进度。未传骨架时创建仅含目标概念的单概念计划（默认 intro→exercise→quiz 三任务）。骨架中的 extensions（向外连接）请一并传入，不要丢弃。concepts 每项的 tasks 必须是对象数组：每项含 task_type（只能是 intro|exercise|quiz|review|application 五选一）和 target_concept（概念名），如 {task_type:'intro',target_concept:'认识力'}；禁止传字符串数组（如 ['intro'])或空对象；某概念不传 tasks 则默认给它 intro→exercise→quiz 三任务。",
      inputSchema: jsonSchema({
        type: "object" as const,
        properties: {
          goal: { type: "string" as const, description: "学习目标，如'学习勾股定理'" },
          goal_concept: { type: "string" as const },
          overview: { type: "object" as const, properties: { purpose: { type: "string" as const } } },
          prerequisites: {
            type: "array" as const,
            description: "只列学习目标真正依赖的前置。已有经验、可替代的其他方法可写入 overview.purpose，不列为前置。必需前置即使学生自述已会也要保留，不能自行标为 done。",
            items: {
              type: "object" as const,
              properties: {
                id: { type: "string" as const },
                concept: { type: "string" as const },
                required: { type: "boolean" as const, description: "是否为必需前置，false 的条目不进入检查清单" },
              },
              required: ["concept"],
            },
          },
          concepts: { type: "array" as const, items: { type: "object" as const } },
          applications: { type: "array" as const, items: { type: "object" as const } },
          extensions: { type: "array" as const, items: { type: "object" as const }, description: "向外连接（结合点）：title/kind/relates_to/outside/why，id 由服务端补" },
          reuse: { type: "boolean" as const },
        },
        required: ["goal"],
      }),
      execute: async (rawArgs): Promise<ToolResult> => {
        const goal = String(rawArgs.goal ?? "").trim();
        if (!goal) return { success: false, result: "error", display: "缺少必要参数：goal" };
        if (!plans) return { success: false, result: "error", display: "学习计划服务不可用" };
        try {
          // 未显式传 goal_concept 时剥离"学习/学会/…"动词前缀（与 planner 兜底一致），缺省回 goal 本身
          const goalConcept = String(rawArgs.goal_concept ?? "").trim() || normalizeGoalConcept(goal);
          // 归一（LLM 常见变体）：字符串条目转对象、concept/id 互补补齐、空名垃圾条目剔除
          const conceptEntries = normalizeConceptEntries(
            Array.isArray(rawArgs.concepts) ? rawArgs.concepts as unknown[] : [],
          );
          const isPhysicsDeepTeaching = ctx.getSkillSnapshot?.().inherited.some((skill) => skill.name === "physics-station-teaching") ?? false;
          if (isPhysicsDeepTeaching) {
            for (const entry of conceptEntries) {
              if (!Array.isArray(entry.tasks) || entry.tasks.length === 0) {
                entry.tasks = ["intro", "quiz"].map((task_type) => ({ task_type, target_concept: entry.concept }));
              }
            }
          }
          const explicitlyNamedConcepts = conceptEntries.filter((entry) => typeof entry.concept === "string" && entry.concept.length > 0 && goal.includes(entry.concept));
          if (isPhysicsDeepTeaching && explicitlyNamedConcepts.length > 1
            && conceptEntries.some((entry) => entry.concept === goalConcept)) {
            return { success: false, result: "error", display: "多个并列物理知识点需要覆盖它们的共同主题作为 goal_concept；不能把其中一个知识点作为其他知识点的父主题。请用共同主题重新创建计划。" };
          }
          // 传了骨架但全是垃圾条目 → 视同未传骨架，走默认单概念三任务（不得产生空名概念）
          const concepts = (conceptEntries.length > 0 ? conceptEntries : [{
            id: goalConcept,
            parent_id: null,
            concept: goalConcept,
            depends_on: [],
            is_prerequisite: false,
            tasks: ["intro", "exercise", "quiz"].map((task_type) => ({ task_type, target_concept: goalConcept })),
          }]) as never;
          const prerequisites = normalizePrereqEntries(
            Array.isArray(rawArgs.prerequisites) ? rawArgs.prerequisites as unknown[] : [],
          ) as never;
          const overviewRaw = rawArgs.overview as { purpose?: unknown; status?: unknown } | undefined;
          const overview = {
            purpose: typeof overviewRaw?.purpose === "string" ? overviewRaw.purpose : "",
            status: (typeof overviewRaw?.status === "string" ? overviewRaw.status : "pending") as "pending" | "active" | "done",
          };
          // A方案会话级语义检索：若存在进行中语义相同 plan，直接复用（防“链接打不开”重建）
          if ((rawArgs.reuse ?? true) !== false) {
            try {
              const llm = llmConfigOf(ctx);
              const existing = await findExistingPlanBySemanticGoal(
                goal,
                goalConcept,
                plans,
                userId,
                llm?.llmConfig,
                llm?.modelOverride,
                abortSignal,
              );
              if (existing) {
                logInfo("learning-tools: create_learning_plan semantic dedup hit, reusing existing", {
                  userId,
                  goal,
                  existingId: existing.id,
                  existingGoal: existing.goal,
                });
                const doneCount = existing.concepts.filter((c) => c.status === "done" || c.status === "skipped").length;
                return {
                  success: true,
                  result: "success",
                    display: `学习计划已存在，已复用（${existing.status}）：${existing.concepts.map((c) => c.concept).join(" → ")}${isPhysicsDeepTeaching ? PHYSICS_PLAN_BUILD_HINT : PLAN_MAP_LINK_HINT}${PREBUILD_ASK_HINT}`,
                  data: {
                    plan_id: existing.id,
                    status: existing.status,
                    next: computeNext(existing),
                    progress: { done_concepts: doneCount, total_concepts: existing.concepts.length },
                    reused: true,
                    existing_goal: existing.goal,
                  },
                };
              }
            } catch (err) {
              logWarn("learning-tools: semantic dedup check failed (fail-open, continue to create)", {
                userId,
                goal,
                err: err instanceof Error ? err.message : String(err),
              });
            }
          }
          // 注：concepts/prerequisites 以 as never 透传前的归一兜底（见 normalizeConceptEntries），
          // 畸形输入由 service 层 LearningPlanSchema（zod）兜底拒绝。
          // applications 同理归一：id 由服务端补（LLM 只需给 title+involves），空 title 垃圾条目
          // 剔除；输入非空但归一后全空 → 明确报错让 LLM 重传（R3-6），不得静默建零应用计划。
          const rawApplications: unknown[] = Array.isArray(rawArgs.applications) ? rawArgs.applications : [];
          const normalizedApplications = normalizeApplicationEntries(rawApplications);
          if (rawApplications.length > 0 && normalizedApplications.length === 0) {
            return { success: false, result: "error", display: "创建学习计划失败: applications 全是无效条目（缺少 title），请给出 title+involves 后重传" };
          }
          // extensions 可选：归一（id 补 ext-N、空 title/空 outside 丢条、非法 kind 回落 combine），
          // 空数组合法（加分项不是必答题），不像 applications 那样报错。
          const rawExtensions: unknown[] = Array.isArray(rawArgs.extensions) ? rawArgs.extensions : [];
          const normalizedExtensions = normalizeExtensionEntries(rawExtensions);
          const plan = await plans.createPlan(userId, {
            goal,
            goal_concept: goalConcept,
            overview,
            prerequisites,
            concepts,
            applications: normalizedApplications as never,
            extensions: normalizedExtensions as never,
            reuse: typeof rawArgs.reuse === "boolean" ? rawArgs.reuse : undefined,
          });
          // 复用合并可能带回旧进度：done_concepts 必须按返回 plan 实算，不得恒报 0
          const doneCount = plan.concepts.filter((c) => c.status === "done" || c.status === "skipped").length;
          return {
            success: true,
            result: "success",
              display: `学习计划已创建/更新（${plan.status}）：${plan.concepts.map((c) => c.concept).join(" → ")}${isPhysicsDeepTeaching ? PHYSICS_PLAN_BUILD_HINT : PLAN_MAP_LINK_HINT}${PREBUILD_ASK_HINT}`,
            data: {
              plan_id: plan.id,
              status: plan.status,
              next: computeNext(plan),
              progress: { done_concepts: doneCount, total_concepts: plan.concepts.length },
            },
          };
        } catch (err) {
          return { success: false, result: "error", display: `创建学习计划失败: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    },

    // ========================================================================
    // update_learning_plan — 可变对象更新（G3）
    // ========================================================================
    update_learning_plan: {
      description:
        "更新学习计划内容（可变对象）：增/删/改概念（concepts）、调 depends_on/parent_id 依赖、改前置（prerequisites）、改概览（overview）、改应用（applications）、改向外连接（extensions，整体覆盖：需传完整条目，改单个状态请用 advance_learning_plan 的 set_extension_status）。计划发现不合理可直接调本工具调整，不必 abandon 重建。concepts 变更会经 sanitize 去环/去悬空；status 变更需符合状态机（completed 无入边）。",
      inputSchema: jsonSchema({
        type: "object" as const,
        properties: {
          plan_id: { type: "string" as const, description: "学习计划 id" },
          patch: {
            type: "object" as const,
            properties: {
              overview: { type: "object" as const, properties: { purpose: { type: "string" as const }, status: { type: "string" as const, enum: ["pending", "active", "done"] } } },
              prerequisites: { type: "array" as const, items: { type: "object" as const } },
              concepts: { type: "array" as const, items: { type: "object" as const } },
              applications: { type: "array" as const, items: { type: "object" as const } },
              extensions: { type: "array" as const, items: { type: "object" as const } },
              status: { type: "string" as const, enum: ["probing", "planning", "active", "paused", "completed", "abandoned"] },
            },
          },
        },
        required: ["plan_id", "patch"],
      }),
      execute: async (rawArgs): Promise<ToolResult> => {
        const planId = String((rawArgs as Record<string, unknown>).plan_id ?? "").trim();
        const patch = (rawArgs as Record<string, unknown>).patch as Record<string, unknown> | undefined;
        if (!planId) return { success: false, result: "error", display: "缺少必要参数：plan_id" };
        if (!patch || typeof patch !== "object" || Array.isArray(patch) || Object.keys(patch).length === 0) {
          return { success: false, result: "error", display: "缺少必要参数：patch（至少含 overview/prerequisites/concepts/applications/extensions/status 之一）" };
        }
        if (!plans) return { success: false, result: "error", display: "学习计划服务不可用" };
        try {
          // extensions 与 create 侧同归一（id 补 ext-N、空 title/空 outside 丢条、非法 kind 回落 combine），
          // 整体覆盖语义：传 extensions 即替换整个数组，需传完整条目；改单个条目状态请用 advance set_extension_status。
          const normalizedPatch = { ...patch } as Record<string, unknown>;
          if (Array.isArray(patch.extensions)) {
            normalizedPatch.extensions = normalizeExtensionEntries(patch.extensions as unknown[]);
          }
          const plan = await plans.updatePlan(userId, planId, normalizedPatch as never);
          const done = plan.concepts.filter((c) => c.status === "done" || c.status === "skipped").length;
          return {
            success: true,
            result: "success",
            display: `计划已更新（${plan.status}，概念 ${done}/${plan.concepts.length}）`,
            data: { plan, next: computeNext(plan), progress: { done_concepts: done, total_concepts: plan.concepts.length } },
          };
        } catch (err) {
          return { success: false, result: "error", display: `更新学习计划失败: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    },

    // ========================================================================
    // advance_learning_plan — 推进计划（状态转移/任务完成/跳过）
    // ========================================================================
    advance_learning_plan: {
      description:
        "推进学习计划状态机：仅 start/pause/resume/abandon 为状态转移；任务进度（task_done/skip_concept/set_prerequisite_status/set_application_status/set_extension_status）仍可用；prebuild 为预构建批量建页（用户确认计划后，全量 scope=full 一次建完讲解加练习加测验，只建第一批 scope=first 建首概念全部页；后台跑即时返回）。prebuild 调用形如 action={type:'prebuild',scope:'full',slugs?}，plan_id 必须用 list/get 查到的真实 id（禁止编造，错了按报错提示纠正）。status 仅 active/done/skipped（passed→done）。",
      inputSchema: jsonSchema({
        type: "object" as const,
        properties: {
          plan_id: { type: "string" as const },
          action: {
            type: "object" as const,
            properties: {
              type: { type: "string" as const, enum: ["start", "pause", "resume", "abandon", "set_prerequisite_status", "task_done", "skip_concept", "set_application_status", "set_extension_status", "prebuild"] },
              prerequisite_id: { type: "string" as const },
              concept_id: { type: "string" as const },
              application_id: { type: "string" as const },
              extension_id: { type: "string" as const },
              status: { type: "string" as const, enum: ["active", "done", "skipped", "passed"], description: "仅 active/done/skipped，passed 自动归一到 done" },
              scope: { type: "string" as const, enum: ["full", "first"], description: "prebuild 专用：full 全量一次建完，first 只建首概念全部页" },
              slugs: { type: "object" as const, description: "prebuild 专用：概念名/标题到英文意译的映射（如直角三角形→right-triangle），缺省服务端回落" },
              physics_groups: PHYSICS_GROUPS_INPUT_SCHEMA,
            },
            required: ["type"],
          },
        },
        required: ["plan_id", "action"],
      }),
      execute: async (rawArgs): Promise<ToolResult> => {
        const planId = String(rawArgs.plan_id ?? "").trim();
        const action = rawArgs.action as { type?: string } | undefined;
        if (!planId || !action?.type) {
          return { success: false, result: "error", display: "缺少必要参数：plan_id / action.type" };
        }
        // service 的 action switch 无 default：未知 type 会静默 no-op 后报"推进成功"，必须白名单拦截
        const requiredFields = ADVANCE_ACTIONS[action.type];
        if (!requiredFields) {
          return { success: false, result: "error", display: `未知 action.type: ${action.type}（合法值：${Object.keys(ADVANCE_ACTIONS).join("/")}）` };
        }
        const actionEntry = action as Record<string, unknown>;
        const missingField = requiredFields.find((f) => !String(actionEntry[f] ?? "").trim());
        if (missingField) {
          return { success: false, result: "error", display: `action.${action.type} 缺少必要参数：${missingField}` };
        }
        // 兼容口语 passed → done（与 shared AdvanceActionSchema 的 transform 一致）
        if (actionEntry.status === "passed") actionEntry.status = "done";
        if (!plans) return { success: false, result: "error", display: "学习计划服务不可用" };
        // prebuild 不进状态机：起批量建页任务，后台跑即时返回
        if (action.type === "prebuild") {
          const scope = String(actionEntry.scope ?? "");
          if (scope !== "full" && scope !== "first") {
            return { success: false, result: "error", display: "action.prebuild 的 scope 须为 full（全量）或 first（只建第一批），请先向用户确认再调用" };
          }
          try {
            const checkedOutlines = actionEntry.physics_outlines === undefined ? undefined : validatePhysicsOutlines(actionEntry.physics_outlines);
            const checkedGroups = actionEntry.physics_groups === undefined ? undefined : validatePhysicsGroups(actionEntry.physics_groups);
            if (checkedGroups && !checkedGroups.success) return { success: false, result: "error", display: `物理板块信息无效：${checkedGroups.errors.join("；")}` };
            if (checkedOutlines && !checkedOutlines.success) {
              return { success: false, result: "error", display: `物理精讲纲要无效：${checkedOutlines.errors.join("；")}` };
            }
            const snapshot = ctx.getSkillSnapshot?.();
            const physicsActive = snapshot?.inherited.some((skill) => skill.name === "physics-station-teaching") ?? false;
            if (checkedOutlines && snapshot && !physicsActive) {
              return { success: false, result: "error", display: "物理精讲 Skill 未激活或已停用，不能使用物理精讲纲要。" };
            }
            // B7 合一入口：starter 落盘 + 统一后台一次调用（ctx.prebuildRunner 注入缝保留）。
            const out = await startUnifiedBatch({
              kind: "prebuild",
              prebuild: {
                dataDir: ctx.dataDir,
                userId,
                plans,
                mapService: ctx.mapService,
                taskService: new TaskBatchService(ctx.dataDir),
                sessionId: ctx.rawLog?.sessionId ?? "",
                selectedNodeId: ctx.selectedNodeId,
                planId,
                scope: scope as "full" | "first",
                slugs: (actionEntry.slugs ?? undefined) as Record<string, string> | undefined,
                ...(!physicsActive && checkedOutlines?.success ? { physicsOutlines: checkedOutlines.outlines } : {}),
                ...(checkedGroups?.success ? { physicsGroups: checkedGroups.groups } : {}),
                llmConfig: ctx.llmConfig,
                ...(ctx.prebuildRunner ? { runner: ctx.prebuildRunner } : {}),
                // S9 B1：执行时刻冻结快照（读 live 激活集；缺席即不带，下游 fail-open）。
                ...(ctx.getSkillSnapshot ? { skillSnapshot: ctx.getSkillSnapshot() } : {}),
              },
            });
            // I-3：快车道直跑起批量后，本 plan 的悬空确认单被取代，清掉防误导下个 turn。
            await discardPendingDecisionsForPlan(ctx.dataDir, userId, planId);
            return {
              success: true,
              result: "success",
              display: physicsActive
                ? `精讲预构建已启动（batch_id=${out.batch_id}，${scope === "full" ? "全量" : "第一批"}），后台先逐个知识点规划纲要，再生成页面；页面总数将在规划完成后确定。请通过 query_batch 查询实际状态。`
                : `预构建已启动（batch_id=${out.batch_id}，${scope === "full" ? "全量" : "第一批"}，共 ${out.task_count} 页，后台逐页生成）：后续用 query_batch 传该 batch_id 查进度，全部 completed 后再向用户汇报；面板对应条目显示生成中，建完一页亮一页；失败的页不阻塞，最后会汇总提醒。`,
              data: { batch_id: out.batch_id, task_count: out.task_count, scope },
            };
          } catch (err) {
            return { success: false, result: "error", display: `预构建启动失败: ${err instanceof Error ? err.message : String(err)}` };
          }
        }
        try {
          const { plan, next } = await plans.advancePlan(userId, planId, action as never);
          const done = plan.concepts.filter((c) => c.status === "done" || c.status === "skipped").length;
          return {
            success: true,
            result: "success",
            display: `计划已推进（${plan.status}，概念 ${done}/${plan.concepts.length}）${next ? `，下一步：${next.phase}${next.ref ? ` ${next.ref}` : ""}` : "，计划完成"}`,
            data: { status: plan.status, next, progress: { done_concepts: done, total_concepts: plan.concepts.length } },
          };
        } catch (err) {
          return { success: false, result: "error", display: `推进失败: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    },

    // ========================================================================
    // get_learning_plan — 读单个计划（前端展示 + Agent 决策）
    // ========================================================================
    get_learning_plan: {
      description: "读取指定学习计划的完整内容（五阶段结构 + 任务状态 + 进度）。",
      readOnly: true,
      silent: true,
      inputSchema: jsonSchema({
        type: "object" as const,
        properties: { plan_id: { type: "string" as const } },
        required: ["plan_id"],
      }),
      execute: async (rawArgs): Promise<ToolResult> => {
        if (!plans) return { success: false, result: "error", display: "学习计划服务不可用" };
        try {
          const planId = String(rawArgs.plan_id ?? "").trim();
          const plan = await plans.getPlan(userId, planId);
          if (!plan) return { success: false, result: "error", display: `学习计划不存在: ${planId}` };
          return { success: true, result: "success", display: `计划「${plan.goal}」（${plan.status}）`, data: { plan } };
        } catch (err) {
          return { success: false, result: "error", display: `读取学习计划失败: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    },

    // ========================================================================
    // list_learning_plans — 进行中计划摘要（session 上下文/续学决策）
    // ========================================================================
    list_learning_plans: {
      description:
        "列出学习计划摘要（目标+进度+下一步）。缺省只列进行中的计划；status 传空数组列出全部。用户说'继续学习'或需要总览时使用。",
      readOnly: true,
      silent: true,
      inputSchema: jsonSchema({
        type: "object" as const,
        properties: {
          status: {
            type: "array" as const,
            items: { type: "string" as const, enum: ["probing", "planning", "active", "paused", "completed", "abandoned"] },
            description: "状态过滤：缺省=进行中；[] = 全部",
          },
        },
      }),
      execute: async (rawArgs): Promise<ToolResult> => {
        if (!plans) return { success: false, result: "error", display: "学习计划服务不可用" };
        try {
          const rawStatus = rawArgs.status;
          // status 非法值（LLM 幻觉）报错让其自纠，而非静默返回空列表被误读为"无计划"
          const requested = Array.isArray(rawStatus) ? rawStatus.map(String) : undefined;
          if (requested) {
            const bad = requested.filter((s) => !VALID_LIST_STATUSES.has(s));
            if (bad.length > 0) {
              return { success: false, result: "error", display: `无效 status 值：${bad.join("、")}（合法值：${[...VALID_LIST_STATUSES].join("/")}；空数组列全部）` };
            }
          }
          const status = requested as LearningPlanStatus[] | undefined;
          const summaries = await plans.listPlans(userId, status ? { status } : undefined);
          return {
            success: true,
            result: "success",
            // C6-85：display 必须带 plan id 全串。根因：旧录制回放把历史幻觉 id
            //（plan-mtw9kb1d-dowr2f）当 canned tool-call 重放；且模型只读 display
            // 文案编造 id（data.plans 里有 id 但模型不看）。双保险。
            display: summaries.length > 0
              ? summaries.map((s) => `${s.goal} [${s.id}]（${s.status}，${s.progress.done_concepts}/${s.progress.total_concepts}）`).join("；")
              : "暂无进行中的学习计划",
            data: { plans: summaries },
          };
        } catch (err) {
          return { success: false, result: "error", display: `读取学习计划列表失败: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    },
  };
}
