import { ChatService } from "../../services/chat-service.js";
import { createHash } from "node:crypto";
import { sessionTurnRegistry } from "../../services/concurrency/session-turn-registry.js";
import { activeTurnRegistry, type ActiveTurnRegistry } from "../../services/debug/active-turn-registry.js";
import { logWarn } from "../../services/logger.js";
import type { MapService } from "../../services/map-service.js";
import type { LLMConfig } from "../../services/llm/llm.js";
import type { AgentFlowInput } from "../agent-flow.js";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import type { MainAgentExecutor, MainAgentHandoffResult } from "./types.js";
import { authorizeHandoffTool, hasHandoffVerification, verifyHandoffEvidence, withConfirmedReferrers } from "./handoff-verifier.js";

export interface MainAgentExecutorContext {
  readonly userId: string;
  readonly dataDir: string;
  readonly batchId: string;
  readonly sessionId: string;
  readonly userRequest: string;
  readonly llmConfig: LLMConfig;
  readonly mapService: MapService;
  readonly registry?: ActiveTurnRegistry;
  readonly sessionExists?: () => Promise<boolean>;
  readonly runFlow?: (input: AgentFlowInput) => Promise<void>;
  readonly lockTimeoutMs?: number;
  readonly modelOverride?: LanguageModelV3;
  readonly modelOverrideForTask?: (taskId: string) => LanguageModelV3;
}

async function runAgentFlow(input: AgentFlowInput): Promise<void> {
  const { executeAgentFlow } = await import("../agent-flow.js");
  for await (const _event of executeAgentFlow(input)) { /* 会话消息由 Agent 保存 */ }
}

/** 唤醒与普通聊天共用同一地图锁；回执只接受指定工具及实际状态证据。 */
export function buildMainAgentExecutor(ctx: MainAgentExecutorContext): MainAgentExecutor {
  const registry = ctx.registry ?? activeTurnRegistry;
  const runFlow = ctx.runFlow ?? runAgentFlow;
  const sessionExists = ctx.sessionExists ?? (async () => Boolean(await new ChatService(ctx.dataDir).readSession(ctx.userId, ctx.sessionId)));
  return async ({ task, attemptId, signal }): Promise<MainAgentHandoffResult> => {
    const originalVerification = task.spec.inputs.constraints?.verification;
    if (!hasHandoffVerification(originalVerification)) return { status: "needs_user", report: "交接任务缺少可核对的工具和参数，需重新规划。" };
    if (!ctx.sessionId || !(await sessionExists())) return { status: "needs_user", report: "原会话不存在，无法安全执行交接。" };
    if (!ctx.llmConfig.api_key) return { status: "retry_wait", report: "尚未配置可用的 LLM。" };
    if (signal.aborted || registry.statusByUserSession(ctx.userId, ctx.sessionId) !== "idle") {
      return { status: "retry_wait", report: "原会话正在使用或任务已停止。" };
    }
    const lease = sessionTurnRegistry.tryClaim(ctx.userId, ctx.sessionId);
    if (!lease) {
      return { status: "retry_wait", report: "原会话正在使用或任务已停止。" };
    }
    try {
      return await (async (): Promise<MainAgentHandoffResult> => {
        if (signal.aborted || registry.statusByUserSession(ctx.userId, ctx.sessionId) !== "idle") {
          return { status: "retry_wait", report: "原会话正在使用或任务已停止。" };
        }
        const confirmation = task.handoff?.confirmation;
        let verification: unknown = originalVerification;
        let approved: readonly string[] | undefined;
        if (confirmation?.approved) {
          const node = await ctx.mapService.readNode(ctx.userId, confirmation.nodeId);
          const currentHash = createHash("sha256").update(JSON.stringify(node)).digest("hex");
          if (currentHash !== confirmation.nodeHash) return { status: "needs_user", report: "待删除节点在用户确认后发生变化，请重新核对。" };
          approved = confirmation.referrers;
          verification = withConfirmedReferrers(originalVerification, confirmation.nodeId, approved);
          if (!hasHandoffVerification(verification, approved)) return { status: "needs_user", report: "确认信息与任务不一致，请重新核对。" };
        }
        const controller = new AbortController();
        const abort = (): void => controller.abort();
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) controller.abort();
        const entry = registry.register({ userId: ctx.userId, sessionId: ctx.sessionId, controller });
        entry.markRunning();
        let acceptedReport: string | undefined;
        let writeObserved = false;
        let confirmationNeeded: string | undefined;
        let confirmationTarget: { nodeId: string; referrers: string[] } | undefined;
        try {
          await runFlow({
            userId: ctx.userId, dataDir: ctx.dataDir, sessionId: ctx.sessionId, mapService: ctx.mapService,
            handoffOperationId: task.handoff?.operationId,
            llmConfig: { ...ctx.llmConfig }, abortSignal: controller.signal,
            ...(ctx.modelOverrideForTask ? { modelOverride: ctx.modelOverrideForTask(task.id) } :
              ctx.modelOverride ? { modelOverride: ctx.modelOverride } : {}),
            userMessage: `[系统] 后台批次 ${ctx.batchId} 交接任务 ${task.id}。原始请求：${ctx.userRequest}\n` +
              `任务：${task.spec.description}\n验收：${task.spec.acceptanceCriteria.join("；")}\n` +
              `允许操作及核对参数：${JSON.stringify(verification)}\n` +
              `请先执行指定任务，成功后调用 finish_handoff 提交报告。不要执行其他写操作；需要用户确认时停下说明。`,
            handoffAuthorize: (name, args, definition) => authorizeHandoffTool(verification, name, args, definition.readOnly === true, approved),
            handoffOnEvidence: (evidence, definition) => {
              if (definition.readOnly !== true) writeObserved = true;
              if (evidence.name === "delete_node" && !evidence.result.success && Array.isArray(evidence.result.data?.referrers)) {
                confirmationNeeded = evidence.result.display ?? "删除目标存在引用，需要用户确认。";
                const referrers = evidence.result.data.referrers;
                if (typeof evidence.args.node_id === "string" && referrers.every((item): item is { linkId: string } =>
                  typeof item === "object" && item !== null && "linkId" in item && typeof item.linkId === "string")) {
                  // 强制名单删除只返回新增的未确认引用；再次确认必须包含此前批准的引用。
                  confirmationTarget = { nodeId: evidence.args.node_id,
                    referrers: [...new Set([...(approved ?? []), ...referrers.map((item) => item.linkId)])].sort() };
                }
              }
            },
            handoffAcknowledge: async (report, evidence) => {
              const valid = await verifyHandoffEvidence(verification, evidence, { readNode: (nodeId) => ctx.mapService.readNode(ctx.userId, nodeId) }, approved);
              if (valid) acceptedReport = report;
              return valid;
            },
          });
          if (acceptedReport !== undefined) return { status: "completed", report: acceptedReport };
          if (confirmationNeeded) {
            if (!confirmationTarget) return { status: "needs_user", report: confirmationNeeded };
            const node = await ctx.mapService.readNode(ctx.userId, confirmationTarget.nodeId);
            const nodeHash = createHash("sha256").update(JSON.stringify(node)).digest("hex");
            return { status: "needs_user", report: confirmationNeeded,
              confirmation: { kind: "delete_referrers", ...confirmationTarget, nodeHash, approved: false } };
          }
          return writeObserved
            ? { status: "uncertain", report: "主 Agent 已调用写工具但没有通过回执核对，需要检查实际结果。" }
            : { status: "needs_user", report: "主 Agent 未完成交接，可能需要用户确认或补充信息。" };
        } catch (err) {
          logWarn("main-agent-executor: 交接 turn 异常", { userId: ctx.userId, batchId: ctx.batchId, taskId: task.id, attemptId, err: err instanceof Error ? err.message : String(err) });
          return { status: "uncertain", report: "交接执行中断，需核对实际操作结果。" };
        } finally {
          signal.removeEventListener("abort", abort);
          entry.dispose();
        }
      })();
    } catch (err) {
      logWarn("main-agent-executor: 启动交接失败", { userId: ctx.userId, batchId: ctx.batchId, taskId: task.id, attemptId, err: err instanceof Error ? err.message : String(err) });
      return { status: "retry_wait", report: "无法启动交接，请稍后重试。" };
    } finally {
      lease.release();
    }
  };
}
