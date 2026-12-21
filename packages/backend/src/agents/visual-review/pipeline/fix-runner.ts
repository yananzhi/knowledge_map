/**
 * fix-runner.ts — 视觉审核自动修复的生产 runFix 实现（方案一）。
 *
 * 视觉审核只产出结构化 findings；修复仍复用现有 read-write review 子代理
 * （`runReviewAnimationAgent` / review spec，含 edit_html 与 quiz 守卫），
 * 由它根据 findings→problem 文本去改 HTML。是否真修好不在这里自证——
 * 返回值只表示子代理是否跑完，真伪由 pipeline 的复验（重新截图 + critic）裁决。
 *
 * 注意：
 *  · `reviewType: "full-page"`：视觉 findings 覆盖版面/公式/示意图，不是单纯的
 *    animation 清单，必须给完整审核提示词；
 *  · 不改 HTML 也返回 ok:true（由复验如实报告 issues-remain），避免把"模型说没法修"
 *    误标成基础设施 degraded 而吞掉 findings；
 *  · 子代理执行失败（文件不存在 / 模型调用抛错等）→ ok:false + 原因，由 pipeline
 *    记 degraded(fix-failed) 并在报告里保留原始 findings。
 */

import type { LanguageModelV3 } from "@ai-sdk/provider";
import path from "node:path";
import { runReviewAnimationAgent } from "../../review-animation-agent.js";
import type { TraceSpanContext } from "../../trace.js";
import type { FixOutcome } from "./run-visual-review.js";

export interface VisualFixInput {
  readonly userId: string;
  readonly dataDir: string;
  readonly nodeId: string;
  /** 要修的主 HTML 绝对路径（由钩子按 primary_html_file 绑定解析）。 */
  readonly htmlPath: string;
  /** `findingsToProblem` 生成的自然语言问题描述。 */
  readonly problem: string;
  readonly model: LanguageModelV3;
  readonly maxOutputTokens?: number;
  readonly abortSignal?: AbortSignal;
  readonly parentTraceCtx?: TraceSpanContext;
  readonly sessionId?: string | null;
  readonly llmConfigMeta?: {
    readonly protocol: string;
    readonly model: string;
    readonly baseUrl: string;
  };
}

export async function runVisualFix(input: VisualFixInput): Promise<FixOutcome> {
  const filename = path.basename(input.htmlPath);
  const result = await runReviewAnimationAgent({
    userId: input.userId,
    dataDir: input.dataDir,
    nodeId: input.nodeId,
    filename,
    problem: input.problem,
    reviewType: "full-page",
    model: input.model,
    ...(input.maxOutputTokens !== undefined ? { maxOutputTokens: input.maxOutputTokens } : {}),
    ...(input.abortSignal !== undefined ? { abortSignal: input.abortSignal } : {}),
    ...(input.parentTraceCtx !== undefined ? { parentTraceCtx: input.parentTraceCtx } : {}),
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    ...(input.llmConfigMeta !== undefined ? { llmConfigMeta: input.llmConfigMeta } : {}),
  });

  if (!result.success) {
    return {
      ok: false,
      detail: result.report.trim().length > 0 ? result.report : "修复子代理执行失败（未返回原因）",
    };
  }
  return { ok: true };
}
