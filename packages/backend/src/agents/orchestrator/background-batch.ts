/**
 * 后台 Batch Job（B1）：建批次上提 + fire-and-forget + 读盘查询。
 *
 * - startBatchJob：同步落盘 planning 行并即返 batchId，后台跑 runOrchestrator。
 *   调用方凭 batchId 经 query 查真相，不持有内存句柄（P1 结论）。
 * - queryBatchJob：只读盘，按状态计数；缺失抛错（工具层转 error 结果）。
 * - 旧 resume 路径零改动（Phase6：旧 batchMode 早返分支已删）。
 */

import path from "node:path";
import { runOrchestrator, createBatchRecord } from "./orchestrator.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
// S5/D1：批量路径就地组装视觉审核钩子需要读用户配置
import { ConfigService } from "../../services/config-service.js";
import { reportBatchTerminal, reportBatchMilestone } from "./batch-terminal-followup.js";
import { buildBatchWakeFn } from "./batch-wake-parent.js";
import { buildMainAgentExecutor } from "./main-agent-executor.js";
import { reportHandoffWaiting } from "./handoff-notification.js";
import { confirmationQuestion, manualResolutionQuestion } from "./handoff-confirmation.js";
import { LearningPlanService } from "../../services/learning-plan-service.js";
import { MapService } from "../../services/map-service.js";
import { reconcilePrebuildOnBatchTerminal } from "../../services/learning-prebuild-service.js";
import { getBatchControl } from "./batch-control.js";
import { logWarn } from "../../services/logger.js";
import { sharedSettingsScopeFor } from "../../services/knowledge-maps/paths.js";
import type { LLMConfig } from "../../services/llm/llm.js";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import type { BatchStatus } from "@knowledge-world/shared";
import type { BatchProgressEvent } from "./progress-types.js";

/** Job 门面重导出：调用方只需 import background-batch.js 即可建/起/查 Job。 */
export { createBatchRecord } from "./orchestrator.js";
export type { CreateBatchRecordArgs } from "./orchestrator.js";

export interface StartBatchJobArgs {
  readonly userId: string;
  readonly dataDir: string;
  readonly userRequest: string;
  readonly parentSessionId: string;
  readonly llmConfig: LLMConfig;
  readonly concurrency?: number;
  readonly maxOutputTokens?: number;
  readonly abortSignal?: AbortSignal;
  /** 测试录制用：覆盖 planner turn model（生产走 createModel）。 */
  readonly plannerModelOverride?: LanguageModelV3;
  /** 测试录制用：覆盖子 agent model。 */
  readonly subAgentModelOverride?: LanguageModelV3;
  readonly subAgentModelOverrideForTask?: (taskId: string) => LanguageModelV3;
  readonly mainAgentModelOverride?: LanguageModelV3;
  readonly mainAgentModelOverrideForTask?: (taskId: string) => LanguageModelV3;
  readonly onProgress?: (event: BatchProgressEvent) => void;
  /**
   * M8 S-N1：终态回推钩子。缺省由 startBatchJob 自建（reportBatchTerminal，
   * 它已有 dataDir/parentSessionId ⇒ batch-job-tools.ts 与 agent-flow.ts 零改动）。
   * 测试注入 spy 或置 skipTerminalFollowup: true 关闭。
   */
  readonly onTerminal?: (r: { batchId: string }) => void | Promise<void>;
  /** 测试隔离：true 时不起缺省 followup（等价于把 onTerminal 置空）。 */
  readonly skipTerminalFollowup?: boolean;
  /** M8 S-N1b 测试隔离：true 时不挂缺省 milestone reporter（无里程碑消息）。 */
  readonly skipMilestones?: boolean;
  /**
   * M8 S-N2：共享 MapService 单例（`app.mapService`，经 agent-flow/batch 工具透传）。
   * 有 ⇒ 终态有失败 + session idle + 抢锁成功时唤醒父 Agent；缺席 ⇒ 只回推。
   * 禁止传 `new MapService()`（实例锁互不竞争，见 M8 §1.6）。
   */
  readonly mapService?: MapService;
  /**
   * E-plumbing：挂载父节点（用户选中，可信已存在）→ 透传 runOrchestrator，
   * planner prompt 可信父节直接挂载。缺省走旧路（planner 按顶层/同批自定）。
   */
  readonly parentNodeId?: string;
  /**
   * V1：调用方 turn 的 traceId（agent-flow run2 透传）。有则 batch 文件沿用它
   * （batchId 由 traceId 派生，保持旧绑定），后台 run 也复用它（R4 同文件），
   * turn 的 done.trace_id 与 batch.traceId 同一（O5 串联）。缺省自生成（老行为）。
   */
  readonly traceId?: string;
  /** M7-T0：调用方 turn 的根 span → runOrchestrator 的 batch 根挂 childSpan。缺省即老行为。 */
  readonly parentTraceCtx?: import("../trace.js").TraceSpanContext;
  /** S9 B1 Skill 快照（冻结本；缺席即无快照，下游 fail-open）。 */
  readonly skillSnapshot?: import("@knowledge-world/shared").SkillSnapshot;
}

export interface BatchJobSummary {
  readonly batchId: string;
  readonly status: BatchStatus;
  readonly total: number;
  readonly pending: number;
  readonly running: number;
  readonly completed: number;
  readonly failed: number;
  readonly interrupted: number;
  readonly updatedAt: string;
  readonly handoffs: ReadonlyArray<{ readonly taskId: string; readonly state: string; readonly reason?: string; readonly nextAttemptAt?: string; readonly confirmationQuestion?: string; readonly manualResolutionQuestion?: string }>;
}

/**
 * O8 收尾：等一个后台批次跑到终态（completed/failed），再放行 teardown。
 * 只读盘轮询，不持有内存句柄（与 queryBatchJob 同口径的"读盘即真相"）。
 * 超时不抛：返回最后一次读到的 summary，调用方按 status 判（避免 teardown 掩盖原断言）。
 */
export async function waitBatchTerminal(
  userId: string,
  dataDir: string,
  batchId: string,
  options: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<BatchJobSummary> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const intervalMs = options.intervalMs ?? 100;
  const deadline = Date.now() + timeoutMs;
  let summary = await queryBatchJob(userId, dataDir, batchId);
  while (
    summary.status !== "completed" && summary.status !== "failed" &&
    Date.now() < deadline
  ) {
    await new Promise((r) => setTimeout(r, intervalMs));
    summary = await queryBatchJob(userId, dataDir, batchId);
  }
  return summary;
}

export async function startBatchJob(args: StartBatchJobArgs): Promise<{ batchId: string; traceId: string }> {
  const { batchId, traceId } = await createBatchRecord({
    userId: args.userId,
    dataDir: args.dataDir,
    userRequest: args.userRequest,
    parentSessionId: args.parentSessionId,
    concurrency: args.concurrency,
    ...(args.traceId ? { traceId: args.traceId } : {}),
    ...(args.skillSnapshot ? { skillSnapshot: args.skillSnapshot } : {}),
  });
  // M8 S-N1：生产缺省 followup（自建依赖，上层零改动）。失败分支同样触发——
  // orchestrator 内部已把失败收敛为 failed 终态并落盘，终态判据以读盘为准。
  // M8 S-N2：mapService 在场 ⇒ 缺省 followup 带唤醒分支（有失败 + idle + 抢锁成功
  // 才唤醒，否则退化回推；缺席 ⇒ 纯回推）。
  const wake = args.mapService && !args.skipTerminalFollowup
    ? buildBatchWakeFn({ userId: args.userId, dataDir: args.dataDir, mapService: args.mapService })
    : undefined;
  const terminal = args.onTerminal
    ?? (args.skipTerminalFollowup ? undefined : (r: { batchId: string }) =>
      reportBatchTerminal(
        { userId: args.userId, dataDir: args.dataDir, ...(wake ? { wake } : {}) },
        r.batchId,
      ));
  // M8 S-N1b：缺省 milestone reporter（自建依赖，上层零改动；与 S-N1 同模式）。
  const milestoneReporter = args.skipMilestones
    ? undefined
    : (m: { batchId: string; milestone: "planned" | "reviewing" }) => {
        void reportBatchMilestone({ userId: args.userId, dataDir: args.dataDir }, m.batchId, m.milestone);
      };
  // S5/D1：批量路径的视觉审核钩子。**就地组装**（这里已有 userId/dataDir，
  // 不必把钩子一路透传下来）；复用 `pipeline/build-hook.ts` ⇒ 与主 Agent 路径
  // 共用同一份门禁逻辑，避免"主 Agent 不跑但批量跑"这类只在一条路径复现的问题。
  //
  // ⚠️ 整段（**含动态 import 本身**）都必须在 try 里：`createBatchRecord` 已经先写盘了，
  // 这里一旦抛出，批次就变成**孤儿 pending**（不执行、无终态、无 followup）。
  // 视觉审核是附加能力，它挂了绝不能让主功能失败。
  let reviewField: { visualReview?: (opts: { nodeId: string; taskId: string; signal?: AbortSignal }) => Promise<string> } = {};
  try {
    const { visualReviewField } = await import("../visual-review/pipeline/build-hook.js");
    const shared = sharedSettingsScopeFor(args.dataDir, args.userId);
    reviewField = await visualReviewField({
      userId: args.userId,
      configUserId: shared.dirKey,
      dataDir: args.dataDir,
      configService: new ConfigService(shared.dataDir),
      // 方案一：用本批次生效的 LLM 配置做视觉审核后的自动修复 + 复验。
      // 配置不完整（如缺 key）时 build-hook 会回落为只报告不自动修。
      fixLlmConfig: args.llmConfig,
      sessionId: args.parentSessionId,
      ...(args.parentTraceCtx ? { parentTraceCtx: args.parentTraceCtx } : {}),
    });
  } catch (err) {
    logWarn("background-batch: 组装视觉审核钩子失败，本批次跳过视觉审核（不影响批次执行）", {
      userId: args.userId,
      batchId,
      err: err instanceof Error ? err.message : String(err),
    });
  }

  // fire-and-forget：runOrchestrator 内部已把失败收敛为 failed 终态并落盘；
  // 此处只防万一的外层 reject（无调用方可抛，只能记日志）。
  runOrchestrator({
    userId: args.userId,
    dataDir: args.dataDir,
    userRequest: args.userRequest,
    parentSessionId: args.parentSessionId,
    llmConfig: args.llmConfig,
    plannerModelOverride: args.plannerModelOverride,
    subAgentModelOverride: args.subAgentModelOverride,
    subAgentModelOverrideForTask: args.subAgentModelOverrideForTask,
    maxOutputTokens: args.maxOutputTokens,
    abortSignal: args.abortSignal,
    concurrency: args.concurrency,
    startFromBatchId: batchId,
    traceId,
    onProgress: args.onProgress,
    ...(args.mapService ? { executeMainAgent: buildMainAgentExecutor({
      userId: args.userId, dataDir: args.dataDir, batchId, sessionId: args.parentSessionId,
      userRequest: args.userRequest, llmConfig: args.llmConfig, mapService: args.mapService,
      ...(args.mainAgentModelOverride ? { modelOverride: args.mainAgentModelOverride } : {}),
      ...(args.mainAgentModelOverrideForTask ? { modelOverrideForTask: args.mainAgentModelOverrideForTask } : {}),
    }) } : {}),
    ...reviewField,
    // M8 S-N1b：里程碑走独立通道（不复用绑 Turn-SSE 的 onProgress）。
    ...(milestoneReporter ? { onMilestone: milestoneReporter } : {}),
    ...(args.parentTraceCtx ? { parentTraceCtx: args.parentTraceCtx } : {}),
    ...(args.parentNodeId ? { parentNodeId: args.parentNodeId } : {}),
  }).then(
    () => { void reportHandoffWaiting(args.userId, args.dataDir, batchId); void terminal?.({ batchId }); },
    (err: unknown) => {
      logWarn("background-batch: job rejected without caller", {
        userId: args.userId,
        batchId,
        err: err instanceof Error ? err.message : String(err),
      });
      void terminal?.({ batchId });
    },
  );
  return { batchId, traceId };
}

const resumedJobs = new Set<string>();

/** 从已有任务图继续执行；不重新规划或重新生成已完成页面。 */
export async function resumeHandoffBatch(args: {
  readonly userId: string; readonly dataDir: string; readonly batchId: string; readonly mapService: MapService;
  readonly llmConfig: LLMConfig; readonly plannerModelOverride?: LanguageModelV3; readonly mainAgentModelOverride?: LanguageModelV3;
  readonly mainAgentModelOverrideForTask?: (taskId: string) => LanguageModelV3;
  readonly onSettled?: () => void;
}): Promise<void> {
  const key = `${path.resolve(args.dataDir)}::${args.userId}::${args.batchId}`;
  if (resumedJobs.has(key) || getBatchControl(args.batchId)) throw new Error("批次仍在运行，请稍后再试");
  resumedJobs.add(key);
  try {
    const batch = await new TaskBatchService(args.dataDir).readBatch(args.userId, args.batchId);
    if (batch.status === "completed" || batch.status === "failed") throw new Error("批次已结束，无法继续");
    const executeMainAgent = buildMainAgentExecutor({
      userId: args.userId, dataDir: args.dataDir, batchId: args.batchId, sessionId: batch.parentSessionId,
      userRequest: batch.userRequest, llmConfig: args.llmConfig, mapService: args.mapService,
      ...(args.mainAgentModelOverride ? { modelOverride: args.mainAgentModelOverride } : {}),
      ...(args.mainAgentModelOverrideForTask ? { modelOverrideForTask: args.mainAgentModelOverrideForTask } : {}),
    });
    void runOrchestrator({
      userId: args.userId, dataDir: args.dataDir, userRequest: batch.userRequest, parentSessionId: batch.parentSessionId,
      llmConfig: args.llmConfig, concurrency: batch.concurrency, resumeFrom: { batchId: args.batchId },
      traceId: batch.traceId, executeMainAgent,
      ...(args.plannerModelOverride ? { plannerModelOverride: args.plannerModelOverride } : {}),
    }).then(async () => {
      await reportHandoffWaiting(args.userId, args.dataDir, args.batchId);
      const wake = buildBatchWakeFn({ userId: args.userId, dataDir: args.dataDir, mapService: args.mapService });
      await reportBatchTerminal({ userId: args.userId, dataDir: args.dataDir, wake }, args.batchId);
    }).catch((err: unknown) => {
      logWarn("background-batch: 交接续跑失败", { userId: args.userId, batchId: args.batchId, err: err instanceof Error ? err.message : String(err) });
    }).finally(() => {
      resumedJobs.delete(key);
      try { args.onSettled?.(); } catch (err) {
        logWarn("background-batch: 交接续跑完成回调失败", { userId: args.userId, batchId: args.batchId, err: err instanceof Error ? err.message : String(err) });
      }
    });
  } catch (err) {
    resumedJobs.delete(key);
    throw err;
  }
}

export async function queryBatchJob(
  userId: string,
  dataDir: string,
  batchId: string,
): Promise<BatchJobSummary> {
  const batch = await new TaskBatchService(dataDir).readBatch(userId, batchId);
  let pending = 0;
  let running = 0;
  let completed = 0;
  let failed = 0;
  let interrupted = 0;
  for (const task of Object.values(batch.tasks)) {
    switch (task.status) {
      case "pending": pending++; break;
      case "running": running++; break;
      case "completed": completed++; break;
      case "failed": failed++; break;
      case "interrupted": interrupted++; break;
      case "suspended": pending++; break;
    }
  }
  return {
    batchId: batch.batchId,
    status: batch.status,
    total: Object.keys(batch.tasks).length,
    pending,
    running,
    completed,
    failed,
    interrupted,
    updatedAt: batch.updatedAt,
    handoffs: Object.values(batch.tasks).flatMap((task) => {
      const handoff = task.type === "main-agent" ? task.handoff : undefined;
      return handoff ? [{ taskId: task.id, state: handoff.state,
        ...(handoff.reason ? { reason: handoff.reason } : {}),
        ...(handoff.nextAttemptAt ? { nextAttemptAt: handoff.nextAttemptAt } : {}),
        ...(handoff.state === "needs_user" && handoff.confirmation && !handoff.confirmation.approved
          ? { confirmationQuestion: confirmationQuestion(batch.batchId, task.id, handoff.confirmation.nodeId, handoff.confirmation.referrers) } : {}),
        ...((handoff.state === "uncertain" || handoff.state === "needs_user") && (!handoff.confirmation || handoff.confirmation.approved) && handoff.attemptId
          ? { manualResolutionQuestion: manualResolutionQuestion(batch.batchId, task.id, handoff.attemptId, task.spec.description, handoff.reason ?? "需要核对") } : {}) }] : [];
    }),
  };
}

export interface CancelBatchResult {
  readonly batchId: string;
  readonly status: BatchStatus;
  /** true = 批次本就终态，本次无写入（幂等）。 */
  readonly alreadyTerminal: boolean;
  /** 本次转为 failed 的任务数（alreadyTerminal 时为 0）。 */
  readonly cancelledTasks: number;
}

/**
 * cancel 落盘的任务 report 文案（生产者）。prebuild followup 收尾上报时凭此前缀
 * 过滤纯取消任务（用户已收到取消确认，不再当失败骚扰；见 C-S3 G2/C4）。
 */
export const CANCEL_TASK_REPORT = "用户取消（cancel_batch），未执行";

/**
 * B2 用户取消：batch→failed + 所有非终态任务→failed（report 记取消），临界区一次写完。
 * 落 failed 而非新状态：不碰 TaskBatch schema。cancel 后重启不复活靠
 * scanForResume 跳过 failed 批次保证。终态批次 cancel 幂等成功。
 */
export async function cancelBatchJob(
  userId: string,
  dataDir: string,
  batchId: string,
): Promise<CancelBatchResult> {
  const taskService = new TaskBatchService(dataDir);
  const result = await taskService.withBatchWrite(userId, batchId, async () => {
    const batch = await taskService.readBatch(userId, batchId);
    if (batch.status === "completed" || batch.status === "failed") {
      return { batchId, status: batch.status, alreadyTerminal: true, cancelledTasks: 0 };
    }
    const now = new Date().toISOString();
    let cancelledTasks = 0;
    for (const [taskId, task] of Object.entries(batch.tasks)) {
      if (task.status === "completed" || task.status === "failed") continue;
      const uncertainHandoff = task.type === "main-agent" && task.handoff &&
        (task.status === "running" || task.handoff.state === "uncertain");
      const cancellationReport = uncertainHandoff
        ? "用户取消（cancel_batch），交接已开始，副作用结果不明，请核对实际状态"
        : CANCEL_TASK_REPORT;
      batch.tasks[taskId] = {
        ...task,
        status: "failed",
        ...(task.type === "main-agent" && task.handoff ? {
          handoff: { ...task.handoff, state: uncertainHandoff ? "uncertain" : "cancelled", reason: cancellationReport },
        } : {}),
        result: {
          status: "failed",
          report: cancellationReport,
          artifacts: { updatedNodeIds: [], files: [] },
          metrics: { steps: 0, durationMs: 0 },
        },
        completedAt: now,
      };
      cancelledTasks++;
    }
    batch.status = "failed";
    await taskService.writeBatch(userId, batch);
    return { batchId, status: "failed" as const, alreadyTerminal: false, cancelledTasks };
  });
  // V4-abort：先落盘 failed（语义），再 abort 在途工作（省 token + 进程干净退出）。
  // 顺序不可反：abort 先到会导致在途写回以"派发异常"覆盖取消文案（虽终态守卫+覆盖顺序
  // 兜底，但文案确定性靠"标记先行"保证）。control 已注销（批次自然结束）则无事可做。
  if (!result.alreadyTerminal) {
    getBatchControl(batchId)?.abort();
  }
  // C4-G1：prebuild 批次的 plan 挂载同步。runner 缺席/已死时 cancel 绕过 runner 尾巴，
  // plan.prebuild 会永远 running（C-S3 G1 实测）。reconciler 幂等、无 sidecar 时 no-op；
  // 同步失败只记日志，绝不污染 cancel 本身的语义（alreadyTerminal 照旧返回）。
  try {
    const mapService = new MapService(dataDir);
    await reconcilePrebuildOnBatchTerminal(
      { dataDir, userId, plans: new LearningPlanService(mapService), taskService },
      batchId,
    );
  } catch (err) {
    logWarn("background-batch: cancel 后 prebuild 同步失败（cancel 本身已生效）", {
      userId, batchId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
  return result;
}
