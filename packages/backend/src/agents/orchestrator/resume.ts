/**
 * resume.ts — Orchestrator 中断批次恢复入口（S10）。
 *
 * 进程重启后（Electron backend 子进程崩溃自动重启 / 手动 kill 重启），
 * app.ready hook 调 {@link resumeAllBatches} 扫描所有用户的未完成批次并续跑。
 *
 * 流程（设计文档 §6.3）：
 * 1. {@link TaskBatchService.scanForResume} 扫描 data/{userId}/tasks/*.json，
 *    把 running/suspended 节点标 interrupted，返回 { batchId, tasksToResume }[]
 * 2. 对每个有待重派任务的批次，调 runOrchestrator({ resumeFrom: { batchId } })
 *    ——runOrchestrator resume 模式跳过 planning，把 interrupted→pending（attempt+1），
 *    直接进 Phase 2 派发 + Phase 3 reviewing
 * 3. 已完成 child 靠 S9 spec-hash 缓存命中不重算（设计文档 §7.4）
 *
 * fire-and-forget：app.ready 不 await（批次跑分钟级，阻塞会让 server 启动卡死、
 * 前端连不上、Electron 健康检查级联重启）。错误在内部 try/catch + logError，
 * 单批次失败不影响其他批次。
 *
 * 幂等：scanForResume 的 withBatchWrite 临界区 + interrupted 标记保证多次重启
 * 不重复 resume（已 interrupted 的不会被再标，completed 的跳过）。
 *
 * S10 边界：不做孤儿 child 清理（推 S12）、不做 resume 状态 SSE（推 S11）。
 */

import fse from "fs-extra";
import path from "node:path";
import { TaskBatchService, type ResumeScanResult } from "../../services/task-batch-service.js";
import { ConfigService } from "../../services/config-service.js";
import { MapService } from "../../services/map-service.js";
import { LearningPlanService } from "../../services/learning-plan-service.js";
import { ChatService } from "../../services/chat-service.js";
import { reconcilePrebuildOnBatchTerminal } from "../../services/learning-prebuild-service.js";
import { replayPrebuildBackfill, createPrebuildFollowup } from "../prebuild-followup.js";
import { logError, logInfo, logWarn } from "../../services/logger.js";
import { listDataScopes } from "../../services/knowledge-maps/paths.js";
import { runOrchestrator } from "./orchestrator.js";
import { reportBatchTerminal, reportBatchMilestone } from "./batch-terminal-followup.js";
import { buildMainAgentExecutor } from "./main-agent-executor.js";
import { reportHandoffWaiting } from "./handoff-notification.js";
import { recoverExistingDeleteOperation } from "../../services/map/node-delete-operation.js";
import { finishRecoveredMainAgentDelete } from "./main-agent-handoff.js";
import type { TaskBatch, LLMConfig as SharedLLMConfig } from "@knowledge-world/shared";
import { KNOWLEDGE_MAPS_DIR } from "@knowledge-world/shared";
import type { OrchestratorInput } from "./types.js";
import type { LLMConfig } from "../../services/llm/llm.js";

/**
 * 把 shared LLMConfig（api_key 可选，config.json 读出来的）转成 backend LLMConfig
 * （api_key 必填，runOrchestrator 要用）。旧 S11 早返分支提取为导出函数（Phase6 分支已删，
 * resume.ts 与 batch-job 工具共用，避免重复）。
 *
 * 调用方需先 guard api_key 非空（shared 允许空，backend 不允许）。
 * 这里 `?? ""` 仅满足类型，空 key 调用方应已拦截。
 */
export function toBackendLLMConfig(effective: SharedLLMConfig): LLMConfig {
  return {
    protocol: effective.protocol ?? "openai",
    provider: effective.provider ?? "",
    model: effective.model ?? "",
    api_key: effective.api_key ?? "",
    base_url: effective.base_url ?? "",
    max_tokens: effective.max_tokens,
    proxy_url: effective.proxy_url,
    thinking_mode: effective.thinking_mode,
    thinking_budget: effective.thinking_budget,
    thinking_effort: effective.thinking_effort,
    openai_store: effective.openai_store,
  };
}

/**
 * 从已存在 batch + 用户 config 构造 OrchestratorInput（resume 用）。
 *
 * batch 存了 userRequest/parentSessionId/concurrency；llmConfig 不在 batch 里，
 * 从用户 config.json 读（getEffectiveLLMConfig）。
 */
export function buildResumeInput(
  batch: TaskBatch,
  userId: string,
  dataDir: string,
  llmConfig: LLMConfig,
  mapService?: MapService,
): OrchestratorInput {
  return {
    userId,
    dataDir,
    userRequest: batch.userRequest,
    parentSessionId: batch.parentSessionId,
    llmConfig,
    concurrency: batch.concurrency,
    ...(mapService ? { executeMainAgent: buildMainAgentExecutor({
      userId, dataDir, batchId: batch.batchId, sessionId: batch.parentSessionId,
      userRequest: batch.userRequest, llmConfig, mapService,
    }) } : {}),
    resumeFrom: { batchId: batch.batchId },
    // R4：复用批次创建时的 traceId（prebuild 等创建即有 trace 的批次），续跑事件落同一文件，
    // Debug 按 batch.traceId 查看不断档；空串回退自动生成（与 runOrchestrator 一致）。
    ...(batch.traceId?.trim() ? { traceId: batch.traceId } : {}),
    // resume 无关联请求上下文：不挂 abortSignal/rawLog/modelOverride
  };
}

/**
 * 恢复单个用户的所有未完成批次。
 *
 * 调 scanForResume 拿待恢复批次列表，逐批调 runOrchestrator({resumeFrom})。
 * 单批次失败 logError 不抛（不影响其他批次）。
 */
export async function resumeUserBatches(userId: string, dataDir: string, mapService?: MapService): Promise<void> {
  const taskService = new TaskBatchService(dataDir);
  // V1 的共享设置（LLM 配置）在 `<space>/settings/`，不在 `maps/<mapId>/`；
  // dataDir 为 `<space>/maps` 时改读 settings（键 = "settings"）。
  const resolvedDir = path.resolve(dataDir);
  const isV1MapsRoot =
    path.basename(resolvedDir) === "maps" &&
    path.basename(path.dirname(path.dirname(resolvedDir))) === KNOWLEDGE_MAPS_DIR;
  const configService = isV1MapsRoot
    ? new ConfigService(path.dirname(resolvedDir))
    : new ConfigService(dataDir);
  const configKey = isV1MapsRoot ? "settings" : userId;

  // 中断状态的安全落盘不依赖 LLM 配置；尤其不能让在途交接一直显示为 running。
  let scanResults: ResumeScanResult[];
  try {
    scanResults = await taskService.scanForResume(userId);
  } catch (err) {
    logError("resume: scanForResume 失败", {
      userId,
      err: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  const notifyWaiting = async (): Promise<void> => {
    for (const { batchId } of scanResults) await reportHandoffWaiting(userId, dataDir, batchId);
  };

  if (mapService) {
    for (const { batchId } of scanResults) {
      try {
        const batch = await taskService.readBatch(userId, batchId);
        for (const task of Object.values(batch.tasks)) {
          const verification = task.spec.inputs.constraints?.verification;
          if (task.type !== "main-agent" || task.status !== "suspended" || task.handoff?.state !== "uncertain"
            || !task.handoff.attemptId || typeof task.handoff.operationId !== "string"
            || typeof verification !== "object" || verification === null || !("tool" in verification)
            || verification.tool !== "delete_node" || !("args" in verification) || typeof verification.args !== "object"
            || verification.args === null || !("node_id" in verification.args) || typeof verification.args.node_id !== "string") continue;
          const recovered = await recoverExistingDeleteOperation(
            mapService, userId, verification.args.node_id, task.handoff.operationId,
          );
          if (!recovered) continue;
          const planService = new LearningPlanService(mapService);
          await planService.detachNodesFromPlans(userId, recovered.trashed);
          const saved = await finishRecoveredMainAgentDelete(
            taskService, userId, batchId, task.id, task.handoff.attemptId,
            `删除操作 ${task.handoff.operationId} 已通过持久化对象身份与副作用日志恢复完成。`,
          );
          if (saved) logInfo("resume: 已按删除操作日志恢复 uncertain 交接", { userId, batchId, taskId: task.id });
        }
      } catch (err) {
        logWarn("resume: 删除操作日志恢复失败，交接保留为 uncertain", {
          userId, batchId, err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  // 读用户 LLM 配置（resume 用当前 config，可能与中断时不同——接受）
  // getEffectiveLLMConfig 返回 shared LLMConfig（api_key 可选），OrchestratorInput 需
  // backend LLMConfig（api_key 必填）——guard api_key 非空后显式构造。
  let effective: SharedLLMConfig;
  try {
    effective = await configService.getEffectiveLLMConfig(configKey);
  } catch (err) {
    logError("resume: 读取用户 LLM 配置失败，跳过该用户批次恢复", {
      userId,
      err: err instanceof Error ? err.message : String(err),
    });
    await notifyWaiting();
    return;
  }

  // api_key 为空说明用户没配 LLM，无法 resume（planner turn / 子 agent 都要调 LLM）
  if (!effective.api_key) {
    logWarn("resume: 用户未配置 LLM api_key，跳过批次恢复", { userId });
    await notifyWaiting();
    return;
  }

  const llmConfig = toBackendLLMConfig(effective);

  for (const { batchId, tasksToResume } of scanResults) {
    // tasksToResume 为空说明批次未完成但无待重派任务（可能等父 LLM 重规划），
    // 仍需调 runOrchestrator 走 reviewing/finalize 收尾
    if (tasksToResume.length === 0) {
      logInfo("resume: 批次无待重派任务，尝试 reviewing 收尾", { userId, batchId });
    } else {
      logInfo("resume: 恢复批次", { userId, batchId, tasksToResume });
    }

    try {
      const batch = await taskService.readBatch(userId, batchId);
      const input = {
        ...buildResumeInput(batch, userId, dataDir, llmConfig, mapService),
        // M8 S-N1b：续跑同样挂 milestone reporter（marker 缺席的老批次可能补发一条
        // "已规划"，见 §2.4.7-1；已有 marker 的去重）。
        onMilestone: (m: { batchId: string; milestone: "planned" | "reviewing" }) => {
          void reportBatchMilestone({ userId, dataDir }, m.batchId, m.milestone);
        },
      };
      const result = await runOrchestrator(input);
      await reportHandoffWaiting(userId, dataDir, batchId);
      logInfo("resume: 批次恢复完成", {
        userId, batchId,
        status: result.status,
        durationMs: result.durationMs,
      });
      // 空转诚实性（batch-36536 事故）：续跑返回时仍有 pending 且非终态，
      // 说明 dispatch 一个没派出去（依赖死锁/自环），"恢复完成"会误导排查。
      // 此时记 warn 列出阻塞任务（dispatch 内的 dispatch_blocked 是另一视角，
      // 这里是 bootstrap 视角：重启也没救回来）。
      if (result.status !== "completed" && result.status !== "failed") {
        const pending = Object.values(result.tasks).filter((t) => t.status === "pending");
        if (pending.length > 0) {
          logWarn("resume: 批次恢复空转（仍有 pending 未派发，非终态）", {
            userId, batchId,
            status: result.status,
            pendingCount: pending.length,
            pending: pending.slice(0, 20).map((t) => ({
              id: t.id,
              unmet: (t.spec.dependsOn ?? []).filter(
                (d) => d !== t.id
                  && result.tasks[d]?.status !== "completed"
                  && result.tasks[d]?.status !== "failed",
              ),
            })),
          });
        }
      }
      // M8 S-N1：续跑批次到终态同样回推（重启不该吞掉通知）。
      // 终态批次不进 scan 循环（task-batch-service 只收 running/suspended），
      // 且 marker 兜底 ⇒ 不会重复报告。report 自身永不抛错（fail-open）。
      await reportBatchTerminal({ userId, dataDir }, batchId);
    } catch (err) {
      // 单批次恢复失败不阻断其他批次
      logError("resume: 批次恢复失败", {
        userId, batchId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // C4-G2：收敛 prebuild 挂载（终态批次的状态同步 + 回填 + 失败上报）。
  // 与 orchestrator 续跑正交：scan 跳过终态批次，但终态 prebuild 的 plan 可能仍 running。
  // B7 二期：先打捞 planning 中断批次（跑起来），再收敛终态（同步回填上报）。
  await resumePrebuildPlanningBatches(userId, dataDir, llmConfig);
  // 内部单 sidecar 失败只记日志，永不抛错阻断 resume 尾巴。
  try {
    const reconciled = await reconcilePrebuildBatches(userId, dataDir);
    if (reconciled.length > 0) {
      logInfo("resume: prebuild 收敛完成", { userId, reconciled });
    }
  } catch (err) {
    logError("resume: prebuild 收敛失败", {
      userId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * B7 二期：planning 中断的 prebuild 批次打捞（空 sidecar + 非终态）。
 *
 * 背景：scanForResume 只收 running/suspended，planning 态（planning 中崩溃）的
 * 新入口批次无人认领 → plan.prebuild 永 running。本函数用 resumeFrom +
 * materialize intent 续跑（planning 已中断不再重跑，改写由快照完成）。
 * 终态同步/回填/失败上报仍走 reconcilePrebuildBatches（顺序：先跑后收）。
 * 刻意不调 reportBatchTerminal（prebuild 通道隔离，主循环对旧预置批次的既有
 * 调用保持不动，不在此扩大）。
 * 单批次失败 logError 不抛（不影响其他批次）。
 */
export async function resumePrebuildPlanningBatches(
  userId: string,
  dataDir: string,
  llmConfig: import("../../services/llm/llm.js").LLMConfig,
  overrides?: {
    readonly plannerModelOverride?: import("@ai-sdk/provider").LanguageModelV3;
    readonly subAgentModelOverride?: import("@ai-sdk/provider").LanguageModelV3;
  },
): Promise<string[]> {
  const acted: string[] = [];
  const taskService = new TaskBatchService(dataDir);
  const tasksDir = path.join(dataDir, userId, "tasks");
  let entries: string[] = [];
  try {
    if (!(await fse.pathExists(tasksDir))) return [];
    entries = (await fse.readdir(tasksDir)).filter((f) => f.endsWith(".prebuild.json"));
  } catch (err) {
    logWarn("resume: prebuild planning 打捞扫描失败", {
      userId, err: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
  for (const file of entries) {
    const batchId = file.replace(/\.prebuild\.json$/, "");
    try {
      type SalvageSidecar = { plan_id?: unknown; scope?: unknown; slots?: unknown[] };
      let sidecar: SalvageSidecar | null = null;
      try {
        sidecar = (await fse.readJson(path.join(tasksDir, file))) as SalvageSidecar;
      } catch {
        continue;
      }
      if (!sidecar) continue;
      // 非空 sidecar ⇒ 预置批次（scan 主循环负责）或已改写，无事可做
      const slots = Array.isArray(sidecar.slots) ? sidecar.slots : [];
      if (slots.length > 0) continue;
      if (typeof sidecar.plan_id !== "string") continue;
      let batch: import("@knowledge-world/shared").TaskBatch | null = null;
      try {
        batch = await taskService.readBatch(userId, batchId);
      } catch {
        continue;
      }
      if (!batch || batch.status === "completed" || batch.status === "failed") continue;
      const scope = sidecar.scope === "first" ? "first" : "full";
      const result = await runOrchestrator({
        userId,
        dataDir,
        userRequest: batch.userRequest,
        parentSessionId: batch.parentSessionId,
        llmConfig,
        resumeFrom: { batchId },
        ...(batch.traceId ? { traceId: batch.traceId } : {}),
        ...(overrides?.plannerModelOverride ? { plannerModelOverride: overrides.plannerModelOverride } : {}),
        ...(overrides?.subAgentModelOverride ? { subAgentModelOverride: overrides.subAgentModelOverride } : {}),
        prebuildMaterialize: { planId: sidecar.plan_id, scope },
      });
      logInfo("resume: prebuild planning 批次打捞完成", { userId, batchId, status: result.status });
      acted.push(`${batchId}:${result.status}`);
    } catch (err) {
      logError("resume: prebuild planning 批次打捞失败", {
        userId, batchId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return acted;
}

/**
 * 重启收敛 prebuild 挂载（C4-G2，无 LLM，全确定性）。
 *
 * runner 是进程内 fire-and-forget：重启后 orchestrator 部分由 scanForResume 续跑，
 * 但 plan.prebuild 同步 + slots 回填 + 失败清单上报无人执行。本函数收敛三者：
 * 遍历 tasks/*.prebuild.json，对终态批次调终态 reconciler；仅当本次实际发生同步
 * （synced-*）时才重放回填 + 收尾上报——already-synced 说明 runner 已做过收尾，
 * 重复上报会造成失败清单刷屏（runner 崩在 setPrebuild 与 onDone 之间的窄窗口认栽，
 * 记日志，宁可漏报一次不骚扰两次）。
 *
 * 返回实际动作项（`batchId:status`），无动作返回 []。单 sidecar 失败不阻断其他。
 */
export async function reconcilePrebuildBatches(
  userId: string,
  dataDir: string,
): Promise<string[]> {
  const acted: string[] = [];
  const tasksDir = path.join(dataDir, userId, "tasks");
  let entries: string[] = [];
  try {
    if (!(await fse.pathExists(tasksDir))) return [];
    entries = (await fse.readdir(tasksDir)).filter((f) => f.endsWith(".prebuild.json"));
  } catch (err) {
    logWarn("resume: prebuild 收敛扫描失败", {
      userId, err: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
  const mapService = new MapService(dataDir);
  const plans = new LearningPlanService(mapService);
  const taskService = new TaskBatchService(dataDir);
  const chatService = new ChatService(dataDir);
  for (const file of entries) {
    const batchId = file.replace(/\.prebuild\.json$/, "");
    try {
      const status = await reconcilePrebuildOnBatchTerminal(
        { dataDir, userId, plans, taskService },
        batchId,
      );
      if (status !== "synced-completed" && status !== "synced-failed") continue;
      // 本次同步：回填已完成槽位 + 收尾上报（headless 重放 runner 尾巴）。
      let sessionId = "";
      try {
        const batch = await taskService.readBatch(userId, batchId);
        sessionId = batch.parentSessionId ?? "";
      } catch {
        sessionId = "";
      }
      const followupDeps = { dataDir, userId, plans, taskService, chatService, sessionId, mapService };
      await replayPrebuildBackfill(followupDeps, batchId);
      await createPrebuildFollowup(followupDeps, batchId).onDone();
      acted.push(`${batchId}:${status}`);
    } catch (err) {
      logWarn("resume: prebuild 收敛单批次失败（不阻断其他）", {
        userId, batchId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return acted;
}

/**
 * 遍历所有用户目录，恢复中断批次。app.ready hook 调用（fire-and-forget）。
 *
 * 参考 upgradeAllUsers（data-migrators.ts:741）的遍历模式：readdir + 过滤
 * 含 tasks/ 子目录的用户目录。单用户失败不影响其他用户。
 */
export async function resumeAllBatches(dataDir: string, mapService?: MapService): Promise<void> {
  try {
    const scopes = await listDataScopes(dataDir);
    for (const scope of scopes) {
      const tasksDir = path.join(scope.dataDir, scope.dirKey, "tasks");
      if (!(await fse.pathExists(tasksDir))) continue;

      try {
        // V1：每张图一个 MapService（写锁按 dataDir 共享，启动期无并发）；
        // V0：沿用调用方注入的单实例。
        const service = scope.layout === "v1" ? new MapService(scope.dataDir) : mapService;
        await resumeUserBatches(scope.dirKey, scope.dataDir, service);
      } catch (err) {
        // 单图失败不影响其他图
        logError("resume: 用户批次恢复失败", {
          userId: scope.dirKey,
          mapId: scope.mapId,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  } catch (err) {
    logError("resume: resumeAllBatches 遍历失败", {
      dataDir,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}
