/**
 * learning-to-batch.ts — Bridge：学习计划冻结快照 → 批量建页（C5，确定性，无 LLM）。
 *
 * Skill 间只经数据契约通信（总体方案 §3 铁律）：LearningPlanSnapshot → TaskNode specs。
 * Batch 永远消费 Snapshot，不读活计划——用户改计划 → confirm 判 stale → LLM 重 freeze。
 * 跨 turn 确认走持久化 Decision（WAITING_FOR_USER），不靠内存 ask_user（P2 形状）。
 */
import { createHash } from "node:crypto";
import { rename } from "node:fs/promises";
import fse from "fs-extra";
import path from "node:path";
import type { PlanPrebuildScope, SkillSnapshot } from "@knowledge-world/shared";
import type { LearningPlanService } from "../services/learning-plan-service.js";
import type { MapService } from "../services/map-service.js";
import type { TaskBatchService } from "../services/task-batch-service.js";
import { planToSpecsWithSlots, startPrebuildBatch, validatePhysicsGroupCoverage } from "../services/learning-prebuild-service.js";
import { startUnifiedPrebuildPlanning } from "./orchestrator/unified-batch.js";
import { sanitizeId } from "@knowledge-world/shared";
import type { PhysicsGroups, PhysicsOutline } from "./skills/physics-station/outline.js";

export interface PlanSnapshot {
  plan_id: string;
  frozen_at: string;
  /** 冻结时刻 plan.updated_at（stale 判定用） */
  plan_updated_at: string;
  /** 规范内容哈希（stale 判定用，不含 updated_at/prebuild 等易变字段） */
  concepts_hash: string;
}

export type BuildDecisionStatus = "WAITING_FOR_USER" | "decided" | "discarded";

export interface BuildDecision {
  id: string;
  plan_id: string;
  scope: PlanPrebuildScope;
  slugs?: Record<string, string>;
  physics_outlines?: Readonly<Record<string, PhysicsOutline>>;
  physics_deep_teaching?: boolean;
  physics_groups?: PhysicsGroups;
  snapshot: PlanSnapshot;
  status: BuildDecisionStatus;
  created_at: string;
  decided_at?: string;
  batch_id?: string;
}

/** 稳定序列化（key 递归排序），哈希与字段顺序无关 */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function decisionsDir(dataDir: string, userId: string): string {
  return path.join(dataDir, userId, "decisions");
}

function decisionId(): string {
  return `dec-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

async function writeDecisionAtomic(
  dataDir: string,
  userId: string,
  decision: BuildDecision,
): Promise<void> {
  const dir = decisionsDir(dataDir, userId);
  await fse.ensureDir(dir);
  const finalPath = path.join(dir, `${decision.id}.json`);
  const tmpPath = path.join(dir, `.${decision.id}.tmp-${process.pid}`);
  await fse.writeJson(tmpPath, decision, { spaces: 2 });
  await rename(tmpPath, finalPath);
}

async function readDecision(
  dataDir: string,
  userId: string,
  decisionId: string,
): Promise<BuildDecision | null> {
  try {
    return (await fse.readJson(path.join(decisionsDir(dataDir, userId), `${decisionId}.json`))) as BuildDecision;
  } catch {
    return null;
  }
}

/** 冻结计划快照（内容哈希只覆盖建页相关实质字段，updated_at 另记） */
export async function freezePlanSnapshot(
  plans: LearningPlanService,
  userId: string,
  planId: string,
): Promise<PlanSnapshot> {
  const plan = await plans.getPlan(userId, planId);
  if (!plan) throw new Error(`learning-to-batch: plan not found: ${planId}`);
  const material = {
    goal: plan.goal,
    goal_concept: plan.goal_concept,
    overview: plan.overview,
    prerequisites: plan.prerequisites,
    concepts: plan.concepts,
    applications: plan.applications,
    extensions: plan.extensions,
  };
  const concepts_hash = createHash("sha256").update(stableStringify(material)).digest("hex");
  return {
    plan_id: plan.id,
    frozen_at: new Date().toISOString(),
    plan_updated_at: plan.updated_at,
    concepts_hash,
  };
}

/** 建页确认单：同 plan+scope+快照已有 pending → 幂等返回既有 */
export async function createBuildDecision(
  dataDir: string,
  userId: string,
  plans: LearningPlanService,
  planId: string,
  scope: PlanPrebuildScope,
  slugs?: Record<string, string>,
  physicsOutlines?: Readonly<Record<string, PhysicsOutline>>,
  physicsDeepTeaching = false,
  physicsGroups?: PhysicsGroups,
): Promise<BuildDecision> {
  if (physicsOutlines || physicsGroups) {
    const plan = await plans.getPlan(userId, planId);
    if (!plan) throw new Error(`learning-to-batch: plan not found: ${planId}`);
    if (physicsGroups) validatePhysicsGroupCoverage(plan, scope, physicsGroups);
    if (physicsOutlines) planToSpecsWithSlots(plan, {
      scope,
      resolvers: { slugOf: (name) => sanitizeId(slugs?.[name] ?? name), parentIdOf: () => "root" },
      physicsOutlines,
    });
  }
  const snapshot = await freezePlanSnapshot(plans, userId, planId);
  const pending = await listPendingDecisions(dataDir, userId);
  const existing = pending.find(
    (d) => d.plan_id === planId && d.scope === scope && d.snapshot.concepts_hash === snapshot.concepts_hash
      && stableStringify(d.physics_outlines ?? null) === stableStringify(physicsOutlines ?? null)
      && Boolean(d.physics_deep_teaching) === physicsDeepTeaching
      && stableStringify(d.physics_groups ?? null) === stableStringify(physicsGroups ?? null),
  );
  if (existing) return existing;
  const decision: BuildDecision = {
    id: decisionId(),
    plan_id: planId,
    scope,
    ...(slugs ? { slugs } : {}),
    ...(physicsOutlines ? { physics_outlines: physicsOutlines } : {}),
    ...(physicsDeepTeaching ? { physics_deep_teaching: true } : {}),
    ...(physicsGroups ? { physics_groups: physicsGroups } : {}),
    snapshot,
    status: "WAITING_FOR_USER",
    created_at: new Date().toISOString(),
  };
  await writeDecisionAtomic(dataDir, userId, decision);
  return decision;
}

/** 跨 turn 续接：列出待确认单（按创建时间序） */
export async function listPendingDecisions(
  dataDir: string,
  userId: string,
): Promise<BuildDecision[]> {
  const dir = decisionsDir(dataDir, userId);
  if (!(await fse.pathExists(dir))) return [];
  const files = (await fse.readdir(dir)).filter((f) => f.endsWith(".json"));
  const out: BuildDecision[] = [];
  for (const file of files) {
    try {
      const decision = (await fse.readJson(path.join(dir, file))) as BuildDecision;
      if (decision && decision.status === "WAITING_FOR_USER") out.push(decision);
    } catch {
      // 单条损坏不阻断列表
    }
  }
  out.sort((a, b) => (a.created_at < b.created_at ? -1 : 1));
  return out;
}

/**
 * I-3 悬空确认单收尾：把同 plan 仍 WAITING_FOR_USER 的确认单标记 discarded。
 *
 * 背景（85-step2）：模型先 freeze 出确认单，又改走 advance_learning_plan(prebuild)
 * 免确认快车道直跑建页 → 确认单永远悬空，下个 turn list_pending_decisions 又捞回误导。
 * 快车道（或 confirm）一旦起批量，本 plan 的旧悬空单即被取代，确定性清掉。
 *
 * @param exceptId 正在被消费的单（一般无需；confirm 已把本单置 decided，本就不在 pending）
 * @returns 被丢弃的单数
 */
export async function discardPendingDecisionsForPlan(
  dataDir: string,
  userId: string,
  planId: string,
  exceptId?: string,
): Promise<number> {
  const pending = await listPendingDecisions(dataDir, userId);
  let n = 0;
  for (const d of pending) {
    if (d.plan_id !== planId || d.id === exceptId) continue;
    await writeDecisionAtomic(dataDir, userId, { ...d, status: "discarded" });
    n++;
  }
  return n;
}

export interface ConfirmBuildDeps {
  dataDir: string;
  userId: string;
  plans: LearningPlanService;
  mapService: MapService;
  taskService: TaskBatchService;
  sessionId: string;
  selectedNodeId?: string | null;
  runner?: (input: { batchId: string; userRequest: string }) => void;
  idGen?: () => string;
  /** S9 B1 Skill 快照（冻结本；缺席即无快照，下游 fail-open）。 */
  skillSnapshot?: SkillSnapshot;
  llmConfig?: Record<string, unknown>;
}

/**
 * 确认起批量：快照双重校验（updated_at + 重算哈希）通过才消费；
 * 计划被改过 → stale 错误（LLM 重 freeze，不静默用旧快照建页）。
 * 放行后走 startPrebuildBatch（冻结的 scope/slugs），Decision 记 decided。
 */
export async function confirmBuildDecision(
  deps: ConfirmBuildDeps,
  decisionId: string,
): Promise<{ batch_id: string; task_count: number }> {
  const { dataDir, userId, plans } = deps;
  const decision = await readDecision(dataDir, userId, decisionId);
  if (!decision) throw new Error(`learning-to-batch: decision not found: ${decisionId}`);
  if (decision.status !== "WAITING_FOR_USER") {
    throw new Error(`learning-to-batch: decision ${decisionId} already ${decision.status}`);
  }
  const plan = await plans.getPlan(userId, decision.plan_id);
  if (!plan) throw new Error(`learning-to-batch: plan not found: ${decision.plan_id}`);
  const fresh = await freezePlanSnapshot(plans, userId, decision.plan_id);
  if (
    plan.updated_at !== decision.snapshot.plan_updated_at ||
    fresh.concepts_hash !== decision.snapshot.concepts_hash
  ) {
    throw new Error(
      `learning-to-batch: stale snapshot (plan changed after freeze at ${decision.snapshot.frozen_at}), re-freeze required`,
    );
  }
  const out = decision.physics_deep_teaching
    ? await startUnifiedPrebuildPlanning(
      { dataDir, userId, plans, mapService: deps.mapService, taskService: deps.taskService, sessionId: deps.sessionId,
        ...(deps.selectedNodeId !== undefined ? { selectedNodeId: deps.selectedNodeId } : {}) },
      { planId: decision.plan_id, scope: decision.scope,
        ...(decision.slugs ? { slugs: decision.slugs } : {}),
        ...(decision.physics_groups ? { physicsGroups: decision.physics_groups } : {}),
        ...(decision.physics_outlines ? { physicsOutlines: decision.physics_outlines } : {}),
        ...(deps.runner ? { runner: deps.runner } : {}),
        ...(deps.skillSnapshot ? { skillSnapshot: deps.skillSnapshot } : {}),
        ...(deps.llmConfig ? { llmConfig: deps.llmConfig } : {}) },
    )
    : await startPrebuildBatch(
    {
      dataDir,
      userId,
      plans,
      mapService: deps.mapService,
      taskService: deps.taskService,
      sessionId: deps.sessionId,
      ...(deps.selectedNodeId !== undefined ? { selectedNodeId: deps.selectedNodeId } : {}),
      ...(deps.runner ? { runner: deps.runner } : {}),
      ...(deps.idGen ? { idGen: deps.idGen } : {}),
      ...(deps.skillSnapshot ? { skillSnapshot: deps.skillSnapshot } : {}),
    },
    {
      planId: decision.plan_id,
      scope: decision.scope,
      ...(decision.slugs ? { slugs: decision.slugs } : {}),
      ...(decision.physics_outlines ? { physicsOutlines: decision.physics_outlines } : {}),
    },
  );
  await writeDecisionAtomic(dataDir, userId, {
    ...decision,
    status: "decided",
    decided_at: new Date().toISOString(),
    batch_id: out.batch_id,
  });
  // I-3：本 plan 的其他悬空单被本次建页取代，一并清掉（防下个 turn 捞回误导）。
  await discardPendingDecisionsForPlan(dataDir, userId, decision.plan_id, decisionId);
  return { batch_id: out.batch_id, task_count: out.task_count };
}
