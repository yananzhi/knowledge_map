import { LoopBreaker } from "./loop-breaker.js";
import { ToolCallLimiter } from "./tool-call-limiter.js";
import { guardForTool, type SessionToolCall, type GuardContext } from "./guard.js";
import { agentLog, appendTraceLog, type AgentTraceRoute } from "./trace.js";
import { ToolExecutionQueue } from "./tool-queue.js";
import type { GitStateService } from "../services/git-state-service.js";
import type { ReplayLogService } from "../services/replay-log-service.js";
import type { AgentToolDef } from "./tools.js";
import {
  MapGenerationStaleError,
  runWithMapTurnGeneration,
} from "../services/concurrency/map-generation.js";

export interface ToolExecutedInfo {
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly success: boolean;
  readonly result?: string;
  readonly display?: string;
  readonly rejectionReason?: string;
}

export interface WrapToolDeps {
  userId: string;
  traceId: string;
  dataDir: string;
  sessionToolCalls: SessionToolCall[];
  loopBreaker: LoopBreaker;
  toolCallLimiter: ToolCallLimiter;
  toolQueue: ToolExecutionQueue;
  gitStateService?: GitStateService;
  replayLogService?: ReplayLogService;
  enableDebugCommits: boolean;
  parentUserStepId: string;
  /** Currently selected node ID (from user's map selection) */
  selectedNodeId?: string | null;
  /** LLM config for guard-level relevance checks */
  llmConfig?: Record<string, unknown>;
  /** Optional model override for guard-level LLM calls */
  modelOverride?: unknown;
  /**
   * V1-R3：run1 写保护钩子（对冲直建的结构性根治）。返回字符串时，非只读工具
   * 调用直接拒绝（不执行），且该串就是展示文案（调用方按实际激活集条件式组装，
   * 本层原样透传——此前硬编码 batch 文案是线上谎报后台的根源之一）。
   * 返回 false = 放行。readOnly 工具永不拦截。
   * R3e 补丁：钩子收 toolName——run2 需放行 batch 三件套自身。
   */
  shouldBlockWrites?: (toolName: string) => false | string;
  /**
   * M7-T1：主 agent 文件路由（agent-flow 供值）。有则 tool_call_* 行写入
   * agents/{agentId}.jsonl（带归属字段）；缺省走 legacy turn 文件（老行为）。
   */
  traceRoute?: AgentTraceRoute;
  /**
   * Turn-scoped map generation guard (design §6): a whole-map revert bumps the
   * incarnation, so writes from an already-started turn are rejected.
   */
  readonly mapGeneration?: {
    readonly userId: string;
    readonly expectedMapIncarnation: number;
    readonly getCurrentIncarnation: () => number;
  };
  /** Concurrency-test fixture hook, invoked after every tool execution. */
  readonly onToolExecuted?: (info: ToolExecutedInfo) => Promise<void> | void;
}

export function wrapTools(
  tools: Record<string, AgentToolDef>,
  deps: WrapToolDeps
): Record<string, AgentToolDef> {
  const wrapped: Record<string, AgentToolDef> = {};
  for (const [toolName, toolDef] of Object.entries(tools)) {
    const originalExecute = toolDef.execute;
    if (!originalExecute) {
      wrapped[toolName] = toolDef;
      continue;
    }
    const isReadOnly = toolDef.readOnly === true;
    wrapped[toolName] = {
      ...toolDef,
      execute: wrapToolExecute(toolName, originalExecute, deps, isReadOnly),
    };
  }
  return wrapped;
}

function wrapToolExecute(toolName: string, originalExecute: (args: any) => Promise<any>, deps: WrapToolDeps, isReadOnly: boolean) {
  return async (args: any) => {
    // 串行化整个 tool 执行（含 loop breaker + guard + execute + trace），
    // 避免 AI SDK Promise.all 并发执行导致的竞态问题
    return deps.toolQueue.enqueue(async () => {
      const startTime = Date.now();
      agentLog(deps.traceId, "tool_call_start", { tool_name: toolName, args });
      // M7-T1：tool_call_* 行进主 agent 文件（agent-flow 供路由；缺省 legacy）
      const tlog = (record: Record<string, unknown>): Promise<void> =>
        appendTraceLog(deps.dataDir, deps.userId, deps.traceId, record, deps.traceRoute);

      // Total tool call count limit check (before loop breaker)
      const limiterResult = deps.toolCallLimiter.check();
      if (!limiterResult.allowed) {
        agentLog(deps.traceId, "tool_call_limiter", { tool_name: toolName, count: deps.toolCallLimiter.currentCount, limit: deps.toolCallLimiter.maxLimit, reason: limiterResult.reason });
        await tlog({
          trace_id: deps.traceId,
          event: "tool_call_limiter",
          tool_name: toolName,
          count: deps.toolCallLimiter.currentCount,
          limit: deps.toolCallLimiter.maxLimit,
          reason: limiterResult.reason,
        });

        return {
          success: false,
          result: "rejected" as const,
          display: `操作被总调用次数限制拦截：${limiterResult.reason}`,
          rejection_reason: limiterResult.reason,
        };
      }

      // V1-R3：Skill 激活后 run1 写保护。prompt 协议（SKILL_ACTIVATE_PROTOCOL +
      // 每步提醒）只能降频（13→2→0→0→1），结构拦截才根治：激活后 run1 的写调用
      // 在这里直接拒绝，后台 run2 接管执行。只读工具不受影响。
      // R3e：run2 同理（run1 干净、run2 先建父再 start 的变体实证）——run2 只放行
      // batch 三件套（由钩子按 toolName 判定），其他写一律拒绝。
      // 线上 s_20261010_133918_780_0005：拒绝文案改由钩子返回（按实际激活集条件式），
      // 本层只做原样透传 + 兜底（空串/非法值回退 V1 原文，绝不静默放行）。
      if (!isReadOnly) {
        const blocked = deps.shouldBlockWrites?.(toolName);
        if (blocked !== undefined && blocked !== false) {
          const display = typeof blocked === "string" && blocked.length > 0
            ? blocked
            : "batch Skill 已激活：本轮只收尾，写操作由后台批量任务执行（重复建页已拦截）。";
          agentLog(deps.traceId, "skill_write_blocked", { tool_name: toolName });
          await tlog({
            trace_id: deps.traceId,
            event: "skill_write_blocked",
            tool_name: toolName,
          });
          return {
            success: false,
            result: "rejected" as const,
            display,
            rejection_reason: "skill_write_blocked",
          };
        }
      }

      if (!isReadOnly && deps.mapGeneration) {
        const currentIncarnation = deps.mapGeneration.getCurrentIncarnation();
        if (currentIncarnation !== deps.mapGeneration.expectedMapIncarnation) {
          agentLog(deps.traceId, "map_generation_stale", {
            tool_name: toolName,
            expected: deps.mapGeneration.expectedMapIncarnation,
            current: currentIncarnation,
          });
          await tlog({
            trace_id: deps.traceId,
            event: "map_generation_stale",
            tool_name: toolName,
            expected_incarnation: deps.mapGeneration.expectedMapIncarnation,
            current_incarnation: currentIncarnation,
          });
          return {
            success: false,
            result: "rejected" as const,
            display: "地图已回退到其他版本，当前对话不能继续写入；请重新开始对话后再操作。",
            rejection_reason: "MAP_GENERATION_STALE",
          };
        }
      }

      // ask_user 是挂起式交互工具：跳过 loopBreaker + guard 的常规拦截
      //（仅保留总调用次数 limiter + 串行 queue），否则重复追问会被误判为循环。
      const skipGuard = toolName === "ask_user";
      // Loop breaker check
      const lbResult = skipGuard
        ? { allowed: true as const }
        : deps.loopBreaker.check(toolName, args);
      if (!lbResult.allowed) {
        agentLog(deps.traceId, "loop_breaker", { tool_name: toolName, reason: lbResult.reason });
        await tlog({
          trace_id: deps.traceId,
          event: "loop_breaker",
          tool_name: toolName,
          reason: lbResult.reason,
        });

        if (!isReadOnly && deps.enableDebugCommits && deps.replayLogService) {
          let headHash = "";
          if (deps.gitStateService) {
            try { const head = await deps.gitStateService.getHeadCommit(deps.userId); headHash = head.fullHash; } catch { /* no repo yet */ }
          }
          await deps.replayLogService.appendDebugStep(deps.userId, {
            step_type: "debug",
            parent_user_step_id: deps.parentUserStepId,
            pre_commit_hash: headHash,
            post_commit_hash: headHash,
            tool_name: toolName,
            tool_args: args,
            tool_result: "rejected",
            rejection_reason: lbResult.reason,
            timestamp: new Date().toISOString(),
          });
        }

        return {
          success: false,
          result: "rejected" as const,
          display: `操作被循环断路器拦截：${lbResult.reason}`,
          rejection_reason: lbResult.reason,
        };
      }

      // Guard check — uses per-tool dispatch
      const guardCtx: GuardContext = { userId: deps.userId, traceId: deps.traceId, sessionToolCalls: deps.sessionToolCalls,
        selectedNodeId: deps.selectedNodeId, dataDir: deps.dataDir,
        llmConfig: deps.llmConfig, modelOverride: deps.modelOverride };
      const guardResult = skipGuard
        ? { allowed: true as const }
        : await guardForTool(toolName, args, guardCtx);

      if (!guardResult.allowed) {
        agentLog(deps.traceId, "guard_check", { tool_name: toolName, allowed: false, reason: guardResult.reason });
        await tlog({
          trace_id: deps.traceId,
          event: "guard_check",
          tool_name: toolName,
          allowed: false,
          rejection_reason: guardResult.reason,
        });
        deps.sessionToolCalls.push({
          tool_name: toolName,
          args,
          result: "rejected",
          timestamp: new Date().toISOString(),
        });

        if (!isReadOnly && deps.enableDebugCommits && deps.replayLogService) {
          let headHash = "";
          if (deps.gitStateService) {
            try { const head = await deps.gitStateService.getHeadCommit(deps.userId); headHash = head.fullHash; } catch { /* no repo yet */ }
          }
          await deps.replayLogService.appendDebugStep(deps.userId, {
            step_type: "debug",
            parent_user_step_id: deps.parentUserStepId,
            pre_commit_hash: headHash,
            post_commit_hash: headHash,
            tool_name: toolName,
            tool_args: args,
            tool_result: "rejected",
            rejection_reason: guardResult.reason,
            timestamp: new Date().toISOString(),
          });
        }

        return {
          success: false,
          result: "rejected" as const,
          display: `操作被策略拦截：${guardResult.reason}`,
          rejection_reason: guardResult.reason,
        };
      }

      // Pre-tool git commit (when debug commits enabled, skip for read-only tools)
      let preCommitHash: string | undefined;
      if (!isReadOnly && deps.enableDebugCommits && deps.gitStateService) {
        try {
          const preCommit = await deps.gitStateService.autoCommit(deps.userId, `debug:pre:${toolName}`);
          preCommitHash = preCommit.fullHash;
        } catch { /* no repo yet */ }
      }

      // Execute original tool under the turn's map generation context, so a
      // revert racing between the precheck and the write lock still rejects.
      let result;
      try {
        result = deps.mapGeneration
          ? await runWithMapTurnGeneration(
              {
                userId: deps.mapGeneration.userId,
                expectedMapIncarnation: deps.mapGeneration.expectedMapIncarnation,
              },
              () => originalExecute(args),
            )
          : await originalExecute(args);
      } catch (err) {
        if (err instanceof MapGenerationStaleError) {
          agentLog(deps.traceId, "map_generation_stale", {
            tool_name: toolName,
            expected: err.expected,
            current: err.current,
          });
          await tlog({
            trace_id: deps.traceId,
            event: "map_generation_stale",
            tool_name: toolName,
            expected_incarnation: err.expected,
            current_incarnation: err.current,
          });
          return {
            success: false,
            result: "rejected" as const,
            display: "地图已回退到其他版本，当前对话不能继续写入；请重新开始对话后再操作。",
            rejection_reason: "MAP_GENERATION_STALE",
          };
        }
        throw err;
      }
      const durationMs = Date.now() - startTime;
      if (deps.onToolExecuted) {
        await deps.onToolExecuted({
          toolName,
          args: (args ?? {}) as Record<string, unknown>,
          success: result.success,
          result: result.result,
          display: result.display,
          rejectionReason: result.rejection_reason,
        });
      }

      // Post-tool git commit + DebugStep (when debug commits enabled, skip for read-only tools)
      let postCommitHash: string | undefined;
      if (!isReadOnly && deps.enableDebugCommits && deps.gitStateService && preCommitHash) {
        try {
          const postCommit = await deps.gitStateService.autoCommit(deps.userId, `debug:post:${toolName}`);
          postCommitHash = postCommit.fullHash;
        } catch { /* no repo yet */ }
      }
      if (!isReadOnly && deps.enableDebugCommits && deps.replayLogService && preCommitHash && postCommitHash) {
        await deps.replayLogService.appendDebugStep(deps.userId, {
          step_type: "debug",
          parent_user_step_id: deps.parentUserStepId,
          pre_commit_hash: preCommitHash,
          post_commit_hash: postCommitHash,
          tool_name: toolName,
          tool_args: args,
          tool_result: result.success ? "success" : (result.result === "rejected" ? "rejected" : "error"),
          rejection_reason: result.rejection_reason,
          timestamp: new Date().toISOString(),
        });
      }

      agentLog(deps.traceId, "tool_call_end", {
        tool_name: toolName,
        result: result.success ? "success" : "error",
        duration_ms: durationMs,
      });

      await tlog({
        trace_id: deps.traceId,
        event: "tool_call_end",
        tool_name: toolName,
        result: result.success ? "success" : "error",
        display: result.display,
        duration_ms: durationMs,
      });

      deps.sessionToolCalls.push({
        tool_name: toolName,
        args,
        result: result.success ? "success" : "error",
        timestamp: new Date().toISOString(),
      });

      return { ...result, duration_ms: durationMs };
    });
  };
}
