/**
 * unified-batch.ts — B7 合一入口（一期）：双批量路径的统一后台壳。
 *
 * 现状两条路径（见 B7 调研）：
 *  · 通用 Job：`background-batch.startBatchJob`（现场规划，S-N1 terminal + milestone + 可选唤醒）；
 *  · prebuild：`services/learning-prebuild-service.startPrebuildBatch`（快照预置任务树 +
 *    sidecar + plan 挂载）+ `agents/prebuild-runner`（resumeFrom 跳 planning + prebuild followup）。
 *
 * 本期合一（行为零变更，C-S3 的"双入口 + 共享 substrate"结论不受影响）：
 *  ① 后台壳收敛：`runBatchInBackground` 承载 prebuild 路的 fire-and-forget 壳
 *     （traceId 复用/生成、外层 catch 只记日志）；prebuild-runner 改为其薄包装，
 *     尾巴由直写 `setPrebuild` 改调 reconciler（消"最后一处直写"残留，结果等价且幂等）。
 *     通用路的壳刻意不动（S-N1 terminal/milestone/唤醒接线复杂，动它风险远大于收敛收益）。
 *  ② 启动入口收敛：`startUnifiedBatch` 把"starter 落盘 + runner 后台"收进一次调用，
 *     `advance(prebuild)` / `confirm_build` 的两处默认 runner 闭包合为一处（`ctx.prebuildRunner`
 *     注入缝保留，测试桩行为不变）。
 *  ③ 物理隔离保持：prebuild 永不挂 S-N1 terminal/marker/milestone（M8-D10），只走
 *     prebuild-followup（回填 + 失败清单）；kind=generic 原样委托 startBatchJob。
 *
 * 二期（未做，需推翻 C-S3）：planning 后二次改写任务树（planner 先规划，程序再按
 * 快照改写 taskId==nodeId + sidecar）。见 plan/tmp/2026-09-22-b2-b3-b7-plan.md B7 节风险。
 */
import { runOrchestrator, createBatchRecord } from "./orchestrator.js";
import { toBackendLLMConfig } from "./resume.js";
import { DEFAULT_MAX_OUTPUT_TOKENS } from "../../services/chat-service.js";
import { LearningPlanService } from "../../services/learning-plan-service.js";
import { MapService } from "../../services/map-service.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
// S5/D1：批量路径就地组装视觉审核钩子需要读用户配置
import { ConfigService } from "../../services/config-service.js";
import { ChatService } from "../../services/chat-service.js";
import { appendTraceLog } from "../trace.js";
import fse from "fs-extra";
import path from "node:path";
import {
  reconcilePrebuildOnBatchTerminal,
  planToSpecsWithSlots,
  validatePhysicsGroupCoverage,
  resolvePlanParentId,
  type PrebuildRunner,
  type StartPrebuildResult,
} from "../../services/learning-prebuild-service.js";
import { sanitizeId } from "@knowledge-world/shared";
import { createPrebuildFollowup } from "../prebuild-followup.js";
import { startBatchJob, type StartBatchJobArgs } from "./background-batch.js";
import { logWarn } from "../../services/logger.js";
import { sharedSettingsScopeFor } from "../../services/knowledge-maps/paths.js";
import { buildSubAgentLlmConfig } from "../tools/subagent-llm-config.js";
import type { PhysicsGroups, PhysicsOutline } from "../skills/physics-station/outline.js";
import type { PlanPrebuildScope, SkillSnapshot } from "@knowledge-world/shared";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import type { BatchProgressEvent } from "./progress-types.js";

export type UnifiedBatchKind = "generic" | "prebuild";

export interface RunBatchInBackgroundOpts {
  readonly userId: string;
  readonly dataDir: string;
  readonly userRequest: string;
  readonly parentSessionId: string;
  readonly batchId: string;
  readonly llmConfig?: Record<string, unknown>;
  readonly maxOutputTokens?: number;
  readonly abortSignal?: AbortSignal;
  readonly concurrency?: number;
  readonly traceId?: string;
  readonly parentTraceCtx?: import("../trace.js").TraceSpanContext;
  readonly plannerModelOverride?: LanguageModelV3;
  readonly subAgentModelOverride?: LanguageModelV3;
  readonly onProgress?: (event: BatchProgressEvent) => void;
  readonly sessionId?: string;
  readonly onDone?: (result: { batchId: string; status: string }) => Promise<void> | void;
  /**
   * B7 二期：planning 后二次改写 intent（prebuild 新入口透传）。
   * 有值 ⇒ orchestrator 在 Phase 1 planning 跑完后按快照改写任务树。
   */
  readonly prebuildMaterialize?: {
    readonly planId: string;
    readonly scope: PlanPrebuildScope;
    readonly slugs?: Record<string, string>;
    readonly selectedNodeId?: string | null;
  };
}

/**
 * traceId 复用/生成（三处同源语义的收口：prebuild-runner / batch 创建 / resume）。
 * 读到批次 traceId 则复用（事件落同一 trace 文件），读不到则 undefined（引擎自生成）。
 */
export async function resolveBatchTraceId(
  dataDir: string,
  userId: string,
  batchId: string,
): Promise<string | undefined> {
  try {
    const prebuilt = await new TaskBatchService(dataDir).readBatch(userId, batchId);
    return prebuilt.traceId ? prebuilt.traceId : undefined;
  } catch (err) {
    // 读不到（批次被删）则不传，runOrchestrator 自动生成（原行为）。
    logWarn("unified-batch: read batch traceId failed, fallback to new trace", {
      userId,
      batchId,
      err: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

/**
 * prebuild 统一后台壳（B7-①，由 prebuild-runner 薄包装调用；B7-② 新入口亦用）。
 *
 * 有改写 intent（新 planning 入口）：startFromBatchId 跑 planning → Phase 1.5 改写 →
 * 派发；无 intent（预置批次/兼容）：resumeFrom 跳 planning，直接派发快照树。
 * 后续相同：prebuild-followup（回填/失败清单）+ reconciler 尾（plan.prebuild 同步，
 * 幂等；替代 runner 尾巴的直写 setPrebuild）。
 * 物理隔离：永不挂 S-N1 terminal/marker/milestone（M8-D10），只走 prebuild-followup。
 * 外层 reject 无调用方可抛，只记日志（与原 runner 行为一致）。
 */
export function runBatchInBackground(opts: RunBatchInBackgroundOpts): void {
  void (async () => {
    const batchTraceId = await resolveBatchTraceId(opts.dataDir, opts.userId, opts.batchId);
    const mapService = new MapService(opts.dataDir);
    const plans = new LearningPlanService(mapService);
    const followup = createPrebuildFollowup(
      {
        dataDir: opts.dataDir,
        userId: opts.userId,
        plans,
        taskService: new TaskBatchService(opts.dataDir),
        chatService: new ChatService(opts.dataDir),
        sessionId: opts.sessionId ?? opts.parentSessionId,
        mapService,
      },
      opts.batchId,
    );
    // S5/D1：批量路径的视觉审核钩子（就地组装；复用共享实现 ⇒ 与主 Agent 路径
    // 同一份门禁逻辑）。**含动态 import 在内全部 try 住** —— 附加能力挂了不该影响批次。
    let reviewField: { visualReview?: (opts: { nodeId: string; taskId: string; signal?: AbortSignal }) => Promise<string> } = {};
    try {
      const { visualReviewField } = await import("../visual-review/pipeline/build-hook.js");
      const shared = sharedSettingsScopeFor(opts.dataDir, opts.userId);
      // 方案一：用本批次生效的 LLM 配置做视觉审核后的自动修复 + 复验。
      // 配置不完整（如缺 key）时 build-hook 会回落为只报告不自动修。
      const fixLlmConfig = buildSubAgentLlmConfig(opts.llmConfig);
      reviewField = await visualReviewField({
        userId: opts.userId,
        configUserId: shared.dirKey,
        dataDir: opts.dataDir,
        configService: new ConfigService(shared.dataDir),
        fixLlmConfig,
        sessionId: opts.sessionId ?? opts.parentSessionId,
        ...(opts.parentTraceCtx ? { parentTraceCtx: opts.parentTraceCtx } : {}),
      });
    } catch (err) {
      logWarn("unified-batch: 组装视觉审核钩子失败，本批次跳过视觉审核（不影响批次执行）", {
        userId: opts.userId,
        batchId: opts.batchId,
        err: err instanceof Error ? err.message : String(err),
      });
    }

    const result = await runOrchestrator({
      userId: opts.userId,
      dataDir: opts.dataDir,
      userRequest: opts.userRequest,
      parentSessionId: opts.parentSessionId,
      llmConfig: toBackendLLMConfig((opts.llmConfig ?? {}) as never),
      maxOutputTokens: opts.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
      ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
      ...(opts.concurrency !== undefined ? { concurrency: opts.concurrency } : {}),
      ...reviewField,
      // B7 二期：带改写 intent 的新入口批次是 planning 空批次，走 startFromBatchId
      // 跑 planning（planner 先规划，Phase 1.5 再改写）；无 intent 的预置批次走
      // resumeFrom（跳 planning，直接派发快照树）。两者在 Phase 1.5 会合（幂等）。
      ...(opts.prebuildMaterialize ? { startFromBatchId: opts.batchId } : { resumeFrom: { batchId: opts.batchId } }),
      ...(batchTraceId ? { traceId: batchTraceId } : {}),
      ...(opts.traceId?.trim() ? { traceId: opts.traceId } : {}),
      ...(opts.plannerModelOverride ? { plannerModelOverride: opts.plannerModelOverride } : {}),
      ...(opts.subAgentModelOverride ? { subAgentModelOverride: opts.subAgentModelOverride } : {}),
      ...(opts.parentTraceCtx ? { parentTraceCtx: opts.parentTraceCtx } : {}),
      ...(opts.prebuildMaterialize ? { prebuildMaterialize: opts.prebuildMaterialize } : {}),
      onProgress: (e) => {
        followup.onProgress(e);
        opts.onProgress?.(e as BatchProgressEvent);
      },
    });
    // reconciler 尾（B7 消残留④）：与直写 setPrebuild 同结果（completed/failed 按终态），
    // 且 cancel/重启等绕过 runner 的路径同样收敛（幂等；无 sidecar 时 no-op）。
    const taskService = new TaskBatchService(opts.dataDir);
    await reconcilePrebuildOnBatchTerminal(
      { dataDir: opts.dataDir, userId: opts.userId, plans, taskService },
      opts.batchId,
    );
    await followup.onDone();
    await opts.onDone?.({ batchId: opts.batchId, status: result.status });
  })().catch((err: unknown) => {
    logWarn("unified-batch: background batch failed", {
      userId: opts.userId,
      batchId: opts.batchId,
      err: err instanceof Error ? err.message : String(err),
    });
  });
}

export interface StartUnifiedBatchArgs {
  readonly kind: UnifiedBatchKind;
  readonly generic?: StartBatchJobArgs;
  readonly prebuild?: {
    readonly dataDir: string;
    readonly userId: string;
    readonly plans: LearningPlanService;
    readonly mapService: MapService;
    readonly taskService: TaskBatchService;
    readonly sessionId: string;
    readonly selectedNodeId?: string | null;
    readonly planId: string;
    readonly scope: PlanPrebuildScope;
    readonly slugs?: Record<string, string>;
    readonly physicsOutlines?: Readonly<Record<string, PhysicsOutline>>;
    readonly physicsGroups?: PhysicsGroups;
    readonly concurrency?: number;
    readonly llmConfig?: Record<string, unknown>;
    readonly runner?: PrebuildRunner;
    /** 测试录制用：覆盖 planner turn model（透传统一后台）。 */
    readonly plannerModelOverride?: LanguageModelV3;
    /** 测试录制用：覆盖子 agent model（透传统一后台）。 */
    readonly subAgentModelOverride?: LanguageModelV3;
    readonly onProgress?: (event: BatchProgressEvent) => void;
    readonly onDone?: (result: { batchId: string; status: string }) => Promise<void> | void;
    /** S9 B1 Skill 快照（冻结本；缺席即无快照，下游 fail-open）。 */
    readonly skillSnapshot?: SkillSnapshot;
  };
}

/**
 * B7 二期：planning 制 prebuild 启动器（新快照入口）。
 *
 * 与旧 `startPrebuildBatch`（快照预置入口）的区别：只建 planning 空批次 +
 * 空 sidecar（slots: []，供 cancel 窗口 reconciler 与重启打捞识别），任务树由
 * orchestrator 在 planning 跑完后经 `materializePrebuildAfterPlanning` 二次改写。
 * running 守卫 / 母节点归位 / 无需预构建判定 / trace 建档与旧入口同语义。
 */
export async function startUnifiedPrebuildPlanning(
  deps: {
    readonly dataDir: string;
    readonly userId: string;
    readonly plans: LearningPlanService;
    readonly mapService: MapService;
    readonly taskService: TaskBatchService;
    readonly sessionId: string;
    readonly selectedNodeId?: string | null;
  },
  args: {
    readonly planId: string;
    readonly scope: PlanPrebuildScope;
    readonly slugs?: Record<string, string>;
    readonly physicsOutlines?: Readonly<Record<string, PhysicsOutline>>;
    readonly physicsGroups?: PhysicsGroups;
    readonly concurrency?: number;
    readonly llmConfig?: Record<string, unknown>;
    readonly runner?: PrebuildRunner;
    readonly plannerModelOverride?: LanguageModelV3;
    readonly subAgentModelOverride?: LanguageModelV3;
    readonly onProgress?: (event: BatchProgressEvent) => void;
    readonly onDone?: (result: { batchId: string; status: string }) => Promise<void> | void;
    /** S9 B1 Skill 快照（冻结本；缺席即无快照，下游 fail-open）。 */
    readonly skillSnapshot?: SkillSnapshot;
  },
): Promise<StartPrebuildResult> {
  const { dataDir, userId, plans } = deps;
  const plan = await plans.getPlan(userId, args.planId);
  if (!plan) throw new Error(`unified-batch: plan not found: ${args.planId}`);
  if (args.physicsGroups) validatePhysicsGroupCoverage(plan, args.scope, args.physicsGroups);
  if (plan.prebuild?.status === "running") {
    throw new Error(`unified-batch: 预构建已在进行中（batch ${plan.prebuild.batch_id}），请勿重复启动`);
  }
  const slugOf = (name: string): string => sanitizeId(args.slugs?.[name] ?? name);
  const physicsDeepTeaching = args.skillSnapshot?.inherited.some((skill) => skill.name === "physics-station-teaching") ?? false;
  if (args.physicsOutlines) planToSpecsWithSlots(plan, { scope: args.scope, resolvers: { slugOf, parentIdOf: () => "root" }, physicsOutlines: args.physicsOutlines });
  const parentNodeId = await resolvePlanParentId(
    deps.mapService,
    userId,
    plan.goal_concept,
    slugOf(plan.goal_concept),
    deps.selectedNodeId,
    plan.goal,
  );
  // task_count 预计算（纯函数，与改写时同参同结果；启动返回文案用）。
  const { specs } = planToSpecsWithSlots(plan, {
    scope: args.scope,
    resolvers: { slugOf, parentIdOf: () => parentNodeId },
    skipFilled: true,
    ...(args.physicsOutlines ? { physicsOutlines: args.physicsOutlines } : {}),
    ...(args.physicsOutlines ? { existingNodes: (await deps.mapService.readFullMap(userId)).nodes } : {}),
  });
  if (specs.length === 0 && !physicsDeepTeaching) throw new Error("unified-batch: 无需预构建（无待建页面）");
  const userRequest = `预构建学习计划「${plan.goal}」${args.scope === "full" ? "全部页面" : "第一批页面"}`;
  const { batchId, traceId } = await createBatchRecord({
    userId,
    dataDir,
    userRequest,
    parentSessionId: deps.sessionId,
    ...(args.concurrency !== undefined ? { concurrency: args.concurrency } : {}),
    ...(args.skillSnapshot ? { skillSnapshot: args.skillSnapshot } : {}),
  });
  await plans.setPrebuild(userId, plan.id, { batch_id: batchId, scope: args.scope, status: "running" });
  // 空 sidecar：cancel 窗口 reconciler 可识别（no-op，不悬空 running）；重启打捞凭它补改写。
  await fse.ensureDir(path.join(dataDir, userId, "tasks"));
  await fse.writeJson(
    path.join(dataDir, userId, "tasks", `${batchId}.prebuild.json`),
    {
      plan_id: plan.id, scope: args.scope, slots: [],
      ...(physicsDeepTeaching ? { physics_deep_teaching: true, plan_parent_node_id: parentNodeId, physics_slugs: args.slugs ?? {} } : {}),
      ...(args.physicsGroups ? { physics_groups: args.physicsGroups } : {}),
      ...(args.physicsOutlines ? { physics_outlines: args.physicsOutlines, plan_parent_node_id: parentNodeId, physics_slugs: args.slugs ?? {} } : {}),
    },
    { spaces: 2 },
  );
  try {
    await appendTraceLog(dataDir, userId, traceId, {
      trace_id: traceId,
      event: "prebuild_batch_created",
      batch_id: batchId,
      plan_id: plan.id,
      scope: args.scope,
      task_count: specs.length,
    });
  } catch (err) {
    const { logWarn: warnLog } = await import("../../services/logger.js");
    warnLog("unified-batch: trace 建档失败（批次照常启动）", {
      userId, batchId, err: err instanceof Error ? err.message : String(err),
    });
  }
  const runner = args.runner ?? (({ batchId: rbBatchId, userRequest: rbRequest }) =>
    runBatchInBackground({
      userId,
      dataDir,
      userRequest: rbRequest,
      parentSessionId: deps.sessionId,
      sessionId: deps.sessionId,
      batchId: rbBatchId,
      llmConfig: args.llmConfig,
      ...(args.plannerModelOverride ? { plannerModelOverride: args.plannerModelOverride } : {}),
      ...(args.subAgentModelOverride ? { subAgentModelOverride: args.subAgentModelOverride } : {}),
      ...(args.onProgress ? { onProgress: args.onProgress } : {}),
      ...(args.onDone ? { onDone: args.onDone } : {}),
      prebuildMaterialize: {
        planId: plan.id,
        scope: args.scope,
        ...(args.slugs ? { slugs: args.slugs } : {}),
        ...(deps.selectedNodeId !== undefined && deps.selectedNodeId !== null
          ? { selectedNodeId: deps.selectedNodeId }
          : {}),
      },
    }));
  runner({ batchId, userRequest });
  return { batch_id: batchId, task_count: specs.length, parent_node_id: parentNodeId };
}

/**
 * 合一启动入口（B7-②/③）。
 * generic：原样委托 startBatchJob（行为零变更）。
 * prebuild：starter 落盘（预置树 + sidecar + plan 挂载）+ 统一后台，调用方一次调用。
 */
export async function startUnifiedBatch(
  args: StartUnifiedBatchArgs & { kind: "generic"; generic: StartBatchJobArgs },
): Promise<{ batchId: string; traceId: string }>;
export async function startUnifiedBatch(
  args: StartUnifiedBatchArgs & { kind: "prebuild"; prebuild: NonNullable<StartUnifiedBatchArgs["prebuild"]> },
): Promise<StartPrebuildResult>;
export async function startUnifiedBatch(
  args: StartUnifiedBatchArgs,
): Promise<{ batchId: string; traceId: string } | StartPrebuildResult> {
  if (args.kind === "generic") {
    if (!args.generic) throw new Error("unified-batch: kind=generic 需要 generic 参数");
    return startBatchJob(args.generic);
  }
  const p = args.prebuild;
  if (!p) throw new Error("unified-batch: kind=prebuild 需要 prebuild 参数");
  // B7 二期：planning 制入口（任务树由 orchestrator 在 planning 后二次改写，不再快照预置）。
  // 旧快照入口 startPrebuildBatch 保留（测试/兼容），生产调用方走此 planning 入口。
  return startUnifiedPrebuildPlanning(
    {
      dataDir: p.dataDir,
      userId: p.userId,
      plans: p.plans,
      mapService: p.mapService,
      taskService: p.taskService,
      sessionId: p.sessionId,
      ...(p.selectedNodeId !== undefined && p.selectedNodeId !== null ? { selectedNodeId: p.selectedNodeId } : {}),
    },
    {
      planId: p.planId,
      scope: p.scope,
      ...(p.slugs ? { slugs: p.slugs } : {}),
      ...(p.physicsOutlines ? { physicsOutlines: p.physicsOutlines } : {}),
      ...(p.physicsGroups ? { physicsGroups: p.physicsGroups } : {}),
      ...(p.concurrency !== undefined ? { concurrency: p.concurrency } : {}),
      ...(p.llmConfig ? { llmConfig: p.llmConfig } : {}),
      ...(p.runner ? { runner: p.runner } : {}),
      ...(p.plannerModelOverride ? { plannerModelOverride: p.plannerModelOverride } : {}),
      ...(p.subAgentModelOverride ? { subAgentModelOverride: p.subAgentModelOverride } : {}),
      ...(p.skillSnapshot ? { skillSnapshot: p.skillSnapshot } : {}),
    },
  );
}
