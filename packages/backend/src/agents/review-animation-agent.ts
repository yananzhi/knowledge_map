/**
 * review-animation-agent.ts — Read-write sub-agent for reviewing and fixing HTML.
 *
 * S4 起改为薄壳：保留对外 ReviewAnimationAgentInput/Result 签名不变（html-tools.ts
 * 调用方零改动），内部改调通用 SubAgentRunner（runSubAgent）。spec 定义在
 * ./sub-agent/review-spec.ts，顶部 import 触发 registerSubAgent 副作用。
 *
 * 薄壳职责（不进通用 runner 的 review 特有逻辑）：
 * - 解析 HTML 文件路径（findPrimaryHtmlFile 兜底）
 * - 预算 htmlPath/nodeDir/reviewState 塞 runtime（spec.buildTools/resultParser 取）
 * - 适配 SubAgentRunResult → ReviewAnimationAgentResult（passed 从 report 文本算，
 *   editsApplied 从 runtime.reviewState 读）
 *
 * 方案C守卫、三参 system prompt、edit_html 工具、循环计时/raw-log/onTiming 全在
 * review-spec.ts + runner.ts 里，薄壳不再自己写循环。
 */

import type { LanguageModelV3 } from "@ai-sdk/provider";
import fse from "fs-extra";
import path from "node:path";
import { findPrimaryHtmlFile } from "../services/map-service.js";
import { DEFAULT_MAX_OUTPUT_TOKENS } from "../services/chat-service.js";
import { runSubAgent } from "./sub-agent/registry.js";
import type { SubAgentRunInput } from "./sub-agent/types.js";
import type { SubagentBreakdown } from "../services/debug/turn-registry.js";
import type { RawLogMeta } from "./tools/context.js";
import { type ReviewType } from "./sub-agent/review-spec.js";
import "./sub-agent/review-spec.js"; // 触发 registerSubAgent(reviewSpec) 副作用

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type { ReviewType } from "./sub-agent/review-spec.js";

export interface ReviewAnimationAgentInput {
  readonly userId: string;
  readonly dataDir: string;
  readonly nodeId: string;
  readonly filename?: string;
  readonly problem: string;
  readonly reviewType?: ReviewType;
  readonly model: LanguageModelV3;
  /** maxOutputTokens from user's LLM config (or default) — passed through so
   *  reasoning models have enough budget for thinking + text output. */
  readonly maxOutputTokens?: number;
  readonly abortSignal?: AbortSignal;
  /** Optional callback invoked once with the sub-agent's internal timing
   *  breakdown (LLM-wait vs internal-tool-execution, per step). The debug
   *  dashboard uses this to attribute a slow review call to either
   *  the LLM or the internal tools. */
  readonly onTiming?: (breakdown: SubagentBreakdown) => void;
  /** Raw-log metadata forwarded from the chat route. When undefined (mock/test
   *  scenarios), the sub-agent skips writing a raw-log entry. */
  readonly rawLog?: RawLogMeta;
  /** LLM connection metadata for the raw-log request section. Extracted from
   *  the parent's effectiveLlmConfig so the raw log records which
   *  protocol/model/baseUrl the sub-agent actually used. */
  readonly llmConfigMeta?: {
    readonly protocol: string;
    readonly model: string;
    readonly baseUrl: string;
  };
  /** M7-T0：父 span（turn 根 / batch 根）。有则子 agent 挂 childSpan（谱系不断链）；
   *  缺省自建 rootSpan（老行为）。 */
  readonly parentTraceCtx?: import("./trace.js").TraceSpanContext;
  /** M7-T1：祖先会话 id（header session_id 用）。缺省未知（聚合期爬链补）。 */
  readonly sessionId?: string | null;
  /** M7-T1：派发者 agentId（header parent_agent_id 用）。缺省未知。 */
  readonly parentAgentId?: string | null;
}

export interface ReviewAnimationAgentResult {
  readonly success: boolean;
  readonly passed: boolean;
  readonly report: string;
  readonly editsApplied: number;
  readonly durationMs: number;
  readonly tokenUsage?: {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
  };
}

// ---------------------------------------------------------------------------
// runReviewAnimationAgent（薄壳）
// ---------------------------------------------------------------------------

export async function runReviewAnimationAgent(
  input: ReviewAnimationAgentInput,
): Promise<ReviewAnimationAgentResult> {
  const {
    userId, dataDir, nodeId, filename, problem,
    reviewType = "full-page", model, abortSignal, rawLog, llmConfigMeta, onTiming,
  } = input;

  const nodeDir = path.join(dataDir, userId, "nodes", nodeId);

  // 1. 解析 HTML 文件路径（逻辑保留不变）
  let htmlFile = filename;
  if (!htmlFile) {
    const found = await findPrimaryHtmlFile(nodeDir, nodeId);
    if (!found) {
      return {
        success: false, passed: false,
        report: `节点「${nodeId}」没有HTML文件`,
        editsApplied: 0, durationMs: 0,
      };
    }
    htmlFile = found;
  }

  const htmlPath = path.join(nodeDir, htmlFile);
  if (!(await fse.pathExists(htmlPath))) {
    return {
      success: false, passed: false,
      report: `HTML文件「${htmlFile}」不存在`,
      editsApplied: 0, durationMs: 0,
    };
  }

  // 2. 构造 SubAgentRunInput（reviewType 经 constraints 传，htmlPath/nodeDir/reviewState 经 runtime 传）
  //    reviewState 是可变容器：edit_html execute 递增、薄壳结尾读
  const reviewState = { editsApplied: 0 };
  const subInput: SubAgentRunInput = {
    taskId: `review-${nodeId}`,
    type: "review",
    description: problem,
    inputs: {
      nodeId,
      filename: htmlFile,
      constraints: { reviewType },
    },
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
    runtime: { htmlPath, nodeDir, reviewState },
    rawLog,
    llmConfigMeta,
    onTiming,
  };

  // 3. 跑通用循环
  const r = await runSubAgent(subInput);

  // 4. 适配返回（passed 从 report 文本算——逐字同现状:545；editsApplied 从 runtime 容器读）
  return {
    success: r.status !== "failed",
    passed: r.report.includes("审核通过") && !r.report.includes("审核发现问题"),
    report: r.report,
    editsApplied: reviewState.editsApplied,
    durationMs: r.metrics.durationMs,
    tokenUsage: r.metrics.tokens
      ? {
          inputTokens: r.metrics.tokens.inputTokens,
          outputTokens: r.metrics.tokens.outputTokens,
        }
      : undefined,
  };
}
