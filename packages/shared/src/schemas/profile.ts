import { z } from "zod";

/**
 * Profile 数据模型（v2.3）——三级树状 Memory：全局（student）→ 学科 → 知识点树。
 * 与知识地图解耦：不引用 node_id，用稳定的概念名做实体，概念名 ↔ 节点 label 运行时 join。
 * 详细设计见 docs/profile/02-数据模型.md §3-§6。
 */

/** 每叶子最多保留的证据条数（防无限增长） */
export const MAX_EVIDENCE_PER_LEAF = 8;
/** override 默认有效期（天） */
export const OVERRIDE_TTL_DAYS = 30;

/** 掌握度枚举：unknown = 未评估 */
export const MasteryLevel = z.enum(["mastered", "learning", "weak", "unknown"]);
export type MasteryLevel = z.infer<typeof MasteryLevel>;

// ---------- 证据引用（L3 叶子可追溯来源） ----------
export const EvidenceRefSchema = z.object({
  /** 证据源类型（probe = 前置诊断问卷，09 §9.1） */
  source: z.enum(["mastery", "quiz", "wrongbook", "probe"]),
  /** 来源节点 label（文本性历史，节点删了仍保留，不引 node_id） */
  source_label: z.string(),
  /** 证据时间 ISO 8601 */
  at: z.string().datetime(),
  /** 信号：最近一次正确→mastered；错误→weak；LLM 评估→其 status */
  signal: z.enum(["mastered", "learning", "weak"]),
  /** 可选补充（如错题原因/评估说明） */
  note: z.string().nullable().default(null),
});
export type EvidenceRef = z.infer<typeof EvidenceRefSchema>;

/** override 内联于叶子（弱覆盖：有有效期，过期后派生值回归，残留字段由 UI 清理） */
export const ConceptOverrideSchema = z.object({
  mastery: z.enum(["mastered", "learning", "weak"]),
  reason: z.string().optional(),
  set_at: z.string().datetime(),
  /** 有效期（秒，相对 set_at；到期前 override 完胜，到期后派生值生效） */
  ttl_seconds: z.number().positive().default(OVERRIDE_TTL_DAYS * 86400),
});
export type ConceptOverride = z.infer<typeof ConceptOverrideSchema>;

// ---------- L3 知识点树节点（L2 学科下的树，树状不交叉） ----------
/** L3 知识点树节点（L2 学科下的树，树状不交叉）。
 *  显式 interface 定义递归类型（children 自引用），schema 用 z.ZodType<KnowledgePointNode> 注解避免
 *  z.infer 自引用成环（TS2456）。
 *  茎叶分层：树节点（=map 的 label 层，茎）与概念叶子（=concept 层，叶）同树；
 *  若概念名与某地图节点 label 相同，概念并入该节点（既作目录又作叶子）。
 *  evidence/override 只挂在叶子上。 */
export interface KnowledgePointNode {
  /** 知识点名（稳定，对齐节点 label / mastery.concepts 名） */
  name: string;
  /** 掌握度（unknown = 未评估；override 生效时 = override.mastery） */
  mastery: MasteryLevel;
  /** 冗余：是否 override 生效中（UI 徽章用，reconcile 计算，不手动改） */
  overridden: boolean;
  /** 补充说明（为什么这个状态） */
  note: string | null;
  /** 最近评估时间 */
  last_assessed_at: string | null;
  /** 可追溯证据窗口（最多 MAX_EVIDENCE_PER_LEAF 条，最新在前） */
  evidence: EvidenceRef[];
  /** 用户手动覆盖（弱覆盖；null = 无） */
  override: ConceptOverride | null;
  /** 来源：map = 地图派生；history = 地图已删但保留的学习历史；probe = 前置诊断产生、map 无对应节点（09 §9.2） */
  source: "map" | "history" | "probe";
  /** 子树（树状不交叉） */
  children: KnowledgePointNode[];
}

export const KnowledgePointNodeSchema: z.ZodType<KnowledgePointNode, z.ZodTypeDef, unknown> = z.lazy(() =>
  z.object({
    /** 知识点名（稳定，对齐节点 label / mastery.concepts 名） */
    name: z.string(),
    /** 掌握度（unknown = 未评估；override 生效时 = override.mastery） */
    mastery: MasteryLevel.default("unknown"),
    /** 冗余：是否 override 生效中（UI 徽章用，reconcile 计算，不手动改） */
    overridden: z.boolean().default(false),
    /** 补充说明（为什么这个状态） */
    note: z.string().nullable().default(null),
    /** 最近评估时间 */
    last_assessed_at: z.string().datetime().nullable().default(null),
    /** 可追溯证据窗口（最多 MAX_EVIDENCE_PER_LEAF 条，最新在前） */
    evidence: z.array(EvidenceRefSchema).default([]),
    /** 用户手动覆盖（弱覆盖；null = 无） */
    override: ConceptOverrideSchema.nullable().default(null),
    /** 来源：map = 地图派生；history = 地图已删但保留的学习历史；probe = 前置诊断产生、map 无对应节点 */
    source: z.enum(["map", "history", "probe"]).default("map"),
    /** 子树（树状不交叉） */
    children: z.array(KnowledgePointNodeSchema).default([]),
  })
);

// ---------- L2 学科 ----------
export const SubjectStatsSchema = z.object({
  /** 该学科相关节点数 */
  node_count: z.number().default(0),
  /** 已学（status != unvisited） */
  learned_count: z.number().default(0),
  /** 薄弱知识点数 */
  weak_count: z.number().default(0),
  /** 考试次数 */
  quizzes: z.number().default(0),
});
export type SubjectStats = z.infer<typeof SubjectStatsSchema>;

export const SubjectRecordSchema = z.object({
  /** 学科名（稳定，非 node_id） */
  name: z.string(),
  /** 学科级掌握概览（自然语言，L2 概览注入用；reconcile 幂等不动它） */
  mastery_summary: z.string().optional(),
  stats: SubjectStatsSchema.default({}),
  /** L3 知识点树（树状不交叉） */
  knowledge_tree: z.array(KnowledgePointNodeSchema).default([]),
});
export type SubjectRecord = z.infer<typeof SubjectRecordSchema>;

// ---------- L1 全局 ----------
export const StudentSchema = z.object({
  /** 学段（用户可设） */
  level: z.enum(["primary", "middle", "high", "college", "general"]).optional(),
  /** 年级（用户可设） */
  grade: z.string().optional(),
  /** 偏好难度（用户可设） */
  preferred_difficulty: z.enum(["easy", "medium", "hard"]).optional(),
  /** 自我描述（用户可设，自由文本，覆盖年级/成绩/排名/哪科好，≤500） */
  self_description: z.string().max(500).optional(),
  /** 对该用户有效的解释方式（LLM 挖掘 + 用户可编辑） */
  effective_explanations: z.array(z.string()).default([]),
  /** 卡过的知识点（用户可编辑） */
  struggle_topics: z.array(z.string()).default([]),
  /** 常犯错误类型（用户可编辑） */
  common_mistakes: z.array(z.string()).default([]),
});
export type Student = z.infer<typeof StudentSchema>;

/** AI 推断的学生信息（与 student 解耦：user 权威 > inferred；每次测验可刷新） */
export const InferredStudentSchema = z.object({
  level: z.enum(["primary", "middle", "high", "college", "general"]).optional(),
  grade: z.string().optional(),
  preferred_difficulty: z.enum(["easy", "medium", "hard"]).optional(),
  self_description: z.string().max(500).optional(),
  inferred_at: z.string().datetime(),
  reason: z.string().optional(),
});
export type InferredStudent = z.infer<typeof InferredStudentSchema>;

// ---------- 顶层 ----------
export const UserProfileSchema = z.object({
  _version: z.number().default(1),
  student: StudentSchema.default({}),
  /** AI 推断的学生信息（与 student 解耦，user 权威 > inferred；仅当 student 对应字段为空时在展示层补位） */
  inferred_student: InferredStudentSchema.nullable().default(null),
  subjects: z.array(SubjectRecordSchema).default([]),
  /** 上次 reconcile 时间（惰性失效判定基准） */
  reconcile_at: z.string().datetime().nullable().default(null),
  updated_at: z.string().datetime().nullable().default(null),
});
export type UserProfile = z.infer<typeof UserProfileSchema>;

/** 新建空 Profile（无任何学习数据时 reconcile 的兜底默认值） */
export function emptyProfile(): UserProfile {
  return UserProfileSchema.parse({
    student: {},
    subjects: [],
    reconcile_at: null,
    updated_at: null,
  });
}