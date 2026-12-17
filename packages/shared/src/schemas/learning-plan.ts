import { z } from "zod";

/**
 * 主题学习计划（ToDoList）数据模型（v2.1/v2.2）。
 * 归属模型：按主题归属、多 plan 并存、单文件 `plans[]`、作为 session 上下文。
 * 结构模型：固定阶段模板（用途概览 → 前置检查 → 核心子知识点 → 综合应用 → 向外连接），带 parent_id 的 DAG。
 * 详细设计见 docs/profile/02-数据模型.md §7。
 */

export const LearningTaskType = z.enum(["intro", "exercise", "quiz", "review", "application"]);

export const LearningTaskSchema = z.object({
  task_type: LearningTaskType,
  /** 目标概念名（"生成X介绍页"），由概念名运行时解析到节点 */
  target_concept: z.string(),
  /** 运行时解析回填的节点提示（非权威，可失效） */
  node_id: z.string().optional(),
  status: z.enum(["pending", "active", "done", "skipped"]).default("pending"),
});
export type LearningTask = z.infer<typeof LearningTaskSchema>;

export const LearningConceptEntrySchema = z.object({
  /** 概念条目 id（DAG 节点 id） */
  id: z.string(),
  /** DAG 父指针（root 概念为 null；LLM 生成的骨架常漏该字段，缺省补 null） */
  parent_id: z.string().nullable().default(null),
  /** 概念名（对齐 mastery.concepts / 节点 label） */
  concept: z.string(),
  /** 直链：该概念在知识地图中的对应节点（可失效，删除节点时由 detach 清理） */
  node_id: z.string().optional(),
  mastery: z.enum(["mastered", "learning", "weak", "unknown"]).default("unknown"),
  /** 前置概念 vs 目标本身 */
  is_prerequisite: z.boolean().default(false),
  /** 依赖的概念 id 列表（DAG 边，可跨 plan 引用） */
  depends_on: z.array(z.string()).default([]),
  status: z.enum(["pending", "active", "done", "skipped"]).default("pending"),
  tasks: z.array(LearningTaskSchema).default([]),
});
export type LearningConceptEntry = z.infer<typeof LearningConceptEntrySchema>;

/** 阶段 0：用途概览 */
export const PlanOverviewSchema = z.object({
  /** 实际用途（生成介绍页用） */
  purpose: z.string(),
  status: z.enum(["pending", "active", "done"]).default("pending"),
});
export type PlanOverview = z.infer<typeof PlanOverviewSchema>;

/** 阶段 1：前置检查条目 */
export const PlanPrerequisiteSchema = z.object({
  /** 前置条目 id */
  id: z.string(),
  /** 前置概念名 */
  concept: z.string(),
  /** 直链：该前置在知识地图中的对应节点（可失效，删除节点时由 detach 清理；与 ref 正交） */
  node_id: z.string().optional(),
  /** 跨 plan 引用（DAG 边）：指向另一 plan 的某概念；无则仅本地概念 */
  ref: z.object({
    plan_id: z.string().optional(),
    concept: z.string().optional(),
  }).nullable().default(null),
  /** 探测方式：固定复用聊天内轻量问答（probe_concept_mastery + assess_probe_answer） */
  probe_type: z.literal("chat").default("chat"),
  status: z.enum(["pending", "active", "done", "skipped", "passed"]).transform((v) => (v === "passed" ? "done" : v)).default("pending") as unknown as z.ZodType<"pending" | "active" | "done" | "skipped">,
});
export type PlanPrerequisite = z.infer<typeof PlanPrerequisiteSchema>;

/** 阶段 3：综合应用条目 */
export const PlanApplicationSchema = z.object({
  id: z.string(),
  /** 应用标题（如"勾股定理的实际测量"） */
  title: z.string(),
  /** 交叉涉及的知识点概念名 */
  involves: z.array(z.string()).default([]),
  /** 综合应用页（生成，含应用题） */
  node_id: z.string().optional(),
  status: z.enum(["pending", "active", "done", "skipped", "passed"]).transform((v) => (v === "passed" ? "done" : v)).default("pending") as unknown as z.ZodType<"pending" | "active" | "done" | "skipped">,
});
export type PlanApplication = z.infer<typeof PlanApplicationSchema>;

/** 向外连接类型：variant 变体 / combine 组合 / generalize 推广 / realworld 现实映射 */
export const ExtensionKind = z.enum(["variant", "combine", "generalize", "realworld"]);
export type ExtensionKind = z.infer<typeof ExtensionKind>;

/** 阶段 4：向外连接条目（当前知识与其他知识的结合点，可选） */
export const PlanExtensionSchema = z.object({
  id: z.string(),
  /** 结合点标题（如"三角形的外接圆"） */
  title: z.string(),
  /** 结合类型 */
  kind: ExtensionKind,
  /** 关联的内部概念 id（必须在 concepts 中存在，悬空项会被过滤） */
  relates_to: z.array(z.string()).default([]),
  /** 外部概念名（plan 之外的知识，自由文本，如"三角形"） */
  outside: z.array(z.string()).default([]),
  /** 一句话：为什么这两者相关 */
  why: z.string(),
  /** 直链：该结合点在知识地图中的对应节点（可失效，删除节点时由 detach 清理） */
  node_id: z.string().optional(),
  status: z.enum(["pending", "active", "done", "skipped", "passed"]).transform((v) => (v === "passed" ? "done" : v)).default("pending") as unknown as z.ZodType<"pending" | "active" | "done" | "skipped">,
});
export type PlanExtension = z.infer<typeof PlanExtensionSchema>;

export const LearningPlanStatus = z.enum([
  "probing", "planning", "active", "paused", "completed", "abandoned",
]);
export type LearningPlanStatus = z.infer<typeof LearningPlanStatus>;

/** 预构建批次记录：用户确认计划后起的批量建页任务与计划的关联 */
export const PlanPrebuildScope = z.enum(["full", "first"]);
export type PlanPrebuildScope = z.infer<typeof PlanPrebuildScope>;

export const PlanPrebuildStatus = z.enum(["running", "completed", "failed"]);
export type PlanPrebuildStatus = z.infer<typeof PlanPrebuildStatus>;

export const PlanPrebuildSchema = z.object({
  /** 批量任务 id（对应 tasks/{batch_id}.json） */
  batch_id: z.string(),
  /** 全量一次建完 / 只建第一批（首概念全部页） */
  scope: PlanPrebuildScope,
  /** 批次状态（随批量任务推进更新） */
  status: PlanPrebuildStatus,
});
export type PlanPrebuild = z.infer<typeof PlanPrebuildSchema>;

/** 学习计划数据版本（与 manifest 的 data_version 独立：前者是计划货物格式，后者是节点货物格式）。 */
export const CURRENT_PLAN_VERSION = 1;

export const LearningPlanSchema = z.object({
  _version: z.number().default(1),
  id: z.string(),
  goal: z.string(),
  goal_concept: z.string(),
  status: LearningPlanStatus,
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  /** 阶段 0：用途概览 */
  overview: PlanOverviewSchema.default({ purpose: "" }),
  /** 阶段 1：前置检查 */
  prerequisites: z.array(PlanPrerequisiteSchema).default([]),
  /** 阶段 2：核心子知识点（DAG 树） */
  concepts: z.array(LearningConceptEntrySchema).default([]),
  /** 阶段 3：综合应用 */
  applications: z.array(PlanApplicationSchema).default([]),
  /** 阶段 4：向外连接（结合点，可选；旧数据 parse 自动补空数组） */
  extensions: z.array(PlanExtensionSchema).default([]),
  /** 预构建批次（用户确认后批量建页；旧数据无此字段，parse 后为 undefined） */
  prebuild: PlanPrebuildSchema.optional(),
});
export type LearningPlan = z.infer<typeof LearningPlanSchema>;

/** 单文件多 plan：learning-plan.json 顶层结构 */
export const LearningPlansFileSchema = z.object({
  _version: z.number().default(1),
  plans: z.array(LearningPlanSchema).default([]),
});
export type LearningPlansFile = z.infer<typeof LearningPlansFileSchema>;

// ---------------------------------------------------------------------------
// 计划推进 API 类型（09 增量 6：HTTP 路由 /api/learning-plans 与前端面板共用）
// ---------------------------------------------------------------------------

/** 推进动作（与 LearningPlanService.advancePlan 的 action 一一对应） */
export const AdvanceActionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("start") }),
  z.object({ type: z.literal("pause") }),
  z.object({ type: z.literal("resume") }),
  z.object({ type: z.literal("abandon") }),
  z.object({
    type: z.literal("set_prerequisite_status"),
    prerequisite_id: z.string(),
    // 兼容口语 passed（LLM 常把 done 说成 passed），归一到 done
    status: z.enum(["active", "done", "skipped", "passed"]).transform((v) => (v === "passed" ? "done" : v)) as unknown as z.ZodType<"active" | "done" | "skipped">,
  }),
  z.object({ type: z.literal("task_done"), concept_id: z.string() }),
  z.object({ type: z.literal("skip_concept"), concept_id: z.string() }),
  z.object({
    type: z.literal("set_application_status"),
    application_id: z.string(),
    status: z.enum(["active", "done", "skipped", "passed"]).transform((v) => (v === "passed" ? "done" : v)) as unknown as z.ZodType<"active" | "done" | "skipped">,
  }),
  z.object({
    type: z.literal("set_extension_status"),
    extension_id: z.string(),
    status: z.enum(["active", "done", "skipped", "passed"]).transform((v) => (v === "passed" ? "done" : v)) as unknown as z.ZodType<"active" | "done" | "skipped">,
  }),
  // prebuild 不进状态机（advancePlan 显式拒绝，见 learning-plan-service.ts）：
  // 面板/路由只做 schema 校验放行，实际起批量走预构建通道（C4 接线）。
  // scope 必填（工具层 ADVANCE_ACTIONS prebuild: ["scope"] 对齐），slugs 可选。
  z.object({
    type: z.literal("prebuild"),
    scope: z.enum(["full", "first"]),
    slugs: z.record(z.string(), z.string()).optional(),
  }),
]);
export type AdvanceAction = z.infer<typeof AdvanceActionSchema>;

/** 固定阶段序的下一步（overview → prerequisite → concept → application → extension） */
export interface PlanNext {
  phase: "overview" | "prerequisite" | "concept" | "application" | "extension";
  ref?: string;
  task_type?: string;
}

/** 列表摘要（GET /api/learning-plans/:userId 的条目；done_concepts 含 skipped） */
export interface LearningPlanSummary {
  id: string;
  goal: string;
  goal_concept: string;
  status: LearningPlanStatus;
  created_at: string;
  updated_at: string;
  progress: { done_concepts: number; total_concepts: number };
  next: PlanNext | null;
}