import { z } from "zod";

// --- Data version ---

/** Current data version. Stored in map.json _version. */
export const CURRENT_DATA_VERSION = 19;

/** All data versions this code can parse. */
export const SUPPORTED_DATA_VERSIONS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19] as const;

/** Map legacy status values (removed in V2) to their V2 replacements. */
export const LEGACY_NODE_STATUS_MAP: Record<string, string> = {
  learning: "unvisited",
};

// --- Node status ---

export const NodeStatus = z.enum(["unvisited", "mastered", "need_review"]);

/** V1 NodeStatus — includes "learning" which was removed in V2. */
export const NodeStatusV1 = z.enum(["unvisited", "learning", "mastered", "need_review"]);

export function isValidTransition(_from: string, _to: string): boolean {
  // 节点状态系统尚未设计完善，暂时允许所有转换
  return true;
}

// --- Node type ---

const LegacyNodeTypeSchema = z.enum([
  "knowledge",        // organizational/conceptual node (folder, topic)
  "page:intro",       // introductory content page
  "page:exercise",    // practice/exercise page
  "page:review",      // review/summary page
  "page:quiz",        // quiz/test page
  "page:wrongbook",   // wrong-book node (aggregates wrong questions)
  "page:reference",   // reference/cheatsheet page
  "page:other",       // other uncategorized page type
]);

/** V18 及以前的节点类型快照（仍含 page:exercise）。V19 起练习页统一并入 page:quiz。
 *  V17/V18 历史 schema 必须使用这份冻结枚举，不能在删除枚举值时连带让老数据无法解析。 */
export const NodeTypeV18Schema = z.enum([
  "knowledge",
  "page:intro",
  "page:exercise",
  "page:review",
  "page:quiz",
  "page:wrongbook",
  "page:reference",
  "page:other",
  "page:note",
]);
export type NodeTypeV18 = z.infer<typeof NodeTypeV18Schema>;

/** 当前节点类型（V19+）：题页统一为 page:quiz，不再有 page:exercise。
 *  历史版本 schema（V1–V16）使用 LegacyNodeTypeSchema，V17–V18 使用 NodeTypeV18Schema。 */
export const NodeTypeSchema = z.enum([
  "knowledge",
  "page:intro",
  "page:review",
  "page:quiz",
  "page:wrongbook",
  "page:reference",
  "page:other",
  "page:note",
]);

export const NODE_TYPE_VALUES = NodeTypeSchema.options;
export type NodeType = z.infer<typeof NodeTypeSchema>;

/** Node types exposed by generic create/update tools. Notes have a dedicated API. */
export const USER_CREATABLE_NODE_TYPE_VALUES = [
  "knowledge",
  "page:intro",
  "page:review",
  "page:quiz",
  "page:reference",
  "page:other",
] as const satisfies readonly NodeType[];

/** Generic Agent schemas keep their historical types except for notes, which have a dedicated API. */
export const GENERIC_NODE_TYPE_VALUES = [
  "knowledge",
  "page:intro",
  "page:review",
  "page:quiz",
  "page:wrongbook",
  "page:reference",
  "page:other",
] as const satisfies readonly NodeType[];

// --- Node guidance schemas ---
// Defined before KnowledgeNodeSchema so the node schema can embed guidance.

export const GuidanceWordSchema = z.object({
  text: z.string(),
  message: z.string(),
});

export type GuidanceWord = z.infer<typeof GuidanceWordSchema>;

export const ChildStatusDistributionSchema = z.object({
  unvisited: z.number(),
  need_review: z.number(),
  mastered: z.number(),
});

export type ChildStatusDistribution = z.infer<typeof ChildStatusDistributionSchema>;

export const NodeGuidanceGeneratedForSchema = z.object({
  status: z.string(),
  mastery: z.string().nullable(),
  last_topic: z.string().nullable(),
  child_count: z.number(),
  child_status_distribution: ChildStatusDistributionSchema,
  weak_concepts: z.array(z.string()),
  latest_score: z.number().nullable(),
  node_type: z.string(),
});

export type NodeGuidanceGeneratedFor = z.infer<typeof NodeGuidanceGeneratedForSchema>;

export const NodeGuidanceSchema = z.object({
  words: z.array(GuidanceWordSchema),
  generated_at: z.string().datetime(),
  generated_for: NodeGuidanceGeneratedForSchema,
});

export type NodeGuidance = z.infer<typeof NodeGuidanceSchema>;

// --- node.json schema (structural metadata) ---

/** V1 node.json schema — accepts "learning" status. */
export const KnowledgeNodeV1Schema = z.object({
  id: z.string(),
  label: z.string(),
  parent: z.string().optional(),
  children: z.array(z.string()).default([]),
  level: z.enum(["primary", "middle", "high", "college", "general"]).default("general"),
  grade: z.string().optional(),
  tags: z.array(z.string()).default([]),
  status: NodeStatusV1.default("unvisited"),
  relations: z.array(z.string()).default([]),
  node_type: LegacyNodeTypeSchema.default("knowledge"),
  html_files: z.array(z.string()).default([]),
  _version: z.number().default(1),
});

/** V6 node.json schema — guidance was still a separate guidance.json file. */
export const KnowledgeNodeV6Schema = z.object({
  id: z.string(),
  label: z.string(),
  parent: z.string().optional(),
  children: z.array(z.string()).default([]),
  level: z.enum(["primary", "middle", "high", "college", "general"]).default("general"),
  grade: z.string().optional(),
  tags: z.array(z.string()).default([]),
  status: NodeStatus.default("unvisited"),
  relations: z.array(z.string()).default([]),
  node_type: LegacyNodeTypeSchema.default("knowledge"),
  html_files: z.array(z.string()).default([]),
  _version: z.number().default(1),
});

/** V7..V13 的 node.json 形状快照（guidance 已内嵌；**没有** `primary_html_file`）。
 *  保留它的意义：解析老版本节点时不得凭空注入新字段（否则"读一次再写回"会静默升级数据）。
 *  V14 形状见下方 `KnowledgeNodeV14Schema`，当前形状见 `KnowledgeNodeSchema`（V17+）。 */
export const KnowledgeNodeV13Schema = z.object({
  id: z.string(),
  label: z.string(),
  parent: z.string().optional(),
  children: z.array(z.string()).default([]),
  level: z.enum(["primary", "middle", "high", "college", "general"]).default("general"),
  grade: z.string().optional(),
  tags: z.array(z.string()).default([]),
  status: NodeStatus.default("unvisited"),
  relations: z.array(z.string()).default([]),
  node_type: LegacyNodeTypeSchema.default("knowledge"),
  html_files: z.array(z.string()).default([]),
  /** Node guidance embedded in node.json (V7+). null when not yet generated. */
  guidance: NodeGuidanceSchema.nullable().default(null),
  _version: z.number().default(1),
});

/** V14 node.json 形状快照（有 `primary_html_file`，**没有** `link_target`）。
 *  保留它的意义与 V13 快照同：解析 V14 节点时不得凭空注入 V15 字段
 *  （否则"读一次再写回"会静默升级数据形状而 `_version` 仍是 14）。
 *  当前形状见下方 `KnowledgeNodeSchema`（V15+）。 */
export const KnowledgeNodeV14Schema = z.object({
  id: z.string(),
  label: z.string(),
  parent: z.string().optional(),
  children: z.array(z.string()).default([]),
  level: z.enum(["primary", "middle", "high", "college", "general"]).default("general"),
  grade: z.string().optional(),
  tags: z.array(z.string()).default([]),
  status: NodeStatus.default("unvisited"),
  relations: z.array(z.string()).default([]),
  node_type: LegacyNodeTypeSchema.default("knowledge"),
  html_files: z.array(z.string()).default([]),
  /** Node guidance embedded in node.json (V7+). null when not yet generated. */
  guidance: NodeGuidanceSchema.nullable().default(null),
  /** 显式绑定页面（V14+）。null = 未绑定，读侧回落派生规则。 */
  primary_html_file: z.string().nullable().default(null),
  _version: z.number().default(1),
});
/** V15 (current) node.json schema — 新增软链接指针 `link_target`（见 plan/softlink）。
 *  语义（见 plan/softlink/01-设计文档-软链接知识节点.md §3）：
 *   · `null` = 真节点（拥有自己的 node.json/mastery/html）；
 *   · 非空字符串 = 软链接节点，指向的真节点 id（自身无页面、无独立进度，读侧代理到目标）；
 *   · 约束（写侧 Guard 强制，schema 只保形状）：link 的 `children` 恒空、`html_files` 恒空、
 *     `primary_html_file` 恒 null，不允许 link-to-link、自指、指向不存在的 id。
 *  ⚠️ 注意：默认值 `null` 只会作用于"解析时缺字段"的对象；写盘时**不要**用它覆盖已有值。
 *  其余字段语义见 V14 注释（`primary_html_file` 显式绑定）。 */
/** V15 node.json schema snapshot — adds `link_target`; note types and UID are not valid yet. */
export const KnowledgeNodeV15Schema = z.object({
  id: z.string(),
  label: z.string(),
  parent: z.string().optional(),
  children: z.array(z.string()).default([]),
  level: z.enum(["primary", "middle", "high", "college", "general"]).default("general"),
  grade: z.string().optional(),
  tags: z.array(z.string()).default([]),
  status: NodeStatus.default("unvisited"),
  relations: z.array(z.string()).default([]),
  node_type: LegacyNodeTypeSchema.default("knowledge"),
  html_files: z.array(z.string()).default([]),
  /** Node guidance embedded in node.json (V7+). null when not yet generated. */
  guidance: NodeGuidanceSchema.nullable().default(null),
  /** Explicit primary page binding (V14+). */
  primary_html_file: z.string().nullable().default(null),
  /** Soft-link target (V15+). */
  link_target: z.string().nullable().default(null),
  _version: z.number().default(1),
});

/** V16 node.json snapshot ? same stored fields as V15, frozen before note support. */
export const KnowledgeNodeV16Schema = z.object({
  id: z.string(),
  label: z.string(),
  parent: z.string().optional(),
  children: z.array(z.string()).default([]),
  level: z.enum(["primary", "middle", "high", "college", "general"]).default("general"),
  grade: z.string().optional(),
  tags: z.array(z.string()).default([]),
  status: NodeStatus.default("unvisited"),
  relations: z.array(z.string()).default([]),
  node_type: LegacyNodeTypeSchema.default("knowledge"),
  html_files: z.array(z.string()).default([]),
  guidance: NodeGuidanceSchema.nullable().default(null),
  primary_html_file: z.string().nullable().default(null),
  link_target: z.string().nullable().default(null),
  _version: z.number().default(1),
});

function refineNoteNode(node: {
  node_type: string;
  note_uid?: string;
  link_target: string | null;
  html_files: string[];
  primary_html_file: string | null;
}, context: z.RefinementCtx): void {
  if (node.node_type === "page:note") {
    if (!node.note_uid) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["note_uid"], message: "page:note requires a UUID note_uid" });
    }
    if (node.link_target !== null) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["link_target"], message: "page:note cannot be a soft link" });
    }
    if (node.html_files.length !== 0) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["html_files"], message: "page:note cannot contain HTML files" });
    }
    if (node.primary_html_file !== null) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["primary_html_file"], message: "page:note cannot bind an HTML file" });
    }
  } else if (node.note_uid !== undefined) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["note_uid"], message: "note_uid is only valid on page:note nodes" });
  }
}

/** V17 node.json schema — introduces the Markdown note node type and its immutable identity.
 *  冻结使用 NodeTypeV18Schema（含 page:exercise），保证 V17 数据始终可解析。 */
export const KnowledgeNodeV17Schema = KnowledgeNodeV16Schema.extend({
  node_type: NodeTypeV18Schema.default("knowledge"),
  /** Present only on real page:note nodes; never generated while reading legacy nodes. */
  note_uid: z.string().uuid().optional(),
}).superRefine(refineNoteNode);

/** V18 node.json snapshot — V18 changes tree relationships on disk and still uses the V17 fields
 *  (including the legacy page:exercise type). */
export const KnowledgeNodeV18Schema = KnowledgeNodeV17Schema;

/** V19 node.json snapshot — page:exercise is merged into page:quiz; note fields unchanged. */
export const KnowledgeNodeSchema = KnowledgeNodeV16Schema.extend({
  node_type: NodeTypeSchema.default("knowledge"),
  /** Present only on real page:note nodes; never generated while reading legacy nodes. */
  note_uid: z.string().uuid().optional(),
}).superRefine(refineNoteNode);

/** 是否软链接节点（`link_target` 为非空字符串即 link；null/undefined/空串均为真节点）。
 *  空串判负："" 不可能是合法节点 id（见 docs/node-id约束.md），读侧必须按真节点处理，
 *  非法值的拒绝由写侧 Guard 负责（schema 只保形状，沿 `primary_html_file` 既有宽容）。 */
export function isLinkNode(node: { link_target?: string | null }): boolean {
  return typeof node.link_target === "string" && node.link_target.length > 0;
}

/** Resolve the correct node.json schema for a given data version. */
export function resolveNodeSchema(version: number): z.ZodType {
  if (version === 1) return KnowledgeNodeV1Schema;
  if (version <= 6) return KnowledgeNodeV6Schema;
  // V7..V13 的形状一致（无 primary_html_file）；老版本不得被注入新字段
  if (version <= 13) return KnowledgeNodeV13Schema;
  // V14 形状 = V13 + primary_html_file（无 link_target）；V14 不得被注入 V15 字段
  if (version <= 14) return KnowledgeNodeV14Schema;
  if (version === 15) return KnowledgeNodeV15Schema;
  if (version === 16) return KnowledgeNodeV16Schema;
  if (version === 17) return KnowledgeNodeV17Schema;
  if (version === 18) return KnowledgeNodeV18Schema;
  return KnowledgeNodeSchema;
}

// --- mastery.json schema (learning process data) ---

export const MasterySchema = z.object({
  mastery: z.string().optional(),
  last_topic: z.string().optional(),
  first_learn: z.string().datetime().optional(),
  last_review: z.string().datetime().optional(),
  _version: z.number().default(1),
});

export type Mastery = z.infer<typeof MasterySchema>;

// --- V3 Mastery extensions (SC-2) ---
// Per §8a.3 of 考试数据格式详细设计.md

/** Single knowledge-point mastery record */
export const ConceptMasteryRecordSchema = z.object({
  /** Fine-grained concept name (e.g. "分子定义", "通分") */
  concept: z.string(),
  /** Mastery status determined by LLM assessment */
  status: z.enum(["mastered", "learning", "weak"]),
  /** Optional explanation for this status */
  note: z.string().nullable(),
  /** Last time this concept was assessed — ISO 8601 */
  last_assessed_at: z.string().datetime(),
  /** Exam node ID of the most recent assessment */
  source_exam_node: z.string(),
});

export type ConceptMasteryRecord = z.infer<typeof ConceptMasteryRecordSchema>;

/** V3 Mastery schema — adds quiz metadata and concept-level records */
export const MasteryV3Schema = MasterySchema.extend({
  /** Number of quiz submissions for this node */
  quiz_count: z.number().default(0),
  /** Most recent quiz time — ISO 8601, optional (undefined if never quizzed) */
  last_quiz_at: z.string().datetime().optional(),
  /** Per-concept mastery records */
  concepts: z.array(ConceptMasteryRecordSchema).default([]),
  /** V3 version stamp */
  _version: z.number().default(3),
});

export type MasteryV3 = z.infer<typeof MasteryV3Schema>;

/** Resolve the correct mastery.json schema for a given data version. */
export function resolveMasterySchema(version: number): z.ZodType {
  if (version >= 3) return MasteryV3Schema;
  return MasterySchema;
}

// --- Merged KnowledgeNode type (API / in-memory use) ---
// Page=Node: pages are no longer embedded. HTML files live directly in the node folder.
// has_html is determined at runtime by checking if an .html file exists in the node directory.

export type KnowledgeNode = z.infer<typeof KnowledgeNodeSchema> & Mastery;

/** V3 KnowledgeNode type — includes concept-level mastery records */
export type KnowledgeNodeV3 = z.infer<typeof KnowledgeNodeSchema> & MasteryV3;

// --- Map root ---

export const MapRootSchema = z.object({
  _version: z.number().default(1),
  /** If true, a migration attempt failed and was rolled back. Code should use _version schema, not CURRENT. */
  _migration_failed: z.boolean().default(false),
  id: z.string(),
  label: z.string(),
  children: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      ref: z.string(),
    })
  ),
});

export type MapRoot = z.infer<typeof MapRootSchema>;

// --- Special node schemas ---

export const TrashEntrySchema = z.object({
  id: z.string(),
  label: z.string(),
  deleted_at: z.string().datetime(),
});

export type TrashEntry = z.infer<typeof TrashEntrySchema>;

export const TrashSchema = z.object({
  entries: z.array(TrashEntrySchema).default([]),
});

export type Trash = z.infer<typeof TrashSchema>;

export const InboxSchema = z.object({
  entries: z.array(KnowledgeNodeSchema).default([]),
});

export type Inbox = z.infer<typeof InboxSchema>;

export const OrphanEntrySchema = z.object({
  id: z.string(),
  reason: z.string(),
  detected_at: z.string().datetime(),
});

export type OrphanEntry = z.infer<typeof OrphanEntrySchema>;

export const OrphanSchema = z.object({
  entries: z.array(OrphanEntrySchema).default([]),
});

export type Orphan = z.infer<typeof OrphanSchema>;

// --- Action record schema (actions.jsonl) ---

export const ActionRecordSchema = z.object({
  ts: z.string().datetime(),
  node_id: z.string(),
  action: z.enum(["start_learn", "complete_page", "quiz_result", "review"]),
  detail: z.string().optional(),
  score: z.number().min(0).max(100).optional(),
  session_id: z.string().optional(),
});

export type ActionRecord = z.infer<typeof ActionRecordSchema>;

/** Fallback guidance words for unvisited nodes */
const UNVISITED_FALLBACK: GuidanceWord[] = [
  { text: "看看介绍", message: "我想学这个，先给我看看介绍" },
  { text: "有啥子话题？", message: "这个下面有哪些子话题？" },
  { text: "生活里哪用？", message: "这个在生活中哪里用得到？" },
];

/** Fallback guidance words for need_review nodes */
const NEED_REVIEW_FALLBACK: GuidanceWord[] = [
  { text: "复习一下", message: "帮我复习一下这个知识点" },
  { text: "做几道题", message: "给我出几道题练练" },
  { text: "我哪里不会？", message: "告诉我这个知识点我哪里还不太会" },
];

/** Fallback guidance words for mastered nodes */
const MASTERED_FALLBACK: GuidanceWord[] = [
  { text: "试试更难的？", message: "有没有更有挑战性的内容？" },
  { text: "教教别人？", message: "怎么用简单的话给别人解释这个？" },
  { text: "看看关联的", message: "跟这个有关联的其他知识有哪些？" },
];

/** Generic fallback (used when status is unknown) */
export const NODE_FALLBACK_GUIDANCE: GuidanceWord[] = [
  { text: "看看介绍", message: "我想学这个，先给我看看介绍" },
  { text: "做几道题", message: "给我出几道题练练" },
  { text: "生活里哪用？", message: "这个在生活中哪里用得到？" },
];

/** Status-specific fallback mapping */
const NODE_FALLBACK_BY_STATUS: Record<string, GuidanceWord[]> = {
  unvisited: UNVISITED_FALLBACK,
  need_review: NEED_REVIEW_FALLBACK,
  mastered: MASTERED_FALLBACK,
};

/** Get status-appropriate fallback guidance words */
export function getNodeFallback(status: string): GuidanceWord[] {
  return NODE_FALLBACK_BY_STATUS[status] ?? NODE_FALLBACK_GUIDANCE;
}
