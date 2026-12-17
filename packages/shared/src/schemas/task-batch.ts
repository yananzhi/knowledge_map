/**
 * task-batch.ts — TaskBatch 数据结构 Zod schema（S5）。
 *
 * 长程任务编排的任务树持久化结构。TaskBatch 是任务树（taskId → TaskNode，
 * 靠 parentId 串），存 data/{userId}/tasks/{batchId}.json。Orchestrator 多 turn
 * 编排用它驱动 planning→running→reviewing→completed 状态机，S10 resume 用它恢复。
 *
 * 版本化：TaskBatch 自带 _version，独立于 CURRENT_DATA_VERSION（数据 schema）和
 * CURRENT_FORMAT_VERSION（ZIP 包）。首版 _version=1 无 migrator，schema 变更时
 * 按 docs/数据schema设计/数据格式 兼容升级方案.md 走（递增版本 + migrator + 版本化
 * schema + 升级测试）。
 *
 * 设计要点：
 * - shared 不反向依赖 backend，SubAgentType/SubAgentRunResult 在本文件独立定义
 *   schema（字段对齐 backend types.ts，但不 import）
 * - schema 不写 readonly（Zod 不原生支持，与 map.ts/config.ts 一致），backend
 *   service 层需要 readonly 时单独定义 interface 或用 Readonly<> 包装
 */

import { z } from "zod";

// --- Version ---

/** Current TaskBatch schema version. Independent of CURRENT_DATA_VERSION / CURRENT_FORMAT_VERSION. */
export const CURRENT_TASK_BATCH_VERSION = 2 as const;

/** All TaskBatch versions this code can parse. */
export const SUPPORTED_TASK_BATCH_VERSIONS = [1, 2] as const;

// --- SubAgentType (mirrors backend sub-agent/types.ts, kept independent here) ---

export const SubAgentTypeSchema = z.enum(["page-gen", "animation-gen", "review", "explore", "generic"]);
export type TaskSubAgentType = z.infer<typeof SubAgentTypeSchema>;

// --- SubAgentRunResult (mirrors backend SubAgentRunResult, for TaskNode.result) ---

export const SubAgentRunResultSchema = z.object({
  status: z.enum(["completed", "failed", "needs-decomposition"]),
  failureCode: z.literal("capability_missing").optional(),
  report: z.string(),
  artifacts: z.object({
    updatedNodeIds: z.array(z.string()),
    files: z.array(z.string()),
  }),
  metrics: z.object({
    tokens: z.object({
      inputTokens: z.number().optional(),
      outputTokens: z.number().optional(),
    }).optional(),
    steps: z.number(),
    durationMs: z.number(),
  }),
  decompositionRequest: z.object({
    reason: z.string(),
    suggestedChildType: SubAgentTypeSchema,
    suggestedChildSpec: z.record(z.unknown()),
  }).optional(),
});
export type TaskSubAgentRunResult = z.infer<typeof SubAgentRunResultSchema>;

// --- SubTaskSpec (design doc §5.1) ---

const SubTaskSpecV1Schema = z.object({
  type: SubAgentTypeSchema,
  description: z.string(),
  acceptanceCriteria: z.array(z.string()),
  inputs: z.object({
    nodeId: z.string().optional(),
    parentId: z.string().optional(),
    htmlFilename: z.string().optional(),
    constraints: z.record(z.unknown()).optional(),
  }),
  dependsOn: z.array(z.string()).optional(),
  // Partial<SubAgentSpec> 覆盖默认（如 reviewType, thoroughness）——用 Record 避免循环引用
  config: z.record(z.unknown()).optional(),
});
export const TaskTypeSchema = z.union([SubAgentTypeSchema, z.literal("main-agent")]);
export const SubTaskSpecSchema = SubTaskSpecV1Schema.extend({ type: TaskTypeSchema });
export type SubTaskSpec = z.infer<typeof SubTaskSpecSchema>;

// --- TaskNode status ---

export const TaskNodeStatusSchema = z.enum([
  "pending", "running", "suspended", "completed", "failed", "interrupted",
]);
export type TaskNodeStatus = z.infer<typeof TaskNodeStatusSchema>;

// --- TaskNode ---

const TaskNodeV1Schema = z.object({
  id: z.string(),
  parentId: z.string().nullable(),
  type: SubAgentTypeSchema,
  spec: SubTaskSpecV1Schema,
  status: TaskNodeStatusSchema,
  result: SubAgentRunResultSchema.optional(),
  childIds: z.array(z.string()).default([]),
  attempt: z.number().int().nonnegative().default(0),
  createdAt: z.string(),
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
});
export const MainAgentHandoffSchema = z.object({
  operationId: z.string().min(1),
  state: z.enum(["pending", "running", "retry_wait", "needs_user", "uncertain", "completed", "failed", "cancelled"]),
  attemptId: z.string().min(1).optional(),
  reason: z.string().optional(),
  nextAttemptAt: z.string().optional(),
  manualResolution: z.object({
    sessionId: z.string().min(1),
    attemptId: z.string().min(1),
    confirmedAt: z.string(),
  }).optional(),
  confirmation: z.object({
    kind: z.literal("delete_referrers"),
    nodeId: z.string().min(1),
    nodeHash: z.string().regex(/^[0-9a-f]{64}$/),
    referrers: z.array(z.string().min(1)),
    approved: z.boolean().default(false),
  }).optional(),
});
export const TaskNodeSchema = TaskNodeV1Schema.extend({
  type: TaskTypeSchema,
  spec: SubTaskSpecSchema,
  handoff: MainAgentHandoffSchema.optional(),
  attemptHistory: z.array(z.object({
    attempt: z.number().int().nonnegative(),
    result: SubAgentRunResultSchema,
    completedAt: z.string().optional(),
  })).optional(),
});
export type TaskNode = z.infer<typeof TaskNodeSchema>;

// --- BatchStatus ---

export const BatchStatusSchema = z.enum([
  "planning", "running", "reviewing", "completed", "failed", "interrupted",
]);
export type BatchStatus = z.infer<typeof BatchStatusSchema>;

// --- SkillSnapshot（Skill 重构 S9：B1 快照，随 batch 创建时刻冻结）---

export const SkillSnapshotSchema = z.object({
  version: z.literal(1),
  /** 常驻块全文（冻结本；无系统 Skill 时为空串）。 */
  always: z.string(),
  /** 创建时刻已激活按需 Skill 的全文（全集：含内置，GATE-1 定案 a）。 */
  inherited: z.array(z.object({ name: z.string(), instructions: z.string() })),
  /** 创建时刻按需清单（注册序；给 B2 分类用）。 */
  manifest: z.array(z.object({ name: z.string(), description: z.string() })),
  /**
   * 清单版本：manifest 按 name 排序后 JSON 序列化（无空格 UTF-8）的 sha256 前 12 位。
   * 只写 trace 供人核对"分类器看到的是哪版清单"，不做任何门控、不参与回放判定。
   */
  manifestVersion: z.string(),
});
export type SkillSnapshot = z.infer<typeof SkillSnapshotSchema>;

// --- TaskBatch ---

export const TaskBatchSchema = z.object({
  _version: z.literal(CURRENT_TASK_BATCH_VERSION),
  batchId: z.string(),
  userRequest: z.string(),
  parentSessionId: z.string(),
  status: BatchStatusSchema,
  concurrency: z.number().int().positive().default(2),
  rootTaskId: z.string(),
  tasks: z.record(z.string(), TaskNodeSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
  traceId: z.string(),
  /**
   * B1 Skill 快照（可选）。新增可选字段，按兼容文档"不改变数据结构版本"（惰性升级）：
   * 老 batch 无此键照样解析，下游读到缺席即"无快照"fail-open。_version 保持 1，不写 migrator。
   */
  skillSnapshot: SkillSnapshotSchema.optional(),
});
export type TaskBatch = z.infer<typeof TaskBatchSchema>;

/** v1 与 v2 分别验证；转换不改原对象，也不自动覆写旧文件。 */
export const TaskBatchV1Schema = TaskBatchSchema.extend({
  _version: z.literal(1),
  tasks: z.record(z.string(), TaskNodeV1Schema),
});

export function upgradeTaskBatch(raw: unknown): TaskBatch {
  const version = z.object({ _version: z.number() }).parse(raw)._version;
  if (version === 1) {
    const legacy = TaskBatchV1Schema.parse(raw);
    return TaskBatchSchema.parse({ ...legacy, _version: CURRENT_TASK_BATCH_VERSION });
  }
  return TaskBatchSchema.parse(raw);
}
