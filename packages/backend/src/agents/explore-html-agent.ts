/**
 * explore-html-agent.ts — Read-only sub-agent for exploring node HTML.
 *
 * Inspired by Claude Code's Explore Agent. Runs in an isolated LLM context
 * with only search_html + read_html_range tools. Returns a text report
 * with line numbers and key identifiers for the parent agent to use.
 *
 * S3 起改为薄壳：保留对外 ExploreHtmlAgentInput/Result 签名不变（html-tools.ts
 * 调用方零改动），内部改调通用 SubAgentRunner（runSubAgent）。spec 定义在
 * ./sub-agent/explore-spec.ts，顶部 import 触发 registerSubAgent 副作用。
 *
 * 薄壳职责（不进通用 runner 的 explore 特有逻辑）：
 * - 解析 HTML 文件路径（findPrimaryHtmlFile 兜底）
 * - 预读 bodyContent（readHtmlBodyFromDisk）注入 runtime
 * - 适配 SubAgentRunResult → ExploreHtmlAgentResult
 */

import type { LanguageModelV3 } from "@ai-sdk/provider";
import fse from "fs-extra";
import path from "node:path";
import { readHtmlBodyFromDisk } from "./html-io.js";
import { DEFAULT_MAX_OUTPUT_TOKENS } from "../services/chat-service.js";
import { runSubAgent } from "./sub-agent/registry.js";
import type { SubAgentRunInput } from "./sub-agent/types.js";
import type { SubagentBreakdown } from "../services/debug/turn-registry.js";
import type { RawLogMeta } from "./tools/context.js";
import { type ThoroughnessLevel } from "./sub-agent/explore-spec.js";
import "./sub-agent/explore-spec.js"; // 触发 registerSubAgent(exploreSpec) 副作用

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type { ThoroughnessLevel } from "./sub-agent/explore-spec.js";

export interface ExploreHtmlAgentInput {
  readonly userId: string;
  readonly dataDir: string;
  readonly nodeId: string;
  readonly task: string;
  readonly filename?: string;
  readonly thoroughness?: ThoroughnessLevel;
  readonly model: LanguageModelV3;
  /** maxOutputTokens from user's LLM config (or default) — passed through so
   *  reasoning models have enough budget for thinking + text output. */
  readonly maxOutputTokens?: number;
  /** AbortSignal from the parent agent — allows timeout / cancellation */
  readonly abortSignal?: AbortSignal;
  /** raw-log 元数据（undefined 时子 agent 跳过写 raw-log） */
  readonly rawLog?: RawLogMeta;
  /** LLM 配置元信息（写 raw-log 用） */
  readonly llmConfigMeta?: {
    readonly protocol: string;
    readonly model: string;
    readonly baseUrl: string;
  };
  /** 计时归因回调（把子 agent 内部 LLM/tool 耗时挂到父 turn 时间线） */
  readonly onTiming?: (breakdown: SubagentBreakdown) => void;
  /** M7-T0：父 span（turn 根 / batch 根）。有则子 agent 挂 childSpan（谱系不断链）；
   *  缺省自建 rootSpan（老行为）。 */
  readonly parentTraceCtx?: import("./trace.js").TraceSpanContext;
  /** M7-T1：祖先会话 id（header session_id 用）。缺省未知（聚合期爬链补）。 */
  readonly sessionId?: string | null;
  /** M7-T1：派发者 agentId（header parent_agent_id 用）。缺省未知。 */
  readonly parentAgentId?: string | null;
}

export interface ExploreHtmlAgentResult {
  readonly success: boolean;
  readonly report: string;
  readonly durationMs: number;
  readonly tokenUsage?: {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
  };
}

// ---------------------------------------------------------------------------
// runExploreHtmlAgent（薄壳）
// ---------------------------------------------------------------------------

export async function runExploreHtmlAgent(
  input: ExploreHtmlAgentInput,
): Promise<ExploreHtmlAgentResult> {
  const {
    userId, dataDir, nodeId, task, filename, thoroughness = "medium",
    model, abortSignal, rawLog, llmConfigMeta, onTiming,
  } = input;

  const nodeDir = path.join(dataDir, userId, "nodes", nodeId);

  // 1. 解析 HTML 文件路径（逻辑保留不变）
  let htmlFile = filename;
  if (!htmlFile) {
    // Try to find primary HTML file
    const { findPrimaryHtmlFile } = await import("../services/map-service.js");
    const found = await findPrimaryHtmlFile(nodeDir, nodeId);
    if (!found) {
      return {
        success: false,
        report: `节点「${nodeId}」没有HTML文件`,
        durationMs: 0,
      };
    }
    htmlFile = found;
  }

  const htmlPath = path.join(nodeDir, htmlFile);
  if (!(await fse.pathExists(htmlPath))) {
    return {
      success: false,
      report: `HTML文件「${htmlFile}」不存在`,
      durationMs: 0,
    };
  }

  // 2. 预读 HTML body（spec.buildTools 从 runtime 取，闭包捕获只读内容）
  const bodyContent = await readHtmlBodyFromDisk(htmlPath);

  // 3. 构造 SubAgentRunInput（thoroughness 经 constraints 传，bodyContent 经 runtime 传）
  const subInput: SubAgentRunInput = {
    taskId: `explore-${nodeId}`,
    type: "explore",
    description: task,
    inputs: {
      nodeId,
      filename: htmlFile,
      constraints: { thoroughness },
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
    runtime: { bodyContent },
    rawLog,
    llmConfigMeta,
    onTiming,
  };

  // 4. 跑通用循环
  const r = await runSubAgent(subInput);

  // 5. 适配返回（success = 非 failed；explore allowNesting=false 不会 needs-decomposition）
  return {
    success: r.status !== "failed",
    report: r.report,
    durationMs: r.metrics.durationMs,
    tokenUsage: r.metrics.tokens
      ? {
          inputTokens: r.metrics.tokens.inputTokens,
          outputTokens: r.metrics.tokens.outputTokens,
        }
      : undefined,
  };
}
