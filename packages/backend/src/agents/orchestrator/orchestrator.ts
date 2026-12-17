/**
 * orchestrator.ts — 长程任务编排确定性 backbone（S6）。
 *
 * 驱动状态机 planning→running→reviewing→completed：
 * - planning：开 planner turn（Plan），父 LLM 用 write_subtask_spec 拆解 + dispatch_pending 触发
 * - running：串行派发 pending 子任务给 runSubAgent，结果写回 TaskBatch（checkpoint）
 * - reviewing：所有顶层子任务 completed，开 planner turn（Review），父 LLM 审核
 * - completed：finalize_batch 触发
 *
 * S6 边界：串行派发（无并发池，S8）、不 resume（S10）、不嵌套（S9）、进度 SSE（S11）。
 *
 * 设计要点：
 * - Orchestrator 只做确定性的事，不做 LLM 判断（设计文档 §2.1）
 * - 每次 state 变更落盘 TaskBatch（checkpoint，设计文档 §2.4）
 * - planner turn 隔离上下文（直接 streamText，不进 session 历史）
 * - 子 agent 通过 runSubAgent 派发，复用 S2-S4 框架
 */

import { TaskBatchService } from "../../services/task-batch-service.js";
import { LearningPlanService } from "../../services/learning-plan-service.js";
import { MapService } from "../../services/map-service.js";
import { materializePrebuildAfterPlanning } from "../../services/learning-prebuild-service.js";
import { createModel } from "../../services/llm/llm.js";
import { Semaphore } from "../../services/llm/llm-concurrency.js";
import { generateTraceId, rootSpan, childSpan, appendTraceLog } from "../trace.js";
import { runSpan } from "../trace-span-als.js";
import { runSubAgent } from "../sub-agent/registry.js";
import { validatePageGenTaskInputs } from "../sub-agent/page-gen-input-validation.js";
import { runPlannerTurn, buildPlanUserPrompt, type PlannerTurnResult } from "./planner-turn.js";
import { toTaskResult, shouldSkipReviewDispatch, readReviewAnimationMode } from "./orchestration-tools.js";
import { getGenericSkill, listGenericSkills, validateGenericTools } from "../sub-agent/generic-skills.js";
// 触发 animation-gen spec 注册副作用：dispatch_child（page-gen 派 animation-gen）
// 和顶层 animation-gen 派发都走 runSubAgent，需 spec 在 registry。page-gen/animation-gen
// 薄壳各自 import 自己的 spec，但 dispatch_child 直调 runSubAgent 不经薄壳，且 orchestrator
// 的 animation-gen 分支不经薄壳——这里统一保证注册。
import "../sub-agent/animation-gen-spec.js";
// P2：同上，generic spec（request_review 转派 + 任务树 generic 任务直调 runSubAgent）。
import "../sub-agent/generic-spec.js";
import { CURRENT_TASK_BATCH_VERSION, type TaskBatch, type TaskNode } from "@knowledge-world/shared";
import type { SubAgentRunInput, SubAgentRunResult } from "../sub-agent/types.js";
import type { OrchestrationToolContext, OrchestratorInput, OrchestratorResult } from "./types.js";
import type { BatchProgressEvent } from "./progress-types.js";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import { createBatchControl, deleteBatchControl, type BatchControl } from "./batch-control.js";
import { isValidNodeId } from "../path-guard.js";
import { logWarn } from "../../services/logger.js";
import { validateHandoffTaskGraph } from "./task-graph-validation.js";
import { claimMainAgentTask, finishMainAgentTask, requeueMainAgentTask, suspendMainAgentTask } from "./main-agent-handoff.js";
import fse from "fs-extra";
import path from "node:path";
import { preparePhysicsOutlines } from "./physics-outline-planning.js";

/**
 * V1 Loop 实证：planner 看不到地图，"基于常识假设 science 存在"致首个子任务
 * get_node 父节点失败后空手返回 completed（整页静默丢失）。
 * 把地图根下现有顶层节点 ID 注入 planner prompt（唯一真相来源）。
 * 读不到（新用户/文件缺失）则返回 undefined，prompt 回落保守措辞。
 * 注意：只读 map.json 顶层 children，不解析 nodes（轻量，无锁，读者无锁 I4）。
 */
async function readExistingRootIds(dataDir: string, userId: string): Promise<string[] | undefined> {
  try {
    const raw = (await fse.readJson(path.join(dataDir, userId, "map.json"))) as {
      children?: Array<{ id?: unknown }>;
    };
    if (!Array.isArray(raw.children)) return undefined;
    return raw.children
      .map((c) => c?.id)
      .filter((id): id is string => typeof id === "string" && id.length > 0);
  } catch {
    return undefined;
  }
}

/**
 * 按 type 派发子任务。explore/review 走薄壳（含 HTML 预读），
 * page-gen/animation-gen（S7+）走 runSubAgent。
 * 薄壳返回各自的 Result → 统一转 SubAgentRunResult。 */
async function dispatchSubAgent(
  pendingTask: TaskNode,
  toolCtx: OrchestrationToolContext,
): Promise<SubAgentRunResult> {
  if (pendingTask.type === "main-agent") {
    throw new Error("主 Agent 交接任务不能交给子 Agent 执行");
  }
  if (pendingTask.type === "generic") {
    const skill = pendingTask.spec.inputs.constraints?.skill;
    const toolError = validateGenericTools(pendingTask.spec.inputs.constraints?.tools);
    if (typeof skill !== "string" || !getGenericSkill(skill) || toolError) {
      return {
        status: "failed", failureCode: "capability_missing",
        report: toolError ?? `generic skill 缺失或未注册；请修改规格。可用：${listGenericSkills().join("、")}`,
        artifacts: { updatedNodeIds: [], files: [] }, metrics: { steps: 0, durationMs: 0 },
      };
    }
  }
  // P2 门禁：off 档 review 类任务（老 review + generic/review-v2）成功态跳过。
  // planner 手写的 review 任务也拦（request_review 的门只拦 planner turn 内派发）。
  const skipReview = await shouldSkipReviewDispatch(toolCtx.dataDir, toolCtx.userId, pendingTask);
  if (skipReview !== null) {
    return {
      status: "completed",
      report: skipReview,
      artifacts: { updatedNodeIds: [], files: [] },
      metrics: { steps: 0, durationMs: 0 },
    };
  }

  const model = toolCtx.subAgentModelOverrideForTask?.(pendingTask.id) ?? toolCtx.subAgentModelOverride ?? toolCtx.model;
  const common = {
    userId: toolCtx.userId,
    dataDir: toolCtx.dataDir,
    nodeId: pendingTask.spec.inputs.nodeId ?? "",
    filename: pendingTask.spec.inputs.htmlFilename,
    model,
    maxOutputTokens: toolCtx.maxOutputTokens,
    abortSignal: toolCtx.abortSignal,
    rawLog: toolCtx.rawLog,
    llmConfigMeta: toolCtx.llmConfigMeta,
    // M7-T0：batch 根 span 透传给薄壳 → 子 agent 挂 childSpan（谱系不断链）
    ...(toolCtx.parentTraceCtx ? { parentTraceCtx: toolCtx.parentTraceCtx } : {}),
    // M7-T1：会话归属透传 → header session_id/parent_agent_id（父 = 主 agent = 会话）
    ...(toolCtx.sessionId ? { sessionId: toolCtx.sessionId, parentAgentId: toolCtx.sessionId } : {}),
  };

  if (pendingTask.type === "explore") {
    const { runExploreHtmlAgent } = await import("../explore-html-agent.js");
    const r = await runExploreHtmlAgent({
      ...common,
      task: pendingTask.spec.description,
      thoroughness: (pendingTask.spec.inputs.constraints?.thoroughness as "quick" | "medium" | "very thorough") ?? "medium",
    });
    return {
      status: r.success ? "completed" : "failed",
      report: r.report,
      artifacts: { updatedNodeIds: [], files: [] },
      metrics: { steps: 0, durationMs: r.durationMs, ...(r.tokenUsage ? { tokens: r.tokenUsage } : {}) },
    };
  }

  if (pendingTask.type === "review") {
    const { runReviewAnimationAgent } = await import("../review-animation-agent.js");
    const r = await runReviewAnimationAgent({
      ...common,
      problem: pendingTask.spec.description,
      reviewType: (pendingTask.spec.inputs.constraints?.reviewType as "animation" | "quiz" | "full-page") ?? "full-page",
    });
    return {
      status: r.success ? "completed" : "failed",
      report: r.report,
      artifacts: { updatedNodeIds: r.editsApplied > 0 ? [common.nodeId] : [], files: r.editsApplied > 0 ? [common.filename ?? ""] : [] },
      metrics: { steps: 0, durationMs: r.durationMs, ...(r.tokenUsage ? { tokens: r.tokenUsage } : {}) },
    };
  }

  // page-gen：走薄壳（读 config selfCheckMode + 适配返回），对齐 explore/review 模式
  if (pendingTask.type === "page-gen") {
    // A2：fail-fast 校验。planner 必须在 write_subtask_spec 里填 inputs.parentId + inputs.nodeId，
    // 否则子 agent create_node 的 parent_id/node_id 全靠 LLM 自由发挥，导致节点挂错位置
    // （散落 root/平级，实证批次 batch-54247 全 undefined）。批次模式要求确定性，不交给 LLM 猜；
    // planner 在 Review 阶段 read_subtask_result 看到失败会重写 spec（现有 retry 循环支持重派）。
    // 放 dispatchSubAgent 而非薄壳 runPageGenAgent：薄壳也被非 orchestrator 旧路径调用，
    // 那里单页面 LLM 自由发挥可接受，不应硬 fail。
    const pgParentId = pendingTask.spec.inputs.parentId;
    const { missingFields, invalidFields } = validatePageGenTaskInputs(pendingTask.spec.inputs);
    if (missingFields.length > 0 || invalidFields.length > 0) {
      // 分类报错：字段缺失（补字段即可）与格式非法（必须改名）是两种修法。混成一句
      // 「缺少必填字段」会让 planner/人误判——batch-91470 事故里 8 个任务字段全在，
      // 只是 nodeId 的 -01- 段以数字开头。
      const problems: string[] = [];
      if (missingFields.length > 0) problems.push(`缺少必填字段：${missingFields.join("、")}`);
      if (invalidFields.length > 0) {
        problems.push(
          `字段格式非法：${invalidFields.join("、")}（须匹配 ^[a-z][a-z0-9]*(-[a-z][a-z0-9]*)*$，每个连字符段以字母开头）`,
        );
      }
      return {
        status: "failed",
        report: `page-gen 子任务 ${pendingTask.id} ${problems.join("；")}。planner 必须在 write_subtask_spec 的 inputs 里填写 parentId（挂载父节点 node-id）和 nodeId（合法节点 ID）。`,
        artifacts: { updatedNodeIds: [], files: [] },
        metrics: { steps: 0, durationMs: 0 },
      };
    }
    // V1-R3：parentId 存在性校验（派发时全量视角）。实证：planner 编造不存在的父节点
    // （如 science-X），旧路径下子任务被迫建占位 → 页面翻倍/分叉。此处直接标 failed
    // （不派发、不建占位、不烧 token），review/失败清单可见可重试。
    // 规则：root 放行；本批次其他 task 的 nodeId 放行（V2 父任务模式，与书写顺序无关）；
    // 磁盘已存在放行。畸形 ID 已在上一步拦，此处只剩格式合法分支。
    // 注：不在 write_subtask_spec 做——写时要求"父先写"会打乱 planner 自然顺序，曾逼出
    // 20 步烧空（R3c 教训）；派发时全量可见，无此问题。
    const pId = pgParentId ?? "";
    if (pId !== "root") {
      const batchSvc = new TaskBatchService(toolCtx.dataDir);
      let parentOk = false;
      try {
        const batch = await batchSvc.readBatch(toolCtx.userId, toolCtx.batchId);
        parentOk = Object.values(batch.tasks).some(
          (t) => t.id !== pendingTask.id && t.spec.inputs.nodeId === pId,
        );
      } catch {
        parentOk = false;
      }
      if (!parentOk) {
        try {
          await fse.access(path.join(toolCtx.dataDir, toolCtx.userId, "nodes", pId, "node.json"));
          parentOk = true;
        } catch {
          parentOk = false;
        }
      }
      if (!parentOk) {
        return {
          status: "failed",
          report: `page-gen 子任务 ${pendingTask.id} 的父节点 "${pId}" 不存在（非地图节点，也非本批次其他任务的页面）：未派发。请 planner 改用已存在的父节点，或先建父页任务并配 dependsOn 后 rerun 本任务。`,
          artifacts: { updatedNodeIds: [], files: [] },
          metrics: { steps: 0, durationMs: 0 },
        };
      }
    }
    const { runPageGenAgent } = await import("../page-gen-agent.js");
    const r = await runPageGenAgent({
      ...common,
      parentId: pendingTask.spec.inputs.parentId ?? "",
      nodeId: pendingTask.spec.inputs.nodeId ?? "",
      task: pendingTask.spec.description,
      acceptanceCriteria: pendingTask.spec.acceptanceCriteria,
      // spec 约束通道：node_type / difficulty / styleSpec 只从这里进 page-gen。
      // 漏传会让 buildQuizPageSection 整段返回空串、create_node 落回 page:intro
      // （2026-10-05 真机事故，见 PageGenAgentInput.constraints 注释）。
      constraints: pendingTask.spec.inputs.constraints,
      // F9：传批次真实任务 id。不传则薄壳回落 page-gen-<nodeId>，与任务树里的 id 不一致 →
      // dispatch_child 派出的孙任务挂到不存在的父上（debug 页「悬挂」），嵌套深度也恒为 0。
      taskId: pendingTask.id,
      batchId: toolCtx.batchId, // S9b-2：透传批次 ID，page-gen spec 注册 dispatch_child 用
      onTiming: undefined, // Orchestrator 的 onTiming 由 runner 内部调（runSubAgent 路径），薄壳路径暂不挂
    });
    return {
      status: r.success ? "completed" : "failed",
      report: r.report,
      artifacts: { updatedNodeIds: r.success && r.nodeId ? [r.nodeId] : [], files: [] },
      metrics: { steps: 0, durationMs: r.durationMs, ...(r.tokenUsage ? { tokens: r.tokenUsage } : {}) },
    };
  }

  // animation-gen（S7+ 后续）走通用 runSubAgent
  // P3：generic 任务透传开关档进 constraints（台账 mode 字段；门禁已过，此处必非 off）。
  const fallthroughConstraints = pendingTask.type === "generic"
    ? { ...pendingTask.spec.inputs.constraints, mode: await readReviewAnimationMode(toolCtx.dataDir, toolCtx.userId) }
    : pendingTask.spec.inputs.constraints;
  const subInput: SubAgentRunInput = {
    taskId: pendingTask.id,
    type: pendingTask.type,
    description: pendingTask.spec.description,
    acceptanceCriteria: pendingTask.spec.acceptanceCriteria,
    inputs: {
      nodeId: pendingTask.spec.inputs.nodeId,
      parentId: pendingTask.spec.inputs.parentId,
      filename: pendingTask.spec.inputs.htmlFilename,
      constraints: fallthroughConstraints,
    },
    ctx: {
      userId: toolCtx.userId,
      dataDir: toolCtx.dataDir,
      nodeId: pendingTask.spec.inputs.nodeId,
      parentTraceCtx: toolCtx.parentTraceCtx,
      // M7-T1：会话归属透传（父 = 主 agent = 会话）
      ...(toolCtx.sessionId ? { sessionId: toolCtx.sessionId, parentAgentId: toolCtx.sessionId } : {}),
    },
    model,
    maxOutputTokens: toolCtx.maxOutputTokens,
    abortSignal: toolCtx.abortSignal,
    rawLog: toolCtx.rawLog,
    llmConfigMeta: toolCtx.llmConfigMeta,
  };
  return runSubAgent(subInput);
}

/** 创建初始 TaskBatch（planning 阶段） */
function createInitialBatch(
  input: Pick<OrchestratorInput, "userRequest" | "parentSessionId" | "concurrency">,
  batchId: string,
  traceId: string,
  skillSnapshot?: import("@knowledge-world/shared").SkillSnapshot,
): TaskBatch {
  const now = new Date().toISOString();
  return {
    _version: CURRENT_TASK_BATCH_VERSION,
    batchId,
    userRequest: input.userRequest,
    parentSessionId: input.parentSessionId,
    status: "planning",
    concurrency: input.concurrency ?? 2, // S8：从 input 取，默认 2（schema 默认）
    rootTaskId: "root",
    // S9 B1：有快照才写键（缺席 ⇒ 老形状，下游 fail-open）
    ...(skillSnapshot ? { skillSnapshot } : {}),
    tasks: {
      root: {
        id: "root",
        parentId: null,
        type: "explore", // root 无实际类型，用 explore 占位
        spec: {
          type: "explore",
          description: input.userRequest,
          acceptanceCriteria: [],
          inputs: {},
        },
        status: "running",
        childIds: [],
        attempt: 0,
        createdAt: now,
      },
    },
    createdAt: now,
    updatedAt: now,
    traceId,
  };
}

/** B-fix §7 错误转译：内部技术错误 → 用户可读文案（技术原文只进 trace，不进聊天框）。
 * 精确匹配损坏信号（Unexpected token / is not valid JSON / JSON.parse / ENOENT /
 * TaskBatch 不存在）：裸 /JSON|parse/ 会误伤含 sparse/JSON 普通词的正常失败文案，
 * 故要求词边界或完整损坏短语；position 数字单独出现不算损坏（需伴随 token/JSON）。 */
export function toUserBatchError(errMsg: string, batchId: string): string {
  if (/TaskBatch 不存在|ENOENT|Unexpected token|is not valid JSON|JSON\.parse/.test(errMsg)) {
    return `批次数据损坏，已终止该批次（${batchId}）。请说“重跑”或取消后重来，技术细节已记 trace 日志。`;
  }
  return `批次失败: ${errMsg}`;
}

/** 构造 OrchestrationToolContext（编排工具用）。signal 为批次 control 的 signal（已链接调用方 abort）。 */
function buildToolCtx(input: OrchestratorInput, batchId: string, traceId: string, model: LanguageModelV3, signal: AbortSignal): OrchestrationToolContext {
  return {
    userId: input.userId,
    ...(input.executeMainAgent ? { executeMainAgent: input.executeMainAgent } : {}),
    ...(input.mainAgentRetryDelayMs !== undefined ? { mainAgentRetryDelayMs: input.mainAgentRetryDelayMs } : {}),
    dataDir: input.dataDir,
    batchId,
    model,
    llmConfig: input.llmConfig,
    llmConfigMeta: {
      protocol: input.llmConfig.protocol,
      model: input.llmConfig.model,
      baseUrl: input.llmConfig.base_url,
    },
    subAgentModelOverride: input.subAgentModelOverride,
    subAgentModelOverrideForTask: input.subAgentModelOverrideForTask,
    maxOutputTokens: input.maxOutputTokens,
    abortSignal: signal,
    rawLog: input.rawLog,
    // M7-T0：调用方 turn 传了根 span 则 batch 根挂 childSpan（谱系不断链），
    // traceId 与 turn 同一（O5 串联不受影响）；缺省自建 rootSpan（老行为）。
    parentTraceCtx: input.parentTraceCtx ? childSpan(input.parentTraceCtx, batchId) : rootSpan(traceId, batchId),
    // M7-T1：祖先会话 id（agent 文件 header 与子 agent 归属用；= 批次 parentSessionId）
    sessionId: input.parentSessionId ?? null,
    // S5/D1：批量路径的视觉审核钩子（**由组合根注入**）。
    // `planner-turn.ts` 用 `{...toolCtx}` 展开，所以放这里就能一路传到派发处；
    // 缺省即"本批次不跑视觉审核"（单测与未接线的调用方天然零开销）。
    ...(input.visualReview !== undefined ? { visualReview: input.visualReview } : {}),
  };
}

/**
 * 并发派发所有 pending 子任务（S8b）。
 *
 * 模式："串行取 + 并发派 + 串行写"，避免裸 read-modify-write 竞态：
 * 1. **串行取**：在 withBatchWrite 临界区内 read→find pending→mark running→write。
 *    临界区串行化保证同一 pending 不会被重复 pick（find 和 mark running 之间无窗口）。
 * 2. **并发派**：dispatchSubAgent 在 Semaphore(N) 槽位里跑，**不 await**，存入 inflight 数组，
 *    立即循环取下一个 pending。Semaphore 限"同时跑的子 agent 数 = N"。
 * 3. **串行写**：每个子任务跑完后，结果写回也进 withBatchWrite 临界区，防丢更新。
 *
 * 与全局 LLM 总闸（getLlmLimiter，默认 max=1）是两个独立限制：派发池限子 agent 并发数，
 * LLM 闸限同时进行的 LLM HTTP 请求数（防 429）。子 agent 走 createModel 受 LLM 闸限。
 */
async function dispatchPendingTasks(
  toolCtx: OrchestrationToolContext,
  taskService: TaskBatchService,
  parentTraceId: string,
  onProgress?: (event: BatchProgressEvent) => void,
  pauseController?: BatchControl,
): Promise<void> {
  // 默认不暂停（无控制句柄时保持原 while(true) 语义，兼容旧调用 + 测试）
  const abortNeverFires = new AbortController();
  const ctrl: BatchControl = pauseController ?? {
    isPaused: () => false,
    setPaused: () => { /* no-op: 无控制句柄时控制端点也找不到此批次 */ },
    stepOnce: () => { /* no-op */ },
    signal: abortNeverFires.signal,
    abort: () => { /* no-op */ },
  };
  // 取批次并发度（写盘时已落 batch.concurrency）
  const batch0 = await taskService.readBatch(toolCtx.userId, toolCtx.batchId);
  const graphError = validateHandoffTaskGraph(batch0);
  if (graphError) throw new Error(`无法派发：${graphError}`);
  // M7-T1：编排自身行进主 agent 文件（toolCtx.sessionId = 批次 parentSessionId；缺省 legacy）
  const olog = (record: Record<string, unknown>): Promise<void> =>
    appendTraceLog(toolCtx.dataDir, toolCtx.userId, parentTraceId, record,
      toolCtx.sessionId ? { agentId: toolCtx.sessionId, kind: "main", sessionId: toolCtx.sessionId } : undefined);
  const semaphore = new Semaphore(batch0.concurrency);
  const inflight: Promise<void>[] = [];
  // Multiple main-agent tasks share the same parent chat session. The batch
  // concurrency setting applies to background agents, but not concurrent turns
  // on that single session.
  let mainAgentInFlight = false;

  // 暂停注入点：isPaused() 为 true 时不再取新 pending（已 inflight 的跑到完成）。
  // stepOnce 让 isPaused 临时返回 false 一轮（派一个）后回 true。
  // 防死循环 safety 计数器（A3）：连续多轮「无 ready pending 但有 inflight」await 后仍无进展，
  // 说明依赖成环或依赖永久 failed，break 防卡死。
  let stallRounds = 0;
  const STALL_LIMIT = 50;
  // 阻塞诊断（batch-36536）：无 ready pending 时闭包内收集，供循环退出告警用
  // （锁外 warn，避免锁内 IO；每次空轮刷新，退出时取最后一次）。
  let blockedForWarn: Array<{ id: string; unmet: string[] }> = [];
  // 空转告警：派发循环退出时仍有 pending 被 dependsOn 阻塞 → 这不是"完成"，
  // 记 warn + trace，否则上层 resume 日志"恢复完成"误导排查。无阻塞时静默。
  const warnIfBlocked = (reason: "blocked" | "suspected-cycle"): void => {
    if (blockedForWarn.length === 0) return;
    logWarn("orchestrator: 派发结束但仍有 pending 被 dependsOn 阻塞（非完成）", {
      userId: toolCtx.userId, batchId: toolCtx.batchId, reason,
      blockedCount: blockedForWarn.length, blocked: blockedForWarn.slice(0, 20),
    });
    void olog({
      event: "dispatch_blocked",
      batch_id: toolCtx.batchId,
      reason,
      blocked: blockedForWarn.slice(0, 20),
    });
  };
  // abort 同样出循环：在途 inflight 由各自 signal fail-fast（见下），循环不取新任务。
  while (!ctrl.isPaused() && !ctrl.signal.aborted) {
    // 临界区 1：取 pending + mark running（串行，防重复 pick）
    const now = new Date().toISOString();
    const taken = await taskService.withBatchWrite(toolCtx.userId, toolCtx.batchId, async () => {
      const batch = await taskService.readBatch(toolCtx.userId, toolCtx.batchId);
      if (batch.status === "failed" || batch.status === "completed") return null;
      // A3：尊重 dependsOn 拓扑排序。只取「依赖全部 completed/failed」的 pending，
      // 依赖未就绪的 pending 跳过本轮（等依赖完成后再取）。
      // 修复前 bug：find(t => t.status==="pending") 无序取，task-b dependsOn task-a 时
      // 可能先 pick task-b（依赖未就绪），导致 page-gen create_node 因父节点未建而失败。
      const pending = Object.values(batch.tasks).find(t => {
        if (t.status !== "pending") return false;
        if (t.type === "main-agent" && (!toolCtx.executeMainAgent || t.handoff?.state !== "pending")) return false;
        if (t.type === "main-agent" && mainAgentInFlight) return false;
        const hasHandoff = Object.values(batch.tasks).some(item => item.type === "main-agent");
        const deps = t.spec.dependsOn ?? [];
        if (deps.length === 0) return true;
        return deps.every(depId => {
          // 自依赖边防御（batch-36536 事故）：自边永不可满足，视为满足。
          // 写入侧（write_subtask_spec / buildPrebuildTasks）已剥离，此处兼容
          // 存量批次；派发成功后记 warn（见 taken 分支），重启即自救。
          if (depId === t.id) return true;
          const dep = batch.tasks[depId];
          if (hasHandoff) return dep?.status === "completed" && dep.result?.status === "completed" &&
            (dep.type !== "page-gen" || dep.result.artifacts.updatedNodeIds.length > 0);
          return dep && (dep.status === "completed" || dep.status === "failed");
        });
      });
      if (!pending) {
        blockedForWarn = Object.values(batch.tasks)
          .filter((t) => t.status === "pending")
          .map((t) => ({
            id: t.id,
            unmet: (t.spec.dependsOn ?? []).filter(
              (d) => d !== t.id && batch.tasks[d]?.status !== "completed" && batch.tasks[d]?.status !== "failed",
            ),
          }));
        return null;
      }
      if (pending.type !== "main-agent") batch.tasks[pending.id] = { ...pending, status: "running", startedAt: now };
      batch.status = "running";
      await taskService.writeBatch(toolCtx.userId, batch);
      return pending;
    });

    if (!taken) {
      // 无 ready pending：可能是真没了，也可能是依赖未就绪但 inflight 还在跑（依赖完成后可取）。
      if (inflight.length > 0) {
        // 等当前 inflight 完成，依赖可能刚 completed，重新循环取 ready pending。
        await Promise.all(inflight);
        inflight.length = 0;
        stallRounds++;
        if (stallRounds >= STALL_LIMIT) {
          // 连续 STALL_LIMIT 轮 await 后仍无 ready pending——依赖成环或永久 failed，防卡死 break。
          warnIfBlocked("suspected-cycle");
          break;
        }
        continue;
      }
      // 交接图要求依赖成功。不可满足的前置应明确记为阻断，而非永远停在 pending。
      const blockedTasks = await taskService.withBatchWrite(toolCtx.userId, toolCtx.batchId, async () => {
        const batch = await taskService.readBatch(toolCtx.userId, toolCtx.batchId);
        if ((batch.status !== "running" && batch.status !== "reviewing") ||
            !Object.values(batch.tasks).some((task) => task.type === "main-agent")) return [];
        const blocked: Array<{ id: string; report: string; taskType: string; parentId: string | null; label: string }> = [];
        for (const task of Object.values(batch.tasks)) {
          if (task.status !== "pending") continue;
          const failed = (task.spec.dependsOn ?? []).filter((id) => {
            const dep = batch.tasks[id];
            return dep?.status === "failed" || (dep?.status === "completed" &&
              (dep.result?.status !== "completed" || (dep.type === "page-gen" && dep.result.artifacts.updatedNodeIds.length === 0)));
          });
          if (!failed.length) continue;
          const report = `前置任务 ${failed.join("、")} 失败或未交付，本任务未执行。`;
          batch.tasks[task.id] = { ...task, status: "failed", completedAt: new Date().toISOString(),
            ...(task.handoff ? { handoff: { ...task.handoff, state: "failed", reason: report } } : {}),
            result: { status: "failed", report, artifacts: { updatedNodeIds: [], files: [] }, metrics: { steps: 0, durationMs: 0 } } };
          blocked.push({ id: task.id, report, taskType: task.type, parentId: task.parentId, label: task.spec.description });
        }
        if (blocked.length) await taskService.writeBatch(toolCtx.userId, batch);
        return blocked;
      });
      if (blockedTasks.length) {
        for (const blocked of blockedTasks) onProgress?.({ type: "subtask_end", taskId: blocked.id, status: "failed", reportSummary: blocked.report,
          taskType: blocked.taskType, parentId: blocked.parentId, label: blocked.label });
        continue;
      }
      // 暂时无法唤醒（如会话忙）时，保留落盘截止时间并在不持锁的情况下等待。
      const waitingBatch = await taskService.readBatch(toolCtx.userId, toolCtx.batchId);
      const waiting = toolCtx.executeMainAgent && Object.values(waitingBatch.tasks).find(t =>
        t.type === "main-agent" && t.status === "suspended" && t.handoff?.state === "retry_wait" &&
        t.handoff.attemptId && t.handoff.nextAttemptAt && Number.isFinite(Date.parse(t.handoff.nextAttemptAt)),
      );
      if (waiting && waiting.handoff?.attemptId && waiting.handoff.nextAttemptAt && !ctrl.signal.aborted) {
        const delay = Math.max(0, Math.min(30000, Date.parse(waiting.handoff.nextAttemptAt) - Date.now()));
        if (delay > 0) await new Promise<void>((resolve) => {
          const done = (): void => { clearTimeout(timer); ctrl.signal.removeEventListener("abort", done); resolve(); };
          const timer = setTimeout(done, delay);
          ctrl.signal.addEventListener("abort", done, { once: true });
          if (ctrl.signal.aborted) done();
        });
        if (ctrl.signal.aborted) break;
        if (Date.parse(waiting.handoff.nextAttemptAt) > Date.now()) continue;
        if (await requeueMainAgentTask(taskService, toolCtx.userId, toolCtx.batchId, waiting.id, waiting.handoff.attemptId)) continue;
      }
      // 既无 ready pending 也无 inflight → 真没任务了。
      // 空转告警（batch-36536）：若仍有 pending 被 dependsOn 阻塞，这不是"完成"，
      // 记 warn，否则上层 resume 日志"恢复完成"误导排查。
      warnIfBlocked("blocked");
      break;
    }
    // 取到 ready pending，重置 stall 计数。
    stallRounds = 0;

    const pendingTask = taken;
    if (pendingTask.type === "main-agent") {
      const claim = await claimMainAgentTask(taskService, toolCtx.userId, toolCtx.batchId, pendingTask.id);
      if (!claim || !toolCtx.executeMainAgent) continue;
      const executeMainAgent = toolCtx.executeMainAgent;
      mainAgentInFlight = true;
      onProgress?.({ type: "subtask_start", taskId: pendingTask.id, taskType: pendingTask.type, parentId: pendingTask.parentId, label: pendingTask.spec.description });
      const p = (async () => {
        try {
          const result = await semaphore.runExclusive(() => executeMainAgent({ task: claim.task, attemptId: claim.attemptId, signal: ctrl.signal }));
          if (result.status === "completed") {
            const completed = await finishMainAgentTask(taskService, toolCtx.userId, toolCtx.batchId, pendingTask.id, claim.attemptId, result.report);
            if (completed) onProgress?.({ type: "subtask_end", taskId: pendingTask.id, status: "completed", reportSummary: result.report.slice(0, 200) });
          } else if (result.status === "retry_wait" && claim.task.attempt < 5) {
            const base = Math.max(1, toolCtx.mainAgentRetryDelayMs ?? 2000);
            const delayMs = Math.min(30000, base * 2 ** (claim.task.attempt - 1));
            const next = new Date(Date.now() + delayMs).toISOString();
            await suspendMainAgentTask(taskService, toolCtx.userId, toolCtx.batchId, pendingTask.id, claim.attemptId, "retry_wait", result.report, next);
          } else {
            const state = result.status === "retry_wait" ? "needs_user" : result.status;
            await suspendMainAgentTask(taskService, toolCtx.userId, toolCtx.batchId, pendingTask.id, claim.attemptId, state, result.report, undefined,
              result.status === "needs_user" ? result.confirmation : undefined);
          }
        } catch (err) {
          await suspendMainAgentTask(taskService, toolCtx.userId, toolCtx.batchId, pendingTask.id, claim.attemptId, "uncertain", `交接执行异常：${err instanceof Error ? err.message : String(err)}`);
        } finally {
          mainAgentInFlight = false;
        }
      })();
      inflight.push(p);
      continue;
    }
    // 自依赖边自救告警（batch-36536 存量批次）：自边在取任务时被视为满足，
    // 此处记一笔，说明任务带着被忽略的自边派发（写入侧新批次已无自边）。
    if ((pendingTask.spec.dependsOn ?? []).includes(pendingTask.id)) {
      logWarn("orchestrator: 自依赖边已忽略，任务照常派发（存量批次自救）", {
        userId: toolCtx.userId, batchId: toolCtx.batchId, taskId: pendingTask.id,
      });
      await olog({
        event: "self_dependency_ignored",
        batch_id: toolCtx.batchId,
        task_id: pendingTask.id,
      });
    }
    // S11：subtask_start —— mark running 后立即通知前端该任务开始
    onProgress?.({
      type: "subtask_start",
      taskId: pendingTask.id,
      taskType: pendingTask.type,
      parentId: pendingTask.parentId,
      label: pendingTask.spec.description,
    });
    await olog({
      event: "subtask_dispatch",
      task_id: pendingTask.id,
      type: pendingTask.type,
    });

    // 并发派发：不 await，存入 inflight。Semaphore(N) 限同时跑的子 agent 数。
    const p = (async () => {
      let result: SubAgentRunResult;
      try {
        result = await semaphore.runExclusive(() => dispatchSubAgent(pendingTask, toolCtx));
      } catch (err) {
        // 派发异常兜底标 failed
        result = {
          status: "failed",
          report: `子任务派发异常: ${err instanceof Error ? err.message : String(err)}`,
          artifacts: { updatedNodeIds: [], files: [] },
          metrics: { steps: 0, durationMs: 0 },
        };
      }

      // 临界区 2：写回结果（串行，防丢更新）
      const completedAt = new Date().toISOString();
      await taskService.withBatchWrite(toolCtx.userId, toolCtx.batchId, async () => {
        const batch = await taskService.readBatch(toolCtx.userId, toolCtx.batchId);
        const cur = batch.tasks[pendingTask.id];
        // I5（V4a 实证）：任务已终态（cancel 先落 failed 等）→ 迟到写回不得覆盖，保持现场。
        // rerun 只回 pending（非终态），不受此分支影响。
        if (cur && (cur.status === "completed" || cur.status === "failed")) {
          logWarn("orchestrator: 迟到写回跳过（任务已终态，保持现场）", {
            batchId: toolCtx.batchId,
            taskId: pendingTask.id,
            keptStatus: cur.status,
            droppedStatus: result.status,
          });
          result = {
            status: cur.status,
            report: cur.result?.report ?? result.report,
            artifacts: cur.result?.artifacts ?? result.artifacts,
            metrics: cur.result?.metrics ?? result.metrics,
          };
          return;
        }
        batch.tasks[pendingTask.id] = {
          ...batch.tasks[pendingTask.id],
          status: result.status === "failed" ? "failed" : "completed",
          result: toTaskResult(result),
          completedAt,
        };
        await taskService.writeBatch(toolCtx.userId, batch);
      });
      const endStatus: "completed" | "failed" = result.status === "failed" ? "failed" : "completed";

      // ---- 视觉审核（S4.2）----
      // 挂在 writeBatch **之后**：此时页面最终内容已落盘，审核的才是用户将看到的东西。
      // 三态显式区分（§17.8.7）：**审核失败绝不改批次终态**——页面既然生成成功，
      // 就不能因为"没截到图/模型没视觉"把任务标成 failed（那会进用户可见失败清单、
      // 消耗 retry_task 预算，根因若是"模型没视觉"还会让 planner 无限重试）。
      if (toolCtx.visualReview !== undefined && endStatus === "completed") {
        const nodeIds = result.artifacts?.updatedNodeIds ?? [];
        const reviewTexts: string[] = [];
        for (const nodeId of new Set(nodeIds)) {
          try {
            const text = await toolCtx.visualReview({
              nodeId,
              taskId: pendingTask.id,
              ...(ctrl.signal ? { signal: ctrl.signal } : {}),
            });
            if (text.length > 0) reviewTexts.push(text);
            await olog({
              event: "visual_review_done",
              task_id: pendingTask.id,
              node_id: nodeId,
              chars: text.length,
            });
          } catch (err) {
            // 非关键路径：留痕即可。**取消要如实标注**，别把"用户中止"记成"错误"。
            const aborted = ctrl.signal.aborted || (err instanceof Error && err.name === "AbortError");
            await olog({
              event: "visual_review_error",
              task_id: pendingTask.id,
              node_id: nodeId,
              aborted,
              err: err instanceof Error ? err.message : String(err),
            });
          }
        }
        // ⚠️ 审核结论**必须进任务报告**，否则用户与 planner 都看不到——
        // 只写 trace 里的字符数等于没产出（审查发现的高危项）。
        if (reviewTexts.length > 0) {
          result = { ...result, report: `${result.report}\n\n${reviewTexts.join("\n\n")}` };
          // 另起一次写（**不复用**上面那次）：审核可能跑几分钟，持着批次写锁跑完
          // 会把整个批次的落盘都堵住。
          await taskService.withBatchWrite(toolCtx.userId, toolCtx.batchId, async () => {
            const b = await taskService.readBatch(toolCtx.userId, toolCtx.batchId);
            const cur = b.tasks[pendingTask.id];
            // 审核期间任务可能已被取消/终态改写 → 不覆盖现场（与上面 late-write 同策略）
            if (cur && (cur.status === "completed" || cur.status === "failed")) {
              b.tasks[pendingTask.id] = { ...cur, result: toTaskResult(result) };
              await taskService.writeBatch(toolCtx.userId, b);
            }
          });
        }
      }

      // S11：subtask_end —— 结果落盘后通知前端该任务结束 + 报告摘要
      onProgress?.({
        type: "subtask_end",
        taskId: pendingTask.id,
        status: endStatus,
        reportSummary: result.report.slice(0, 200),
      });
      await olog({
        event: "subtask_complete",
        task_id: pendingTask.id,
        status: endStatus,
      });
    })();
    inflight.push(p);
  }

  // 等所有并发子任务完成
  await Promise.all(inflight);
}

/** 判断是否所有顶层子任务（root 的直接子节点）都 completed/failed */
function allTopLevelDone(batch: TaskBatch): boolean {
  const root = batch.tasks[batch.rootTaskId];
  if (!root || root.childIds.length === 0) return false;
  return root.childIds.every(cid => {
    const t = batch.tasks[cid];
    return t && (t.status === "completed" || t.status === "failed");
  });
}

/** B1 建批次上提：同步落盘 planning 批次并返 batchId，调用方凭 id 后台起 run。 */
export interface CreateBatchRecordArgs {
  readonly userId: string;
  readonly dataDir: string;
  readonly userRequest: string;
  readonly parentSessionId: string;
  readonly concurrency?: number;
  /**
   * V1：调用方已有 traceId（Skill turn 透传）时沿用——batchId 由 traceId 派生，
   * 空串/空白回退生成（与 runOrchestrator 的 traceId 语义一致）。
   */
  readonly traceId?: string;
  /** S9 B1 Skill 快照（冻结本；缺席即无快照，下游 fail-open）。 */
  readonly skillSnapshot?: import("@knowledge-world/shared").SkillSnapshot;
}

export async function createBatchRecord(args: CreateBatchRecordArgs): Promise<{ batchId: string; traceId: string }> {
  if (args.userRequest.trim().length === 0) {
    throw new Error("orchestrator: createBatchRecord 要求 userRequest 非空");
  }
  // 参数层守卫：concurrency 是松类型 number（NaN/小数/非正数可传入），TaskBatchSchema
  // 只收正整数。工具层另有 1~8 的 UX 上限，这里只保证 schema 合法，错误带 orchestrator 前缀。
  if (args.concurrency !== undefined && (!Number.isInteger(args.concurrency) || args.concurrency <= 0)) {
    throw new Error(`orchestrator: createBatchRecord concurrency 须为正整数（收到 ${String(args.concurrency)}）`);
  }
  const traceId = args.traceId?.trim() ? args.traceId : generateTraceId();
  const batchId = `batch-${traceId.slice(-12)}`;
  const taskService = new TaskBatchService(args.dataDir);
  // B-fix W12：收进锁（新建文件无 RMW 竞争，统一入口防 batchId 碰撞复用）。
  // 碰撞 guard：锁内先探存在，已存在则拒写（防 traceId 片碰撞静默覆盖终态，I5）。
  await taskService.withBatchWrite(args.userId, batchId, async () => {
    let exists = false;
    try {
      await taskService.readBatch(args.userId, batchId);
      exists = true;
    } catch {
      exists = false;
    }
    if (exists) throw new Error(`orchestrator: batchId 碰撞 ${batchId} 已存在，拒绝覆盖`);
    await taskService.writeBatch(
      args.userId,
      createInitialBatch(
        { userRequest: args.userRequest, parentSessionId: args.parentSessionId, concurrency: args.concurrency },
        batchId,
        traceId,
        args.skillSnapshot,
      ),
    );
  });
  return { batchId, traceId };
}

/** 跑完一个 Orchestrator 批次 */
export async function runOrchestrator(input: OrchestratorInput): Promise<OrchestratorResult> {
  const startTime = Date.now();
  const taskService = new TaskBatchService(input.dataDir);
  const isResume = !!input.resumeFrom;
  if (isResume && input.startFromBatchId) {
    throw new Error("orchestrator: resumeFrom 与 startFromBatchId 互斥，不可同时传");
  }
  // 空串/空白 traceId 视为未传（Debug 按 batch.traceId 查空串报 400，故回退生成）。
  const traceId = input.traceId?.trim() ? input.traceId : generateTraceId();
  const batchId = input.startFromBatchId ?? input.resumeFrom?.batchId ?? `batch-${traceId.slice(-12)}`;
  const parentSpan = rootSpan(traceId, batchId);
  // M7-T1：编排自身行进主 agent 文件（parentSessionId 为空如 resume 单测时走 legacy）
  const olog = (record: Record<string, unknown>): Promise<void> =>
    appendTraceLog(input.dataDir, input.userId, traceId, record,
      input.parentSessionId ? { agentId: input.parentSessionId, kind: "main", sessionId: input.parentSessionId } : undefined);

  // 父 LLM model
  const model = input.plannerModelOverride ?? createModel(input.llmConfig);

  // 初始 TaskBatch：resume 模式读已存在 batch（不覆盖），新建模式 createInitialBatch
  if (isResume) {
    // resume：scanForResume 已把 running/suspended→interrupted。这里把**真正子任务**
    // （parentId !== null，非 root 占位）的 interrupted 节点标回 pending（attempt+1），
    // 让 dispatchPendingTasks 能 find(pending) pick 它们。
    // root 占位（parentId=null）不重派——它是编排占位不是可执行子任务，
    // 中断时跟着标 interrupted 留着即可，allTopLevelDone 看 root.childIds 不看 root.status。
    // 设计文档 §6.3：resume 不重新规划，任务树已持久化，直接接着派。
    await taskService.withBatchWrite(input.userId, batchId, async () => {
      const batch = await taskService.readBatch(input.userId, batchId);
      // B2：终态批次拒绝 resume（scanForResume 已跳过 failed/completed，直接 resumeFrom
      // 终态 batchId 是误用；不拒绝会把 failed→running 复活，cancel 的批次也会复活）。
      if (batch.status === "completed" || batch.status === "failed") {
        throw new Error(`orchestrator: 批次 ${batchId} 已终态（status=${batch.status}），拒绝 resume；失败重跑请走 rerun/batch-control 通道`);
      }
      let dirty = false;
      for (const [taskId, task] of Object.entries(batch.tasks)) {
        if (task.status === "interrupted" && task.parentId !== null) {
          batch.tasks[taskId] = {
            ...task,
            status: "pending",
            attempt: task.attempt + 1,
          };
          dirty = true;
        }
      }
      if (dirty) {
        batch.status = "running";
        await taskService.writeBatch(input.userId, batch);
      }
    });
  } else if (input.startFromBatchId) {
    // B1：预建批次已落盘，校验存在且为 planning 后直接进 planning（不覆盖、不重建）。
    // 缺失 readBatch 抛错（不起孤儿 run）；终态拒绝重跑（防重跑已结算批次）。
    // 非 planning 非终态（running/reviewing/interrupted）也拒绝：这类批次已有任务树，
    // 重进 planning 会盲目追加规格（planner 看不到现存任务），中断续跑请走 resumeFrom。
    // batch 层 suspended 不存在（仅任务层状态），interrupted 归续跑语义，故用 planning 白名单。
    const precreated = await taskService.readBatch(input.userId, batchId);
    if (precreated.status === "completed" || precreated.status === "failed") {
      throw new Error(`orchestrator: 批次 ${batchId} 已终态（status=${precreated.status}），拒绝重跑`);
    }
    if (precreated.status !== "planning") {
      throw new Error(`orchestrator: 批次 ${batchId} 非 planning（status=${precreated.status}），拒绝重跑；中断续跑请用 resumeFrom`);
    }
  } else {
    // 新建批次（planning 状态）。B-fix 一致性：与 W12 同入口收进锁 + 碰撞 guard，
    // 防 fresh batchId 极小概率碰撞静默覆盖既有终态（裸 writeBatch 无此保护）。
    const initialBatch = createInitialBatch(input, batchId, traceId);
    await taskService.withBatchWrite(input.userId, batchId, async () => {
      let exists = false;
      try {
        await taskService.readBatch(input.userId, batchId);
        exists = true;
      } catch {
        exists = false;
      }
      if (exists) throw new Error(`orchestrator: batchId 碰撞 ${batchId} 已存在，拒绝覆盖`);
      await taskService.writeBatch(input.userId, initialBatch);
    });
  }

  // S12b：创建批次控制句柄并注册到进程内 Map，供 debug 控制端点
  // （pause/resume/step）按 batchId 拿到同一实例。runSpan 回调内 finally 删除防泄漏。
  const control = createBatchControl(batchId);
  // V4-abort：调用方取消（turn 中断/客户端断开）与 cancelBatchJob 走同一 controller：
  // 前者链接进来，后者调 control.abort()。run 内所有派发/planner turn/子 agent 共用
  // control.signal（见 buildToolCtx + 各 runPlannerTurn 调用点）。
  if (input.abortSignal?.aborted) {
    control.abort();
  } else {
    input.abortSignal?.addEventListener("abort", () => control.abort(), { once: true });
  }

  return runSpan(parentSpan, async () => {
    await olog({
      event: "orchestrator_start",
      batch_id: batchId,
      user_request: input.userRequest,
    });

    const toolCtx = buildToolCtx(input, batchId, traceId, model, control.signal);

    try {
      // ---- Phase 1: planning ----
      // resume 模式跳过 planning（任务树已持久化，设计文档 §6.3：不重新规划），
      // 直接进 Phase 2 派发 interrupted→pending 的节点 + 原本 pending 的节点。
      let planResult: PlannerTurnResult;
      const prebuildSidecarPath = path.join(input.dataDir, input.userId, "tasks", `${batchId}.prebuild.json`);
      const isPhysicsPrebuild = input.prebuildMaterialize && await fse.pathExists(prebuildSidecarPath)
        ? Boolean((await fse.readJson(prebuildSidecarPath) as { physics_deep_teaching?: boolean }).physics_deep_teaching)
        : false;
      if (isResume || isPhysicsPrebuild) {
        planResult = { text: "(resume: 跳过 planning)", stepCount: 0, durationMs: 0, dispatchTriggered: true, finalizeTriggered: false };
      } else {
        planResult = await runPlannerTurn(
          "plan",
          toolCtx,
          model,
          parentSpan,
          buildPlanUserPrompt(input.userRequest, input.conversationHistory ?? []),
          {
            abortSignal: control.signal,
            // S12：分类器任务描述传原始请求（不带 100KB 对话历史）。
            taskDescription: input.userRequest,
            existingRootIds: await readExistingRootIds(input.dataDir, input.userId),
            // E-plumbing：选中父可信透传进 planner prompt（无则旧路）。
            ...(input.parentNodeId ? { parentNodeId: input.parentNodeId } : {}),
            // V1 实证：spec 数随页数涨（7 spec + 纠错轮即超 10 步），plan 预算按量给；
            // 线上事故 batch-27116_124xww：15 页 + 9 次拒绝重试 ≈ 26 步撞 20 步顶，零交付；
            // P0-a：plan turn 放到 100。stopWhen 提前收敛，用不完不烧 token。review 保持 20 步。
            maxSteps: 100,
          },
        );
      }

      // ---- Phase 1.5: B7 二期 planning 后二次改写（prebuild intent）----
      // 有值 ⇒ 按 plan 快照重建任务树（taskId==nodeId）+ 写 sidecar，再进 Phase 2。
      // planner 本轮产物仅计数审计，不参与改写（C-S3：planner 写不出 slots）。
      // sidecar 已非空（预置批次/重启）或 plan 挂载不符 ⇒ 跳过（幂等，不覆盖）。
      // 位置必须在派发检查之前：planner 零产出时改写装入 snapshot pending，P0-b 降级照常派发。
      if (input.prebuildMaterialize) {
        if (isPhysicsPrebuild) {
          await preparePhysicsOutlines({
            dataDir: input.dataDir, userId: input.userId, batchId,
            model: input.subAgentModelOverride ?? model,
            sessionId: input.parentSessionId, signal: control.signal,
          });
        }
        const mat = await materializePrebuildAfterPlanning(
          {
            dataDir: input.dataDir,
            userId: input.userId,
            plans: new LearningPlanService(new MapService(input.dataDir)),
            mapService: new MapService(input.dataDir),
            taskService,
          },
          {
            batchId,
            planId: input.prebuildMaterialize.planId,
            scope: input.prebuildMaterialize.scope,
            ...(input.prebuildMaterialize.slugs ? { slugs: input.prebuildMaterialize.slugs } : {}),
            ...(input.prebuildMaterialize.selectedNodeId !== undefined
              && input.prebuildMaterialize.selectedNodeId !== null
              ? { selectedNodeId: input.prebuildMaterialize.selectedNodeId }
              : {}),
          },
        );
        await olog({
          event: "prebuild_materialized",
          batch_id: batchId,
          replaced: mat.replaced,
          reason: mat.reason,
          planner_tasks: mat.plannerTaskCount,
          snapshot_tasks: mat.taskCount,
        });
      }

      // ---- Phase 2: running（dispatch_pending 触发后串行派发）----
      // Bug 修复：planner turn 跑完但没调 dispatch_pending = planning 失效（空规划/LLM 没派发）。
      // 非 resume 模式下，planner 必须 dispatch，否则批次无子任务可跑，不应走正常流程发
      // batch_done status=planning（会让 batch.status 停在 planning 假死）。抛错让 catch 块标 failed。
      // P0-b 降级派发（线上 batch-27116_124xww：15 页 + 9 次拒绝重试 ≈ 26 步撞步数顶，
      // dispatch_pending 从未触发，10 个已写好的 pending 被整批丢弃 → 零交付）：
      // 未触发但任务树已有 pending 子任务 → 强制派发（部分交付），trace 记 plan_dispatch_fallback；
      // 零任务才判死（真空规划，无东西可派）。
      let dispatched = planResult.dispatchTriggered;
      if (!dispatched && !isResume) {
        const preBatch = await taskService.readBatch(input.userId, batchId);
        const pendingIds = Object.values(preBatch.tasks)
          .filter((t) => t.id !== preBatch.rootTaskId && t.status === "pending")
          .map((t) => t.id);
        if (pendingIds.length > 0) {
          logWarn("orchestrator: P0-b plan turn 未调 dispatch_pending 但有 pending 子任务，强制派发（降级）", {
            userId: input.userId, batchId, pending: pendingIds.length,
            pendingIds: pendingIds.slice(0, 20), planSteps: planResult.stepCount,
          });
          await olog({
            event: "plan_dispatch_fallback",
            batch_id: batchId,
            pending_tasks: pendingIds,
            plan_steps: planResult.stepCount,
          });
          dispatched = true;
        } else {
          throw new Error(
            `planner turn 未触发 dispatch_pending（planning 失败：LLM 未派发任何子任务）。` +
            `planner text: ${planResult.text.slice(0, 200)}`,
          );
        }
      }
      if (dispatched) {
        // S11：batch_start —— planning 完成（或 resume 跳过 planning）后、首次派发前
        // 通知前端批次开始。此时 root.childIds 已有 planning 写入的子任务（resume 模式
        // 下任务树本就持久化），taskCount = root 直接子节点数。
        const startBatch = await taskService.readBatch(input.userId, batchId);
        const root = startBatch.tasks[startBatch.rootTaskId];
        input.onProgress?.({
          type: "batch_start",
          batchId,
          rootRequest: input.userRequest,
          taskCount: root?.childIds.length ?? 0,
          concurrency: startBatch.concurrency,
        });
        // M8 S-N1b M1 planned：与 batch_start 相邻挂点（各 1 行）。
        input.onMilestone?.({ batchId, milestone: "planned" });
        await dispatchPendingTasks(toolCtx, taskService, traceId, input.onProgress, control);
      }

      // ---- Phase 3: reviewing ----
      // B2：进 reviewing 必须 CAS（临界区内重读+条件+写）：cancel/abort 随时可能把批次
      // 标 failed，非原子 check-then-write 会把 failed 翻回 reviewing 再 finalize 复活。
      // 只允许 running/reviewing→reviewing（后者兼容 review 中崩溃重启的 resume 重进）；
      // completed/failed/planning/interrupted 一律不进。
      let batch = await taskService.readBatch(input.userId, batchId);
      const enteredReview = await taskService.withBatchWrite(input.userId, batchId, async () => {
        const fresh = await taskService.readBatch(input.userId, batchId);
        if (!allTopLevelDone(fresh)) return false;
        if (fresh.status !== "running" && fresh.status !== "reviewing") return false;
        fresh.status = "reviewing";
        await taskService.writeBatch(input.userId, fresh);
        return true;
      });
      if (enteredReview) {
        batch = await taskService.readBatch(input.userId, batchId);
        // S11：batch_review —— 进入审核阶段通知前端
        input.onProgress?.({ type: "batch_review", batchId, phase: "reviewing" });

        // 收集各子任务报告给父 LLM 审核（V1：附交付节点计数，review 铁律卡零交付 accept；
        // artifacts.files 恒为空是子 agent 上报口径，不列出以免误导 reviewer）
        const reportsSummary = Object.values(batch.tasks)
          .filter(t => t.id !== batch.rootTaskId && t.result)
          .map(t => {
            const a = t.result!.artifacts;
            return `## 子任务 ${t.id}（${t.type}，status=${t.status}，交付节点 ${a.updatedNodeIds.length} 个）\n${t.result!.report}`;
          })
          .join("\n\n");

        const reviewResult = await runPlannerTurn(
          "review",
          toolCtx,
          model,
          parentSpan,
          `所有子任务已完成，请审核：\n\n${reportsSummary}\n\n请用 read_subtask_result 细看，全部通过后用 finalize_batch 结束批次。`,
          // R3-V1-R4：review 要读完全部报告 + 决策，10 步不够（14 任务光读报告就超）。
          // 同 plan 提到 20（stopWhen 提前收敛，用不完不烧）。
          { abortSignal: control.signal, maxSteps: 20 },
        );
        // M8 S-N1b M2 reviewing：每次 review turn 返回后（首轮 + 下方 retry 循环内各 1 处）。
        input.onMilestone?.({ batchId, milestone: "reviewing" });

        // 若 finalize 未触发，再循环派发（retry/replan 产生的新 pending）
        let safety = 0;
        // eslint-disable-next-line no-constant-condition
        while (safety < 5) {
          safety++;
          batch = await taskService.readBatch(input.userId, batchId);
          if (batch.status === "completed" || batch.status === "failed") break;
          const hasPending = Object.values(batch.tasks).some(t => t.status === "pending");
          if (hasPending) {
            await dispatchPendingTasks(toolCtx, taskService, traceId, input.onProgress, control);
            // 再次 review（B2：cancel 可能中途标 failed，只认 reviewing/running 才翻；
            // running 要认：retry 派发 taken 会把 reviewing 翻成 running，不认 running
            // 则重审永远进不去、批次卡 running。failed/completed 已在循环顶 break，不会到这）。
            // B-fix W13：收进锁（与 W3 同条件，防与 cancel/终态翻转交错）。
            batch = await taskService.readBatch(input.userId, batchId);
            if (allTopLevelDone(batch) && (batch.status === "reviewing" || batch.status === "running")) {
              await taskService.withBatchWrite(input.userId, batchId, async () => {
                const fresh = await taskService.readBatch(input.userId, batchId);
                if (!allTopLevelDone(fresh)) return;
                if (fresh.status !== "reviewing" && fresh.status !== "running") return;
                fresh.status = "reviewing";
                await taskService.writeBatch(input.userId, fresh);
              });
              batch = await taskService.readBatch(input.userId, batchId);
              const retryReports = Object.values(batch.tasks)
                .filter(t => t.id !== batch.rootTaskId && t.result)
                .map(t => {
                  const a = t.result!.artifacts;
                  return `## 子任务 ${t.id}（status=${t.status}，交付节点 ${a.updatedNodeIds.length} 个）\n${t.result!.report}`;
                })
                .join("\n\n");
              await runPlannerTurn(
                "review",
                toolCtx,
                model,
                parentSpan,
                `重新审核：\n\n${retryReports}\n\n请用 finalize_batch 结束或继续 retry。`,
                { abortSignal: control.signal, maxSteps: 20 },
              );
              // M8 S-N1b M2 reviewing（retry 轮次）：内容去重阀在 reporter 侧。
              input.onMilestone?.({ batchId, milestone: "reviewing" });
            }
          } else {
            break;
          }
        }
      }

      // ---- Phase 4: completed ----
      batch = await taskService.readBatch(input.userId, batchId);
      // FB（R3-V1-R4 终态悬空）：review 耗尽（safety 上限/无 pending/步数顶格）仍未
      // finalize 时，不能把 reviewing/running 扔盘上不管（run 结束即永久悬空）。
      // 收敛规则（只进终态，不违反 I5）：顶层全终态 + 状态仍 reviewing/running →
      // 有 completed 则 completed-with-failures（失败清单口径，与 V3a/§4.7 一致），
      // 全灭则 failed。root 同步终态；trace 记 auto_settle 以区别 finalize。
      // 注意：finalize 成功过的批次此时已是 completed，不会走到这里。
      let autoSettled: { to: string; failed: string[] } | null = null;
      if (allTopLevelDone(batch) && (batch.status === "reviewing" || batch.status === "running")) {
        const topIds = batch.tasks[batch.rootTaskId]?.childIds ?? [];
        const failedIds = topIds.filter((cid) => batch.tasks[cid]?.status === "failed");
        const settledStatus = topIds.some((cid) => batch.tasks[cid]?.status === "completed")
          ? "completed"
          : "failed";
        let settled = false;
        await taskService.withBatchWrite(input.userId, batchId, async () => {
          const fresh = await taskService.readBatch(input.userId, batchId);
          if (!allTopLevelDone(fresh)) return;
          if (fresh.status !== "reviewing" && fresh.status !== "running") return;
          fresh.status = settledStatus as typeof fresh.status;
          const root = fresh.tasks[fresh.rootTaskId];
          if (root && root.status !== "completed" && root.status !== "failed") {
            root.status = settledStatus as typeof root.status;
          }
          await taskService.writeBatch(input.userId, fresh);
          settled = true;
        });
        batch = await taskService.readBatch(input.userId, batchId);
        if (settled) {
          autoSettled = { to: batch.status, failed: failedIds };
          await olog({
            event: "auto_settle",
            batch_id: batchId,
            from: "reviewing",
            to: batch.status,
            failed_tasks: failedIds,
          });
        }
      }
      const durationMs = Date.now() - startTime;
      const taskReports = Object.values(batch.tasks)
        .filter(t => t.id !== batch.rootTaskId && t.result)
        .map(t => `### ${t.id}（${t.type}）\n${t.result!.report}`)
        .join("\n\n");
      const report = autoSettled
        ? `批次自动收尾（review 未 finalize）：${autoSettled.to === "completed" ? "部分成功" : "全部失败"}，失败任务：${autoSettled.failed.length > 0 ? autoSettled.failed.join("、") : "无"}\n\n${taskReports}`
        : taskReports;

      // S11：batch_done —— 批次结束（completed/failed/interrupted）通知前端 + 总结
      const terminal = batch.status === "completed" || batch.status === "failed" || batch.status === "interrupted";
      const finalReport = report || (terminal ? "批次完成（无子任务报告）" : "批次尚未完成，等待处理或依赖就绪。");
      if (terminal) input.onProgress?.({ type: "batch_done", batchId, status: batch.status, summary: finalReport.slice(0, 500) });

      await olog({
        event: "orchestrator_end",
        batch_id: batchId,
        status: batch.status,
        durationMs,
      });

      return {
        batchId,
        status: batch.status,
        report: finalReport,
        tasks: batch.tasks,
        traceId,
        durationMs,
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      // 批次标 failed + root 标 failed（root 在 createInitialBatch 时标 running，
      // planner 失败后若不标 failed，前端钉顶面板仍显示"执行中"——批次假死的另一面）
      // B-fix W5：收进锁（与派发写回同队，防失败标记与残余写回交错丢更新）。
      // failedBatch 只在写成功后赋值：写失败时返回空 tasks（不谎称已落盘 failed），
      // 落盘错误记日志但不掩盖原错误（原错误进 report + trace）。
      let failedBatch: TaskBatch | undefined;
      try {
        await taskService.withBatchWrite(input.userId, batchId, async () => {
          const cur = await taskService.readBatch(input.userId, batchId);
          cur.status = "failed";
          const root = cur.tasks[cur.rootTaskId];
          if (root && root.status === "running") {
            root.status = "failed";
          }
          await taskService.writeBatch(input.userId, cur);
          failedBatch = cur;
        });
      } catch (writeErr) {
        logWarn("orchestrator: W5 标 failed 落盘失败（原错误已保留，failed 未落盘）", {
          userId: input.userId, batchId,
          err: writeErr instanceof Error ? writeErr.message : String(writeErr),
          origErr: errMsg,
        });
      }
      // S11：batch_done（失败）—— 通知前端批次以 failed 结束
      input.onProgress?.({
        type: "batch_done",
        batchId,
        status: "failed",
        summary: `批次失败: ${errMsg}`.slice(0, 500),
      });
      await olog({
        event: "orchestrator_end",
        batch_id: batchId,
        status: "failed",
        error: errMsg,
        durationMs: Date.now() - startTime,
      });
      return {
        batchId,
        status: "failed",
        // B-fix §7 错误转译：技术原文（JSON parser/路径/堆栈味）只进 trace，
        // 给用户/失败清单的是可读文案。技术细节由上 trace 保留，可排障。
        report: toUserBatchError(errMsg, batchId),
        tasks: failedBatch?.tasks ?? {},
        traceId,
        durationMs: Date.now() - startTime,
      };
    } finally {
      // S12b：批次结束（无论成功/失败/异常）清理控制句柄，防注册表泄漏。
      deleteBatchControl(batchId);
    }
  });
}
