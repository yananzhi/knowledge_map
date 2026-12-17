import type { PlanPrebuildScope } from "@knowledge-world/shared";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import { runBatchInBackground } from "./orchestrator/unified-batch.js";

/**
 * prebuild-runner — 预构建批量的默认后台执行器（B7 后为统一壳的薄包装）。
 *
 * 真实现在 `orchestrator/unified-batch.ts` 的 `runBatchInBackground`：
 * resumeFrom 跳 planning + prebuild-followup + reconciler 尾。
 * 本文件只保留 opts 形状与导出（l4-bridge-real / v6-failure-paths / tools 默认闭包仍可按原状调用）。
 */
export interface BackgroundPrebuildRunOpts {
  userId: string;
  dataDir: string;
  sessionId: string;
  batchId: string;
  userRequest: string;
  planId: string;
  scope: PlanPrebuildScope;
  llmConfig?: Record<string, unknown>;
  onProgress?: (event: unknown) => void;
  onDone?: (result: { batchId: string; status: string }) => Promise<void> | void;
  /** 测试录制用：覆盖 planner turn model（生产走 createModel）。StartBatchJobArgs 同款。 */
  plannerModelOverride?: LanguageModelV3;
  /** 测试录制用：覆盖子 agent model。StartBatchJobArgs 同款。 */
  subAgentModelOverride?: LanguageModelV3;
}

export function runPrebuildBatchInBackground(opts: BackgroundPrebuildRunOpts): void {
  runBatchInBackground({
    userId: opts.userId,
    dataDir: opts.dataDir,
    userRequest: opts.userRequest,
    parentSessionId: opts.sessionId,
    sessionId: opts.sessionId,
    batchId: opts.batchId,
    llmConfig: opts.llmConfig,
    ...(opts.plannerModelOverride ? { plannerModelOverride: opts.plannerModelOverride } : {}),
    ...(opts.subAgentModelOverride ? { subAgentModelOverride: opts.subAgentModelOverride } : {}),
    ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
    ...(opts.onDone ? { onDone: opts.onDone } : {}),
  });
}
