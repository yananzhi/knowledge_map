/**
 * start_batch / query_batch 工具（B1，主 Agent 侧轻量 Job 句柄）。
 *
 * 主 Agent 只见这两个工具（+ activate_skill），六编排工具仍只在 planner turn 内可见。
 * 注意：本模块暂不注册进 createAgentTools（接线是 B3），删文件即回滚。
 */

import { jsonSchema } from "ai";
import { z } from "zod";
import { startBatchJob, queryBatchJob, cancelBatchJob, resumeHandoffBatch } from "./background-batch.js";
import { confirmMainAgentTask, resolveManualHandoff } from "./main-agent-handoff.js";
import { confirmationQuestion, manualResolutionQuestion, HANDOFF_CONFIRM_OPTIONS, HANDOFF_MANUAL_OPTIONS } from "./handoff-confirmation.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { readTraceLog } from "../trace.js";
import { logWarn } from "../../services/logger.js";
import { explicitlyRequestsSystemLearning } from "../skills/physics-station/intent.js";
import type { AgentToolDef, ToolResult } from "../tools/types.js";
import type { LLMConfig } from "../../services/llm/llm.js";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import type { MapService } from "../../services/map-service.js";

export const START_BATCH_TOOL_NAME = "start_batch";
export const QUERY_BATCH_TOOL_NAME = "query_batch";
export const CANCEL_BATCH_TOOL_NAME = "cancel_batch";
export const LIST_BATCHES_TOOL_NAME = "list_batches";
export const RESUME_HANDOFF_TOOL_NAME = "resume_batch_handoff";

const startBatchInputSchema = jsonSchema({
  type: "object" as const,
  properties: {
    user_request: { type: "string" as const, description: "批量工作摘要；服务端会附加当前用户原始请求，规划必须覆盖原始请求中的全部动作，不能因摘要而缩小范围" },
    parent_session_id: { type: "string" as const, description: "关联聊天会话 id（可选，默认用当前会话）" },
    concurrency: { type: "number" as const, description: "同时跑的子任务数 1~8（可选，默认 2）" },
    parent_node_id: {
      type: "string" as const,
      description: "挂载父节点 node-id（可选；不传则用用户当前选中节点，都没有则 planner 自定）",
    },
  },
  required: ["user_request"],
  additionalProperties: false,
});

const startBatchArgsSchema = z.object({
  user_request: z.string().min(1),
  parent_session_id: z.string().optional(),
  concurrency: z.number().int().min(1).max(8).optional(),
  parent_node_id: z.string().min(1).optional(),
});

const queryBatchInputSchema = jsonSchema({
  type: "object" as const,
  properties: {
    batch_id: { type: "string" as const, description: "start_batch 返回的 batch_id" },
  },
  required: ["batch_id"],
  additionalProperties: false,
});

const queryBatchArgsSchema = z.object({
  batch_id: z.string().min(1),
});

const cancelBatchInputSchema = jsonSchema({
  type: "object" as const,
  properties: {
    batch_id: { type: "string" as const, description: "要取消的 batch_id（start_batch 返回的）" },
  },
  required: ["batch_id"],
  additionalProperties: false,
});

const cancelBatchArgsSchema = z.object({
  batch_id: z.string().min(1),
});

const listBatchesInputSchema = jsonSchema({
  type: "object" as const,
  properties: {
    only_active: {
      type: "boolean" as const,
      description: "只列非终态批次（默认 true）。false 则含 completed/failed。",
    },
  },
  required: [],
  additionalProperties: false,
});

const listBatchesArgsSchema = z.object({
  only_active: z.boolean().optional().default(true),
});

export interface BatchJobToolDeps {
  readonly userId: string;
  readonly dataDir: string;
  readonly llmConfig: LLMConfig;
  readonly defaultParentSessionId?: string;
  /** 当前用户的本轮原始请求；用于恢复模型总结时可能省略的操作要求。 */
  readonly originalUserMessage?: string;
  readonly maxOutputTokens?: number;
  /**
   * E-plumbing：调用方 turn 的 selectedNodeId（agent-flow 透传）。
   * start_batch 未显式传 parent_node_id 时的挂载缺省（结构化，不靠 LLM 自发写文本）。
   */
  readonly selectedNodeId?: string | null;
  /** V1：调用方 turn 的 traceId（agent-flow run2 透传）→ batch 与 done 同 trace（O5 串联） */
  readonly traceId?: string;
  /** M7-T0：调用方 turn 的根 span → batch 根挂 childSpan（谱系不断链）。缺省即老行为。 */
  readonly parentTraceCtx?: import("../trace.js").TraceSpanContext;
  /** 测试录制用（透传 startBatchJob）。 */
  readonly plannerModelOverride?: LanguageModelV3;
  /** 测试录制用（透传 startBatchJob）。 */
  readonly subAgentModelOverride?: LanguageModelV3;
  readonly subAgentModelOverrideForTask?: (taskId: string) => LanguageModelV3;
  /** 测试录制用（透传 startBatchJob）。 */
  readonly mainAgentModelOverride?: LanguageModelV3;
  readonly mainAgentModelOverrideForTask?: (taskId: string) => LanguageModelV3;
  /** M8 测试隔离（透传 startBatchJob，turn 级用例关闭后台通知用）。 */
  readonly skipTerminalFollowup?: boolean;
  /** M8 测试隔离（透传 startBatchJob，turn 级用例关闭里程碑用）。 */
  readonly skipMilestones?: boolean;
  /**
   * M8 S-N2：共享 MapService 单例（透传 startBatchJob → 终态唤醒抢锁用）。
   * 缺席 ⇒ 该链无唤醒（只回推）。禁止传 `new MapService()`（实例锁互不竞争）。
   */
  readonly mapService?: MapService;
  /** 仅本 turn 中真实 ask_user 的肯定答案可消费。 */
  readonly consumeHandoffConfirmation?: (question: string, kind: "delete" | "manual") => boolean;
  readonly resumeHandoff?: typeof resumeHandoffBatch;
  /**
   * S9 B1 快照 thunk（agent-flow 透传）。start_batch 在 execute 时调用它冻结快照
   * （读调用时刻的 live 激活集）；缺席 ⇒ 不带快照（老调用/单测，下游 fail-open）。
   */
  readonly getSkillSnapshot?: () => import("@knowledge-world/shared").SkillSnapshot;
}

/**
 * 本 turn 是否已做 batch grounding（调过 list_batches / query_batch）。
 * 供 start_batch 护栏用；trace 读失败抛错由调用方 fail-open。
 */
export async function turnHasBatchGrounding(
  dataDir: string, userId: string, traceId: string,
): Promise<boolean> {
  const events = await readTraceLog(dataDir, userId, traceId);
  return events.some((e) =>
    e.event === "stream_part" &&
    (e as { part_type?: unknown }).part_type === "tool-call" &&
    ((e as { tool_name?: unknown }).tool_name === LIST_BATCHES_TOOL_NAME ||
      (e as { tool_name?: unknown }).tool_name === QUERY_BATCH_TOOL_NAME));
}

export function makeBatchJobTools(deps: BatchJobToolDeps): Record<string, AgentToolDef> {
  const resumeHandoff: AgentToolDef = {
      description: "恢复等待处理的批次交接。先 query_batch：删除引用按 confirmationQuestion 原样用 ask_user，选项为‘确认删除’和‘取消’；结果不明或其他人工处理按 manualResolutionQuestion 原样用 ask_user，选项为‘确认已人工完成’和‘取消’，用户必须先人工核对全部副作用。仅确认后调用。",
      inputSchema: jsonSchema({ type: "object", properties: {
        batch_id: { type: "string" }, task_id: { type: "string" },
      }, required: ["batch_id", "task_id"], additionalProperties: false }),
      readOnly: false,
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const parsed = z.object({ batch_id: z.string().min(1), task_id: z.string().min(1) }).safeParse(rawArgs);
        if (!parsed.success) return { success: false, result: "error", display: "需要 batch_id 和 task_id。" };
        if (!deps.mapService || !deps.defaultParentSessionId) return { success: false, result: "error", display: "当前会话无法恢复批次交接。" };
        const { batch_id: batchId, task_id: taskId } = parsed.data;
        try {
          const service = new TaskBatchService(deps.dataDir);
          const batch = await service.readBatch(deps.userId, batchId);
          const task = batch.tasks[taskId];
          const confirmation = task?.handoff?.confirmation;
          if (batch.parentSessionId !== deps.defaultParentSessionId || !task || task.type !== "main-agent") {
            return { success: false, result: "error", display: "当前会话没有对应的待确认交接任务。" };
          }
          const manualMode = !confirmation || Boolean(task.handoff?.manualResolution) ||
            (confirmation.approved && task.status === "suspended" && (task.handoff?.state === "uncertain" || task.handoff?.state === "needs_user"));
          if (manualMode) {
            if (task.status === "suspended" && (task.handoff?.state === "uncertain" || task.handoff?.state === "needs_user") && task.handoff.attemptId) {
              const attemptId = task.handoff.attemptId;
              const question = manualResolutionQuestion(batchId, taskId, attemptId, task.spec.description, task.handoff.reason ?? "需要核对");
              if (question.length > 500) return { success: false, result: "error", display: "任务说明过长，无法安全显示确认，请人工处理。" };
              if (!deps.consumeHandoffConfirmation?.(question, "manual")) return { success: false, result: "error", display: `请先人工核对全部操作及副作用，再调用 ask_user，问题原样填写：${question}，选项为 ${HANDOFF_MANUAL_OPTIONS.join(" / ")}。` };
              if (!(await resolveManualHandoff(service, deps.userId, batchId, taskId, deps.defaultParentSessionId, attemptId, question))) {
                return { success: false, result: "error", display: "交接状态已变化，请重新查询。" };
              }
            } else if (!(task.status === "completed" && task.handoff?.manualResolution?.sessionId === deps.defaultParentSessionId)) {
              return { success: false, result: "error", display: "交接任务当前不等待人工处理。" };
            }
            await (deps.resumeHandoff ?? resumeHandoffBatch)({ userId: deps.userId, dataDir: deps.dataDir, batchId, mapService: deps.mapService, llmConfig: deps.llmConfig });
            return { success: true, result: "success", display: `已记录用户人工核对并恢复批次 ${batchId} 的任务 ${taskId}。` };
          }
          if (task.status === "suspended" && task.handoff?.state === "needs_user" && !confirmation.approved) {
            const question = confirmationQuestion(batchId, taskId, confirmation.nodeId, confirmation.referrers);
            if (question.length > 500) return { success: false, result: "error", display: "引用清单过长，无法安全显示确认，请在地图中手动处理。" };
            if (!deps.consumeHandoffConfirmation?.(question, "delete")) return { success: false, result: "error", display: `请先调用 ask_user，问题原样填写：${question}，选项为 ${HANDOFF_CONFIRM_OPTIONS.join(" / ")}。` };
            if (!(await confirmMainAgentTask(service, deps.userId, batchId, taskId, deps.defaultParentSessionId, confirmation.referrers))) {
              return { success: false, result: "error", display: "交接状态已变化，请重新查询。" };
            }
          } else if (!(task.status === "pending" && task.handoff?.state === "pending" && confirmation.approved)) {
            return { success: false, result: "error", display: "交接任务当前不等待恢复。" };
          }
          await (deps.resumeHandoff ?? resumeHandoffBatch)({ userId: deps.userId, dataDir: deps.dataDir, batchId, mapService: deps.mapService, llmConfig: deps.llmConfig });
          return { success: true, result: "success", display: `已确认引用清单并恢复批次 ${batchId} 的任务 ${taskId}。` };
        } catch (err) {
          return { success: false, result: "error", display: `恢复交接失败：${err instanceof Error ? err.message : String(err)}。已批准的任务可再次尝试恢复。` };
        }
      },
  };
  return {
    [START_BATCH_TOOL_NAME]: {
      description:
        "启动一个后台批量任务（长程编排）：建页/批量生成类需求用它，调用后立即返回 batch_id，后台继续执行，不阻塞对话。用 query_batch 轮询进度，任务完成前先回用户一句“已在后台生成”。不要把等待中的同一需求重复 start（重复调用会建两个任务）。",
      inputSchema: startBatchInputSchema,
      readOnly: false,
      silent: false,
      mapDirty: false,
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const parsed = startBatchArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return {
            success: false,
            result: "error",
            display: `start_batch 参数校验失败: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
          };
        }
        const activeSkills = deps.getSkillSnapshot?.().inherited ?? [];
        if (activeSkills.some((skill) => skill.name === "physics-station-teaching")
          && (activeSkills.some((skill) => skill.name === "learning")
            || (explicitlyRequestsSystemLearning(deps.originalUserMessage ?? "")
              && deps.getSkillSnapshot?.().manifest.some((skill) => skill.name === "learning")))) {
          return { success: false, result: "error", display: "本轮系统学习物理精讲应绑定学习计划：请读取计划，为本次知识点准备 physics_outlines，并使用 advance_learning_plan 的 prebuild 或冻结确认单建页。" };
        }
        // F-R1-13 grounding 护栏：存量 batch 下未查先建必拦。根因：turn 上下文无终态
        // 信号时指令救不了瞎子（39 四连重开：turn0 留“生成中”旧话术，turn1 信以为真重建）。
        // 首建（无存量）/ 已 grounding（本 turn 调过 list/query）放行；可观测性失败时
        // fail-open（工具不因日志问题罢工）。
        if (deps.traceId) {
          try {
            const grounded = await turnHasBatchGrounding(deps.dataDir, deps.userId, deps.traceId);
            if (!grounded) {
              const existing = await new TaskBatchService(deps.dataDir).listBatches(deps.userId);
              if (existing.length > 0) {
                return {
                  success: false,
                  result: "error",
                  display:
                    `本轮尚未核对现存批次（已有 ${existing.length} 个），直接 start 会重复 spend：` +
                    `先调 list_batches（+ query_batch）核对状态；completed→汇报完成不再建；` +
                    `failed 且用户明确重建→查完直接调 start；running→报进度。` +
                    `确需新建不同任务时，核对后重试即可。`,
                };
              }
            }
          } catch (err) {
            logWarn("batch-job-tools: grounding 检查失败，fail-open 放行", {
              userId: deps.userId, err: err instanceof Error ? err.message : String(err),
            });
          }
        }
        try {
          // E-plumbing：挂载父结构化透传（显式 arg > turn selected > 无）。
          // planner 侧当可信已存在节点直接挂载（见 buildPlannerSystemPrompt 可信父节）。
          const parentNodeId = parsed.data.parent_node_id ?? deps.selectedNodeId ?? undefined;
          const requestedWork = includeOriginalUserRequest(
            parsed.data.user_request,
            deps.originalUserMessage,
          );
          const { batchId, traceId } = await startBatchJob({
            userId: deps.userId,
            dataDir: deps.dataDir,
            userRequest: requestedWork,
            parentSessionId: parsed.data.parent_session_id ?? deps.defaultParentSessionId ?? "",
            llmConfig: deps.llmConfig,
            concurrency: parsed.data.concurrency,
            maxOutputTokens: deps.maxOutputTokens,
            plannerModelOverride: deps.plannerModelOverride,
            subAgentModelOverride: deps.subAgentModelOverride,
            subAgentModelOverrideForTask: deps.subAgentModelOverrideForTask,
            mainAgentModelOverride: deps.mainAgentModelOverride,
            mainAgentModelOverrideForTask: deps.mainAgentModelOverrideForTask,
            // M8 测试隔离开关透传。
            ...(deps.skipTerminalFollowup ? { skipTerminalFollowup: true } : {}),
            ...(deps.skipMilestones ? { skipMilestones: true } : {}),
            // M8 S-N2：共享锁单例透传（缺席即该 batch 无唤醒）。
            ...(deps.mapService ? { mapService: deps.mapService } : {}),
            ...(deps.traceId ? { traceId: deps.traceId } : {}),
            ...(deps.parentTraceCtx ? { parentTraceCtx: deps.parentTraceCtx } : {}),
            ...(parentNodeId ? { parentNodeId } : {}),
            // S9 B1：执行时刻冻结快照（读 live 激活集；缺席即不带，下游 fail-open）。
            ...(deps.getSkillSnapshot ? { skillSnapshot: deps.getSkillSnapshot() } : {}),
          });
          return {
            success: true,
            result: "success",
            display: `后台批量任务已启动（batch_id=${batchId}）：后续用 query_batch 传该 batch_id 轮询进度，completed 后再向用户汇报。`,
            data: { batch_id: batchId, trace_id: traceId },
          };
        } catch (err) {
          return {
            success: false,
            result: "error",
            display: `start_batch 启动失败: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      },
    },
    [QUERY_BATCH_TOOL_NAME]: {
      description:
        "查询后台批量任务状态（读盘即真相，可高频轮询）：返回 status（planning/running/reviewing/completed/failed/interrupted）与各状态任务计数。completed 后向用户汇总结果；failed 则告知失败任务数并询问是否重试。",
      inputSchema: queryBatchInputSchema,
      readOnly: true,
      silent: true,
      mapDirty: false,
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const parsed = queryBatchArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return {
            success: false,
            result: "error",
            display: `query_batch 参数校验失败: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
          };
        }
        try {
          const summary = await queryBatchJob(deps.userId, deps.dataDir, parsed.data.batch_id);
          return {
            success: true,
            result: "success",
            display: `任务 ${summary.batchId}：${summary.status}（共${summary.total}，完成${summary.completed}，失败${summary.failed}，中断${summary.interrupted}，运行中${summary.running}，等待${summary.pending}）` +
              (summary.handoffs.length ? `\n主 Agent 交接：${summary.handoffs.map((item) => `${item.taskId}=${item.state}${item.reason ? `（${item.reason}）` : ""}${item.confirmationQuestion ? `；确认问题：${item.confirmationQuestion}` : ""}${item.manualResolutionQuestion ? `；人工核对问题：${item.manualResolutionQuestion}` : ""}`).join("；")}` : ""),
            data: {
              batch_id: summary.batchId,
              status: summary.status,
              total: summary.total,
              pending: summary.pending,
              running: summary.running,
              completed: summary.completed,
              failed: summary.failed,
              interrupted: summary.interrupted,
              handoffs: summary.handoffs,
            },
          };
        } catch (err) {
          return {
            success: false,
            result: "error",
            display: `query_batch 查询失败: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      },
    },
    [CANCEL_BATCH_TOOL_NAME]: {
      description:
        "取消一个后台批量任务：未终态任务全部记失败，批次以 failed 结算，重启不复活。终态任务再 cancel 幂等成功（already_terminal:true）。用户说“停下/别建了”时用它，不要用 query 轮询代替。",
      inputSchema: cancelBatchInputSchema,
      readOnly: false,
      silent: false,
      mapDirty: false,
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const parsed = cancelBatchArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return {
            success: false,
            result: "error",
            display: `cancel_batch 参数校验失败: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
          };
        }
        try {
          const result = await cancelBatchJob(deps.userId, deps.dataDir, parsed.data.batch_id);
          return {
            success: true,
            result: "success",
            display: result.alreadyTerminal
              ? `任务 ${result.batchId} 本就终态（${result.status}），无需取消`
              : `任务 ${result.batchId} 已取消（${result.cancelledTasks} 个未终态任务记失败）`,
            data: {
              batch_id: result.batchId,
              status: result.status,
              already_terminal: result.alreadyTerminal,
              cancelled_tasks: result.cancelledTasks,
            },
          };
        } catch (err) {
          return {
            success: false,
            result: "error",
            display: `cancel_batch 取消失败: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      },
    },
    [LIST_BATCHES_TOOL_NAME]: {
      description:
        "列出当前用户的后台批量任务（只读，供取消前定位用）：默认只列非终态。先用它找当前活跃 batch（本会话最新优先），再用 query_batch 核对 status。空列表说明没有可操作的任务，不得捏造 batch_id。",
      inputSchema: listBatchesInputSchema,
      readOnly: true,
      silent: true,
      mapDirty: false,
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const parsed = listBatchesArgsSchema.safeParse(rawArgs ?? {});
        if (!parsed.success) {
          return {
            success: false,
            result: "error",
            display: `list_batches 参数校验失败: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
          };
        }
        try {
          const svc = new TaskBatchService(deps.dataDir);
          const ids = await svc.listBatches(deps.userId);
          const rows: Array<{
            batch_id: string;
            status: string;
            updated_at: string;
            parent_session_id: string;
            total: number;
            pending: number;
            running: number;
            completed: number;
            failed: number;
          }> = [];
          for (const id of ids) {
            try {
              // eslint-disable-next-line no-await-in-loop
              const b = await svc.readBatch(deps.userId, id);
              if (parsed.data.only_active && (b.status === "completed" || b.status === "failed")) continue;
              const tasks = Object.values(b.tasks).filter((t) => t.id !== b.rootTaskId);
              rows.push({
                batch_id: b.batchId,
                status: b.status,
                updated_at: b.updatedAt,
                parent_session_id: b.parentSessionId,
                total: tasks.length,
                pending: tasks.filter((t) => t.status === "pending").length,
                running: tasks.filter((t) => t.status === "running").length,
                completed: tasks.filter((t) => t.status === "completed").length,
                failed: tasks.filter((t) => t.status === "failed").length,
              });
            } catch {
              // 单个损坏批次跳过（读失败已在别处记日志），不阻断列表
            }
          }
          rows.sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1));
          // F-R1-14：默认只列非终态，空列表时模型会误判“无旧活”而重建（39 五连）。
          // 若有终态批次被过滤，显式告知 + 指路二次查找（U6 同构），别让模型凭空 start。
          let emptyHint = "当前没有符合的后台批量任务";
          if (rows.length === 0 && parsed.data.only_active) {
            const allIds = await svc.listBatches(deps.userId);
            if (allIds.length > 0) {
              emptyHint =
                `当前没有运行中的批量任务（另有 ${allIds.length} 个已终态批次，` +
                `用 list_batches(only_active=false) 查看后再决定，不要直接重开）`;
            }
          }
          return {
            success: true,
            result: "success",
            display: rows.length === 0
              ? emptyHint
              : rows.map((r) => `${r.batch_id}：${r.status}（共${r.total}，更新于${r.updated_at}，会话${r.parent_session_id || "未知"}）`).join("\n"),
            data: { batches: rows },
          };
        } catch (err) {
          return {
            success: false,
            result: "error",
            display: `list_batches 查询失败: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      },
    },
    [RESUME_HANDOFF_TOOL_NAME]: resumeHandoff,
  };
}

/**
 * `start_batch` 的参数由主模型生成，可能只保留了页面工作而漏掉移动、引用、删除等
 * 同轮要求。后台 planner 需要拿到完整用户请求，才能在同一依赖图中安排这些操作。
 */
export function includeOriginalUserRequest(
  plannerBrief: string,
  originalUserMessage: string | undefined,
): string {
  const original = originalUserMessage?.trim();
  const brief = plannerBrief.trim();
  if (!original) return plannerBrief;
  if (brief === original) return original;
  const additionalBrief = brief.replace(original, "").trim();
  const briefSection = additionalBrief
    ? `\n\n=== 主 Agent 批量摘要（只补充背景，不得缩小或覆盖用户要求）===\n${additionalBrief}`
    : "";
  return `=== 本轮用户原始完整请求（范围权威；摘要不得删减其中的动作）===\n${original}${briefSection}`;
}
