/**
 * animation-gen-agent.ts — 动画生成子 agent 薄壳（S9a）。
 *
 * 保留对外 AnimationGenAgentInput/Result 签名，内部调通用 SubAgentRunner（runSubAgent）。
 * spec 定义在 ./sub-agent/animation-gen-spec.ts，顶部 import 触发 registerSubAgent 副作用。
 *
 * 薄壳职责（不进通用 runner 的 animation-gen 特有逻辑）：
 * - 读 config 的 selfCheckMode（S7a 开关）传给 runtime
 * - 从 inputs.filename + nodeId 拼 htmlPath（animation-gen 编辑已存在节点，不像 page-gen 靠 create_node 填）
 * - 构造 SubAgentRunInput（runtime.selfCheckMode + htmlPath）
 * - 适配 SubAgentRunResult → AnimationGenAgentResult
 *
 * read→edit→self_check 流程全在 animation-gen-spec.ts + runner.ts 里，薄壳不参与。
 */

import type { LanguageModelV3 } from "@ai-sdk/provider";
import path from "node:path";
import fse from "fs-extra";
import { DEFAULT_MAX_OUTPUT_TOKENS } from "../services/chat-service.js";
import { ConfigService } from "../services/config-service.js";
import { runSubAgent } from "./sub-agent/registry.js";
import type { SubAgentRunInput } from "./sub-agent/types.js";
import type { RawLogMeta } from "./tools/context.js";
import type { SubagentBreakdown } from "../services/debug/turn-registry.js";
import { sharedSettingsScopeFor } from "../services/knowledge-maps/paths.js";
import "./sub-agent/animation-gen-spec.js"; // 触发 registerSubAgent(animationGenSpec) 副作用

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AnimationGenAgentInput {
  readonly userId: string;
  readonly dataDir: string;
  /** 目标节点 ID（动画容器所在节点） */
  readonly nodeId: string;
  /** 目标 HTML 文件名（如 math-fraction-intro.html） */
  readonly htmlFilename: string;
  /** 动画任务描述（如「生成分数切饼动画」） */
  readonly task: string;
  readonly acceptanceCriteria?: readonly string[];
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
  /** 批次 ID（S9 dispatch_child 嵌套用；非嵌套场景可不传） */
  readonly batchId?: string;
  /** M7-T0：父 span（turn 根 / batch 根）。有则子 agent 挂 childSpan（谱系不断链）；
   *  缺省自建 rootSpan（老行为）。 */
  readonly parentTraceCtx?: import("./trace.js").TraceSpanContext;
  /** M7-T1：祖先会话 id（header session_id 用）。缺省未知（聚合期爬链补）。 */
  readonly sessionId?: string | null;
  /** M7-T1：派发者 agentId（header parent_agent_id 用）。缺省未知。 */
  readonly parentAgentId?: string | null;
}

export interface AnimationGenAgentResult {
  readonly success: boolean;
  readonly report: string;
  readonly durationMs: number;
  readonly tokenUsage?: {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
  };
}

// ---------------------------------------------------------------------------
// runAnimationGenAgent（薄壳）
// ---------------------------------------------------------------------------

export async function runAnimationGenAgent(input: AnimationGenAgentInput): Promise<AnimationGenAgentResult> {
  const {
    userId, dataDir, nodeId, htmlFilename, task, acceptanceCriteria,
    model, abortSignal, rawLog, llmConfigMeta, onTiming, selfCheckModeOverride, batchId,
  } = input;

  // 1. 拼 htmlPath（animation-gen 编辑已存在节点，文件应已存在）
  const htmlPath = path.join(dataDir, userId, "nodes", nodeId, htmlFilename);
  if (!(await fse.pathExists(htmlPath))) {
    return {
      success: false,
      report: `目标 HTML 文件不存在: ${htmlPath}`,
      durationMs: 0,
    };
  }

  // 2. 读 selfCheckMode（测试 override 优先，否则走 config）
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

  // 3. 构造 SubAgentRunInput（runtime.selfCheckMode + htmlPath 传给 spec）
  const subInput: SubAgentRunInput = {
    taskId: `animation-gen-${nodeId}`,
    type: "animation-gen",
    description: task,
    acceptanceCriteria,
    inputs: { nodeId, filename: htmlFilename },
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
    runtime: { selfCheckMode, htmlPath },
    rawLog,
    llmConfigMeta,
    onTiming,
    ...(batchId ? { batchId } : {}),
  };

  // 4. 跑通用循环
  const r = await runSubAgent(subInput);

  // 5. 适配返回
  return {
    success: r.status !== "failed",
    report: r.report,
    durationMs: r.metrics.durationMs,
    tokenUsage: r.metrics.tokens
      ? { inputTokens: r.metrics.tokens.inputTokens, outputTokens: r.metrics.tokens.outputTokens }
      : undefined,
  };
}
