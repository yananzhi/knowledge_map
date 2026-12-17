/**
 * types.ts — Orchestrator + 编排工具类型定义（S6）。
 *
 * Orchestrator 是长程任务编排的确定性 backbone：驱动状态机
 * planning→running→reviewing→completed，在决策点（Plan/Review）唤醒父 LLM
 * （独立 planner turn，直接调 streamText，不复用 chatStream），父 LLM 用编排
 * 工具写规格/读报告，Orchestrator 串行派发 pending 子任务给 runSubAgent。
 *
 * S6 边界：串行派发（无并发池，S8）、不 resume（S10）、不嵌套（S9）、进度 SSE（S11）。
 */

import type { LanguageModelV3 } from "@ai-sdk/provider";
import type { TaskBatch, TaskNode, SubTaskSpec, BatchStatus } from "@knowledge-world/shared";
import type { LLMConfig } from "../../services/llm/llm.js";
import type { RawLogMeta } from "../tools/context.js";
import type { BatchProgressEvent } from "./progress-types.js";

export type MainAgentHandoffResult =
  | { readonly status: "completed"; readonly report: string }
  | { readonly status: "needs_user"; readonly report: string; readonly confirmation?: NonNullable<TaskNode["handoff"]>["confirmation"] }
  | { readonly status: "uncertain" | "retry_wait"; readonly report: string };

export type MainAgentExecutor = (input: {
  readonly task: TaskNode;
  readonly attemptId: string;
  readonly signal: AbortSignal;
}) => Promise<MainAgentHandoffResult>;

/** Orchestrator 入参 */
export interface OrchestratorInput {
  readonly executeMainAgent?: MainAgentExecutor;
  /** 测试可缩短暂时性唤醒失败的退避时间。 */
  readonly mainAgentRetryDelayMs?: number;
  readonly userId: string;
  readonly dataDir: string;
  /** 用户原始长程请求（如「生成 3 个数学页面」） */
  readonly userRequest: string;
  /**
   * 对话历史（学习场景上下文：planner turn 隔离，看不到会话历史，
   * 调用方把触发会话的消息全量（先不过滤）透传，planner 才能理解
   * 「学习计划」「摸底」等指代。可选，缺省即老行为。
   */
  readonly conversationHistory?: ReadonlyArray<{ readonly role: string; readonly content: string }>;
  /** 关联 chat session（TaskBatch.parentSessionId） */
  readonly parentSessionId: string;
  /** 已解析的父 LLM 配置（planner turn + 子 agent 都用它，S6 无 subagent_llm override） */
  readonly llmConfig: LLMConfig;
  /** 测试录制用：覆盖父 LLM model 实例（生产 undefined 走 createModel） */
  readonly plannerModelOverride?: LanguageModelV3;
  /** 测试录制用：覆盖子 agent model 实例 */
  readonly subAgentModelOverride?: LanguageModelV3;
  /** 录制/回放按任务隔离响应序列，避免并发子任务互相消费缓存。 */
  readonly subAgentModelOverrideForTask?: (taskId: string) => LanguageModelV3;
  readonly maxOutputTokens?: number;
  readonly abortSignal?: AbortSignal;
  /** raw-log 元数据（planner turn 写 raw-log 用） */
  readonly rawLog?: RawLogMeta;
  /**
   * 并发池大小（同时派发的子 agent 数）。S8 引入。
   * 默认走 TaskBatch schema 默认（2）；测试可显式覆盖（=1 即串行，等价 S6 行为）。
   * 注意：与全局 LLM 总闸（max_parallel_llm_calls）是两个独立限制——
   * 派发池限"同时跑的子 agent 数"，LLM 闸限"同时进行的 LLM HTTP 请求数"（防 429）。
   */
  readonly concurrency?: number;
  /**
   * Resume 模式（S10）：从已存在的中断批次续跑，而非新建批次。
   * 有值则跳过 createInitialBatch + Phase 1 planning——任务树已持久化，
   * scanForResume 已把 running/suspended→interrupted，resume 入口把
   * tasksToResume 的节点 attempt+1 + 标 pending，直接进 Phase 2 dispatchPendingTasks。
   * 设计文档 §6.3：resume 不依赖父 LLM 重新规划，任务树已持久化，直接接着派。
   */
  readonly resumeFrom?: { readonly batchId: string };
  /**
   * S5/D1：批量路径的视觉审核钩子（**由组合根注入**）。
   *
   * 子任务完成后（`writeBatch` 之后）逐节点调用，返回的报告文本会追加进
   * `result.report`。门禁（开关 / 动画开关 / 页面类型 / 能力门）全在实现方内部，
   * 且**任何一条拦截都发生在启浏览器之前**。
   *
   * 缺席 = 本批次不跑视觉审核（单测与未接线的调用方天然零开销）。
   * ⚠️ 审核失败**绝不改批次终态**：页面既然生成成功，就不该因审核基础设施失败而失败。
   */
  readonly visualReview?: (opts: {
    readonly nodeId: string;
    readonly taskId: string;
    readonly signal?: AbortSignal;
  }) => Promise<string>;
  /**
   * DEV prebuild 查看事故：调用方已分配 traceId（批次创建时）时复用，
   * 后台续跑事件落进同一 trace 文件，Debug 页按 batch.traceId 才找得到。
   * 缺省自动生成（原行为不变）。
   */
  readonly traceId?: string;
  /** M7-T0：调用方 turn 的根 span。有则 batch 根用 childSpan 挂下（谱系不断链）；
   *  缺省自建 rootSpan（老行为）。 */
  readonly parentTraceCtx?: import("../trace.js").TraceSpanContext;
  /**
   * B1 建批次上提：调用方已用 createBatchRecord 落盘 planning 批次，
   * runOrchestrator 校验为 planning 后直接进 planning（不覆盖、不重建）。
   * 与 resumeFrom 互斥（同时传抛错）；缺失/终态/非 planning 批次抛错，不起孤儿 run。
   */
  readonly startFromBatchId?: string;
  /**
   * 批次进度回调：在 5 个状态机挂点（batch_start/subtask_start/subtask_end/
   * batch_review/batch_done）同步调用，把 {@link BatchProgressEvent} 推给调用方。
   * Skill 路经 batch-job 工具消费（Phase6：旧 batchMode 直连 chat SSE 分支已删）。
   * 与 onDispatchPending/onFinalize 同模式（回调挂在 input 层，不在工具上下文）。
   * undefined 时（如 resume.ts fire-and-forget）不回调，不影响编排逻辑。
   */
  readonly onProgress?: (event: BatchProgressEvent) => void;
  /**
   * M8 S-N1b：里程碑通道（与 onProgress 分离——onProgress 绑本 Turn 的 SSE 写流，
   * Turn 结束流即关闭；里程碑必须活得比 Turn 长 ⇒ 独立通道）。
   * planned = 进入 running（batch_start 旁）；reviewing = 每次 review turn 返回后。
   * terminal 不走这里（走 S-N1 的 settle 路径，覆盖崩溃/重启）。
   * 缺席（旧调用方/prebuild）⇒ orchestrator 照常跑，无任何消息（`?.` 空安全）。
   */
  readonly onMilestone?: (m: { batchId: string; milestone: "planned" | "reviewing" }) => void;
  /**
   * E-plumbing：挂载父节点（用户选中，调用方保证已存在）→ plan turn prompt
   * 可信父节直接挂载。缺省走旧路（planner 按顶层/同批自定）。
   */
  readonly parentNodeId?: string;
  /**
   * B7 二期：planning 后二次改写（prebuild intent）。
   *
   * 有值 ⇒ Phase 1 planning 跑完后（resume 路径则在跳过 planning 后），按 plan 重建
   * 快照任务树（taskId==nodeId）+ 写 sidecar，再进 Phase 2 派发。planner 产物仅做
   * 审计对照（数量），任务树以快照为准（C-S3：planner 写不出 slots）。
   * sidecar 已非空（预置批次/重启）或 plan 挂载不符 ⇒ 跳过并告警，不覆盖。
   */
  readonly prebuildMaterialize?: {
    readonly planId: string;
    readonly scope: "full" | "first";
    readonly slugs?: Record<string, string>;
    readonly selectedNodeId?: string | null;
  };
}

/** Orchestrator 运行结果 */
export interface OrchestratorResult {
  readonly batchId: string;
  readonly status: BatchStatus;
  /** 最终批次报告（给用户看，不含 HTML） */
  readonly report: string;
  /** 任务树快照 */
  readonly tasks: TaskBatch["tasks"];
  readonly traceId: string;
  readonly durationMs: number;
}

/** planner turn 阶段（Plan/Review 决策点） */
export type PlannerPhase = "plan" | "review";

/** Review 阶段父 LLM 对单个子任务的决策 */
export type ReviewDecision =
  | { readonly action: "accept" }
  | { readonly action: "retry" }
  | { readonly action: "replan"; readonly newSpec: SubTaskSpec }
  | { readonly action: "delegate-review" };

/** 编排工具上下文（makeOrchestrationTools 用） */
export interface OrchestrationToolContext {
  readonly executeMainAgent?: MainAgentExecutor;
  readonly mainAgentRetryDelayMs?: number;
  readonly userId: string;
  readonly dataDir: string;
  readonly batchId: string;
  /** 父 LLM model（planner turn 内的工具 execute 用它派子 agent） */
  readonly model: LanguageModelV3;
  readonly llmConfig: LLMConfig;
  readonly llmConfigMeta: { readonly protocol: string; readonly model: string; readonly baseUrl: string };
  readonly subAgentModelOverride?: LanguageModelV3;
  readonly subAgentModelOverrideForTask?: (taskId: string) => LanguageModelV3;
  readonly maxOutputTokens?: number;
  readonly abortSignal?: AbortSignal;
  readonly rawLog?: RawLogMeta;
  /** 父 span（planner turn 的 childSpan 用） */
  readonly parentTraceCtx?: import("../trace.js").TraceSpanContext;
  /** M7-T1：祖先会话 id（= 批次 parentSessionId；agent 文件 header 与子 agent 归属用） */
  readonly sessionId?: string | null;
  /** dispatch_pending 触发后，Orchestrator 开始派发；工具通过此回调通知 Orchestrator */
  readonly onDispatchPending?: () => void;
  /** finalize_batch 触发后，批次结束 */
  readonly onFinalize?: () => void;
  /**
   * S4.2：子任务**完成后**的视觉审核钩子（可选）。
   *
   * 挂在"子任务写回 + `writeBatch` 之后"，因为那时页面的最终内容才落盘。
   *
   * ⚠️ 刻意**不挂** `prebuild-followup.ts`：那里是 void 的 fire-and-forget、
   * try/catch 后从不抛、且可能在批次终态之后才跑（§17.8.1）——
   * 挂上去会得到"审核结果无处可归 + 与批次终态竞态"。
   *
   * 实现方（组合根）负责全部门禁；返回的文本仅供报告，**不得**因此改批次终态。
   */
  readonly visualReview?: (opts: {
    readonly nodeId: string;
    readonly taskId: string;
    readonly signal?: AbortSignal;
  }) => Promise<string>;
}

/** 串行派发单个子任务的输入（Orchestrator 内部用） */
export interface DispatchInput {
  readonly task: TaskNode;
  readonly ctx: OrchestrationToolContext;
}
