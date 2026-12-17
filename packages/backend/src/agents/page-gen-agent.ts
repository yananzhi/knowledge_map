/**
 * page-gen-agent.ts — 单页生成子 agent 薄壳（S7d）。
 *
 * 保留对外 PageGenAgentInput/Result 签名，内部改调通用 SubAgentRunner（runSubAgent）。
 * spec 定义在 ./sub-agent/page-gen-spec.ts，顶部 import 触发 registerSubAgent 副作用。
 *
 * 薄壳职责（不进通用 runner 的 page-gen 特有逻辑）：
 * - 读 config 的 selfCheckMode（S7a 加的开关）传给 runtime
 * - 构造 SubAgentRunInput（runtime.selfCheckMode，htmlPath 由 spec.create_node 运行时填）
 * - 适配 SubAgentRunResult → PageGenAgentResult
 *
 * plan→create→edit→self_check 流程全在 page-gen-spec.ts + runner.ts 里，薄壳不参与。
 */

import type { LanguageModelV3 } from "@ai-sdk/provider";
import { DEFAULT_MAX_OUTPUT_TOKENS } from "../services/chat-service.js";
import { ConfigService } from "../services/config-service.js";
import { runSubAgent } from "./sub-agent/registry.js";
import type { SubAgentRunInput } from "./sub-agent/types.js";
import type { RawLogMeta } from "./tools/context.js";
import type { SubagentBreakdown } from "../services/debug/turn-registry.js";
import { sharedSettingsScopeFor } from "../services/knowledge-maps/paths.js";
import "./sub-agent/page-gen-spec.js"; // 触发 registerSubAgent(pageGenSpec) 副作用
// page-gen 开了 allowNesting 并用 dispatch_child 派 animation-gen，所以本壳必须一并
// 保证子 spec 已注册：注册是 import 副作用驱动的，此前只靠 orchestrator.ts 顺带 import
// 兜底——凡是"不走 orchestrator 直接跑 page-gen"的路径都会派出未注册子任务，
// 子任务 3ms 秒挂 "type \"animation-gen\" not registered" 并把批次记成失败。
// （真机 9 页批次里老 "review" 的同类事故见 dispatch-child-tool.ts 的注册表校验。）
import "./sub-agent/animation-gen-spec.js"; // 触发 registerSubAgent(animationGenSpec) 副作用

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PageGenAgentInput {
  readonly userId: string;
  readonly dataDir: string;
  /** 父节点 ID（新节点挂在这下面） */
  readonly parentId: string;
  /** 新节点 ID */
  readonly nodeId: string;
  /** 生成任务描述（如「生成分数介绍页」） */
  readonly task: string;
  readonly acceptanceCriteria?: readonly string[];
  /**
   * spec 声明的页面约束（`SubTaskSpec.inputs.constraints` 原样透传）。
   *
   * **必传，否则整条 spec 通道静默失效**（2026-10-05 真机事故）：
   * page-gen 的体裁与难度**只**从这里进入——
   *   · `node_type` 决定 create_node 落什么体裁，也决定要不要注入题页规范；
   *   · `difficulty` 决定注入「只出某一档」还是「页内四档梯度」段。
   * 漏传时 buildUserPrompt 落到 `page:intro（调用方未指定）`，
   * `buildQuizPageSection` 首行即 return "" —— 题页规范与难度段**整段消失**，
   * 页面退化成子 agent 自由发挥（实测：声明 page:quiz 的题页落成 page:intro + 6 道无分档题）。
   *
   * 调用方：Orchestrator 派发 page-gen 时必须传 `pendingTask.spec.inputs.constraints`。
   */
  readonly constraints?: Readonly<Record<string, unknown>>;
  readonly model: LanguageModelV3;
  readonly maxOutputTokens?: number;
  readonly abortSignal?: AbortSignal;
  readonly rawLog?: RawLogMeta;
  readonly llmConfigMeta?: {
    readonly protocol: string;
    readonly model: string;
    readonly baseUrl: string;
  };
  readonly onTiming?: (breakdown: SubagentBreakdown) => void;
  /** 覆盖 selfCheckMode（测试用，生产走 config） */
  readonly selfCheckModeOverride?: "off" | "auto" | "always";
  /**
   * 批次里的**真实任务 id**（Orchestrator 派发时传 `pendingTask.id`）。
   * 不传时回落到 `page-gen-${nodeId}`（非批次旧路径，无任务树，仅作 trace 身份）。
   *
   * 为什么必须传：`taskId` 是子 agent 的身份（trace span / agentId / dispatch_child
   * 的父指针来源）。旧实现硬编码 `page-gen-${nodeId}`，与批次里以 nodeId 为 id 的任务
   * 不一致，导致 dispatch_child 派出的孙任务 `parentId` 指向**不存在的任务**
   * （debug 页面显示为「悬挂」），且 computeDepth 上溯第一跳就断（嵌套深度恒为 0）。
   */
  readonly taskId?: string;
  /** 所属批次 ID（S9 dispatch_child 嵌套用）。Orchestrator 派发时透传 toolCtx.batchId。
   *  存在时 page-gen spec 注册 dispatch_child 工具，允许派 animation-gen 子任务。
   *  非 Orchestrator 调用（如旧路径直接 runPageGenAgent）可不传，无 dispatch_child。 */
  readonly batchId?: string;
  /** M7-T0：父 span（turn 根 / batch 根）。有则子 agent 挂 childSpan（谱系不断链）；
   *  缺省自建 rootSpan（老行为）。 */
  readonly parentTraceCtx?: import("./trace.js").TraceSpanContext;
  /** M7-T1：祖先会话 id（header session_id 用）。缺省未知（聚合期爬链补）。 */
  readonly sessionId?: string | null;
  /** M7-T1：派发者 agentId（header parent_agent_id 用）。缺省未知。 */
  readonly parentAgentId?: string | null;
}

export interface PageGenAgentResult {
  readonly success: boolean;
  readonly report: string;
  readonly durationMs: number;
  readonly tokenUsage?: {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
  };
  /** 生成的节点 ID（成功时） */
  readonly nodeId?: string;
}

// ---------------------------------------------------------------------------
// runPageGenAgent（薄壳）
// ---------------------------------------------------------------------------

export async function runPageGenAgent(input: PageGenAgentInput): Promise<PageGenAgentResult> {
  const {
    userId, dataDir, parentId, nodeId, task, acceptanceCriteria, constraints,
    model, abortSignal, rawLog, llmConfigMeta, onTiming, selfCheckModeOverride, batchId,
  } = input;
  // 身份：优先用批次真实任务 id（见 PageGenAgentInput.taskId 注释）；旧路径无批次时回落。
  const taskId = input.taskId ?? `page-gen-${nodeId}`;

  // 1. 读 selfCheckMode（测试 override 优先，否则走 config）
  let selfCheckMode: "off" | "auto" | "always" = selfCheckModeOverride ?? "auto";
  if (!selfCheckModeOverride) {
    try {
      const shared = sharedSettingsScopeFor(dataDir, userId);
      const configService = new ConfigService(shared.dataDir);
      const config = await configService.readConfig(shared.dirKey);
      selfCheckMode = config.content_gen?.self_check_mode ?? "auto";
    } catch {
      // config 读失败用默认 auto
    }
  }

  // 2. 构造 SubAgentRunInput（runtime.selfCheckMode 传给 spec，htmlPath 由 create_node 运行时填）
  //    taskId 用批次真实任务 id（F9）：dispatch_child 的父指针与嵌套深度上溯都依赖它。
  const subInput: SubAgentRunInput = {
    taskId,
    type: "page-gen",
    description: task,
    acceptanceCriteria,
    inputs: { parentId, nodeId, ...(constraints ? { constraints } : {}) },
    ctx: {
      userId, dataDir, nodeId,
      // M7-T0：父 span 透传 → runSubAgentLoop 建 childSpan（非孤儿）
      ...(input.parentTraceCtx ? { parentTraceCtx: input.parentTraceCtx } : {}),
      // M7-T1：会话归属透传 → header session_id/parent_agent_id
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.parentAgentId ? { parentAgentId: input.parentAgentId } : {}),
    },
    model,
    maxOutputTokens: input.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
    abortSignal,
    runtime: { selfCheckMode },
    rawLog,
    llmConfigMeta,
    onTiming,
    ...(batchId ? { batchId } : {}),
  };

  // 3. 跑通用循环
  const r = await runSubAgent(subInput);

  // 4. 适配返回
  return {
    success: r.status !== "failed",
    report: r.report,
    durationMs: r.metrics.durationMs,
    tokenUsage: r.metrics.tokens
      ? { inputTokens: r.metrics.tokens.inputTokens, outputTokens: r.metrics.tokens.outputTokens }
      : undefined,
    nodeId: r.status !== "failed" ? nodeId : undefined,
  };
}
