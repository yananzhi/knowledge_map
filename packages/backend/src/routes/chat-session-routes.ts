import type { FastifyInstance } from "fastify";
import { ChatService } from "../services/chat-service.js";
import { ConfigService } from "../services/config-service.js";
import { GitStateService } from "../services/git-state-service.js";
import { ViewStateService } from "../services/view-state-service.js";
import { getChatRevision } from "../services/chat-service.js";
import { activeTurnRegistry } from "../services/debug/active-turn-registry.js";
import { rejectPendingAsksForSession } from "../agents/tools/ask-user-tool.js";
import {
  getSelectableConnectionModel, resolveEffectiveFromSettings, type SessionEffectiveLlm,
} from "../services/session-llm-resolver.js";
import {
  ThinkingEffortLevelSchema,
  LlmSelectionSchema,
  isThinkingLevelAllowed,
  type ThinkingEffortLevel,
} from "@knowledge-world/shared";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { generateText } from "ai";
import { createModel } from "../services/llm/llm.js";
import { sessionTurnRegistry } from "../services/concurrency/session-turn-registry.js";
import { resolveSessionEffectiveLlm } from "../services/session-llm-resolver.js";
import { prepareCompaction, buildCompactionPrompt, createCompactionCheckpoint } from "../services/chat-compaction.js";
import { appendTraceLog } from "../agents/trace.js";
import {
  mapScopeOf,
  markMapScoped,
  requestChatService,
  requestConfigService,
  requestGitService,
  requestViewStateService,
  requestMapService,
  requestDataDir,
  requestSharedSettingsTarget,
  scopedOr,
} from "./request-scope.js";

export interface ChatSessionRouteContext {
  chatService: ChatService;
  configService: ConfigService;
  gitStateService: GitStateService;
  /** 可选：跨端视图状态清理。缺省时 DELETE 不碰 view-state（兼容旧测试构造）。 */
  viewStateService?: ViewStateService;
}

class SessionModelRequestError extends Error {
  constructor(readonly status: 400 | 404 | 409, code: string) {
    super(code);
  }
}

function effectiveModelResponse(effective: SessionEffectiveLlm) {
  return {
    llm_name: effective.llmName,
    config_id: effective.configId ?? null,
    selected_model: effective.selectedModel ?? false,
    context_window_tokens: effective.config.context_window_tokens ?? null,
    model: effective.config.model,
    protocol: effective.config.protocol,
    thinking_effort: effective.config.thinking_effort ?? null,
    vision: effective.config.vision ?? null,
    from_session: effective.fromSession,
    stale_override: effective.staleOverride ?? null,
  };
}

export function registerChatSessionRoutes(
  app: FastifyInstance,
  ctx: ChatSessionRouteContext,
): void {
  markMapScoped(app);

  // List sessions
  app.get("/api/chat/:userId/sessions", async (req) => {
    const { userId } = req.params as { userId: string };
    const chatService = scopedOr(req, ctx.chatService, requestChatService);
    const sessions = await chatService.listSessions(userId);
    const index = await chatService.readIndex(userId);
    return { sessions, active_session_id: index.active_session_id };
  });

  // Chat content revision — multi-page consistency polling (in-memory, 0 = no writes this process)
  app.get("/api/chat/:userId/revision", async (req) => {
    const { userId } = req.params as { userId: string };
    return { revision: getChatRevision(userId) };
  });

  // Turn status — multi-page polling (idle | queued | running)
  app.get("/api/chat/:userId/sessions/:sessionId/turn", async (req) => {
    const { userId, sessionId } = req.params as { userId: string; sessionId: string };
    return { status: activeTurnRegistry.statusByUserSession(userId, sessionId) };
  });

  // Get session content
  app.get("/api/chat/:userId/sessions/:sessionId", async (req) => {
    const { userId, sessionId } = req.params as { userId: string; sessionId: string };
    const chatService = scopedOr(req, ctx.chatService, requestChatService);
    const session = await chatService.readSession(userId, sessionId);
    if (!session) return { session: null };
    // P0-3：附带生效模型（前端 trigger 渲染用；缺席=全局，避免前端自己算优先级）。
    const scopedConfig = mapScopeOf(req) ? requestConfigService(req) : null;
    const configService = scopedConfig?.service ?? ctx.configService;
    const settingsKey = scopedConfig?.dirKey ?? userId;
    const settings = await configService.readConnections(settingsKey);
    return {
      session,
      effective_model: effectiveModelResponse(resolveEffectiveFromSettings(settings, session)),
    };
  });

  app.post("/api/chat/:userId/sessions/:sessionId/compact", async (req, reply) => {
    const { userId, sessionId } = req.params as { userId: string; sessionId: string };
    const chatService = scopedOr(req, ctx.chatService, requestChatService);
    const lease = sessionTurnRegistry.tryClaim(userId, sessionId);
    if (!lease) return reply.code(409).send({ error: "session-busy" });

    const compactId = randomUUID();
    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    const onClose = (): void => {
      if (!reply.raw.writableEnded) controller.abort();
    };
    const onRequestClose = (): void => {
      if (!req.raw.complete) controller.abort();
    };
    req.raw.on("aborted", onAbort);
    req.raw.on("close", onRequestClose);
    reply.raw.on("close", onClose);
    const timeout = setTimeout(() => controller.abort(new Error("compact-timeout")), 120_000);
    const startedAt = Date.now();
    let resultCode = "error";
    let coveredThrough: string | null = null;
    let summaryInputTokens: number | undefined;
    let summaryOutputTokens: number | undefined;
    try {
      const session = await chatService.readSession(userId, sessionId);
      if (!session) return reply.code(404).send({ error: "session-not-found" });
      const plan = prepareCompaction(session.messages, session.compaction);
      if (!plan) return reply.code(409).send({ error: "no-compaction-range" });
      coveredThrough = plan.coveredThroughMessageId;

      const target = requestSharedSettingsTarget(req);
      const scopedConfig = mapScopeOf(req) ? requestConfigService(req) : null;
      const configService = scopedConfig?.service ?? ctx.configService;
      const effective = await resolveSessionEffectiveLlm(configService, chatService, {
        configUserId: scopedConfig?.dirKey ?? userId,
        chatUserId: userId,
        sessionId,
      });
      if (!effective.config.api_key) return reply.code(400).send({ error: "llm-not-configured" });

      const summaryResult = await generateText({
        model: createModel({
          ...effective.config,
          thinking_mode: "disabled",
          thinking_effort: "off",
          max_tokens: 2_048,
        }),
        system: "你为知识地图 Agent 压缩旧会话。把接手所需的目标、用户要求、决定、已完成/未完成工作、后续步骤和能从原文确认的节点 ID 写成紧凑摘要。优先保留高价值事实，摘要尽量不超过被覆盖原文长度的四分之一。区分已完成与计划；不要编造信息，不要把旧工具结果、行号或选区当成当前有效证据。只输出摘要正文。",
        prompt: buildCompactionPrompt(plan),
        maxOutputTokens: 2_048,
        abortSignal: controller.signal,
      });
      summaryInputTokens = summaryResult.usage.inputTokens;
      summaryOutputTokens = summaryResult.usage.outputTokens;
      if (summaryResult.finishReason === "length") throw new Error("compact-summary-truncated");
      const checkpoint = createCompactionCheckpoint(plan, summaryResult.text, effective.config.model);
      if (controller.signal.aborted) return reply.code(499).send({ error: "compact-cancelled" });

      const mapService = requestMapService(req);
      const published = await mapService.withWriteLock(userId, async () => {
        if (controller.signal.aborted) return false;
        return chatService.storeCompactionCheckpoint(userId, sessionId, checkpoint, session.compaction);
      }, `compact:${sessionId}`);
      if (!published) return reply.code(409).send({ error: "session-changed" });
      resultCode = "success";
      return { success: true, covered_through_message_id: checkpoint.covered_through_message_id };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (controller.signal.aborted) {
        resultCode = "cancelled";
        return reply.code(499).send({ error: "compact-cancelled" });
      }
      req.log.warn({ userId, sessionId, compactId, error: message }, "chat: compact failed");
      return reply.code(502).send({ error: "compact-failed" });
    } finally {
      clearTimeout(timeout);
      req.raw.off("aborted", onAbort);
      req.raw.off("close", onRequestClose);
      reply.raw.off("close", onClose);
      lease.release();
      try {
        await appendTraceLog(requestDataDir(req), userId, compactId, {
          event: "session_compaction",
          compact_id: compactId,
          session_id: sessionId,
          covered_through_message_id: coveredThrough,
          result: resultCode,
          elapsed_ms: Date.now() - startedAt,
          summary_input_tokens: summaryInputTokens,
          summary_output_tokens: summaryOutputTokens,
        }, { agentId: sessionId, kind: "main", sessionId });
      } catch (error) {
        req.log.warn({ userId, sessionId, compactId, error: error instanceof Error ? error.message : String(error) }, "chat: compact trace write failed");
      }
    }
  });

  // Create a new session
  app.post("/api/chat/:userId/sessions", async (req) => {
    const { userId } = req.params as { userId: string };
    const chatService = scopedOr(req, ctx.chatService, requestChatService);
    const body = (req.body as { node_id?: string; title?: string } | undefined) ?? {};
    const session = await chatService.createSession(userId, {
      nodeId: body.node_id,
      title: body.title,
    });
    return { session };
  });

  // Switch active session
  app.put("/api/chat/:userId/sessions/:sessionId/activate", async (req) => {
    const { userId, sessionId } = req.params as { userId: string; sessionId: string };
    const chatService = scopedOr(req, ctx.chatService, requestChatService);
    const ok = await chatService.setActiveSession(userId, sessionId);
    if (!ok) return { success: false, error: "Cannot activate archived or non-existent session" };
    return { success: true, active_session_id: sessionId };
  });

  // Set per-session LLM override (P0-3 聊天框切换模型+档位)。
  // body: { selection?: LlmSelection|null; thinking_effort?: ThinkingEffortLevel|null }
  //   undefined = 不动选择；null = 清除选择；新选择清除旧档位。
  // 错误码：404 session-not-found / model-unavailable；400 unsupported-effort；
  //   409 streaming-locked（本轮生成中，前端禁用菜单，误触则报这个）。
  app.post("/api/chat/:userId/sessions/:sessionId/model", async (req, reply) => {
    const { userId, sessionId } = req.params as { userId: string; sessionId: string };
    const chatService = scopedOr(req, ctx.chatService, requestChatService);
    const scopedConfig = mapScopeOf(req) ? requestConfigService(req) : null;
    const configService = scopedConfig?.service ?? ctx.configService;
    const settingsKey = scopedConfig?.dirKey ?? userId;
    if (req.body && typeof req.body === "object" && Object.hasOwn(req.body, "llm_name")) {
      return reply.code(400).send({ error: "legacy-model-selection", message: "Refresh the app before changing the model" });
    }
    const parsedBody = z.object({
      selection: LlmSelectionSchema.nullable().optional(),
      thinking_effort: z.string().nullable().optional(),
    }).strict().safeParse(req.body ?? {});
    if (!parsedBody.success) return reply.code(400).send({ error: "invalid-model-selection" });
    const body = parsedBody.data;
    const turnStatus = activeTurnRegistry.statusByUserSession(userId, sessionId);
    if (turnStatus !== "idle") {
      return reply.code(409).send({ error: "streaming-locked" });
    }

    const settings = await configService.readConnections(settingsKey);
    try {
      const updated = await chatService.setSessionModel(userId, sessionId, session => {
        if (activeTurnRegistry.statusByUserSession(userId, sessionId) !== "idle") {
          throw new SessionModelRequestError(409, "streaming-locked");
        }
        const selection = body.selection;
        if (selection && (!Object.hasOwn(settings.llms, selection.config_id)
          || !getSelectableConnectionModel(settings.llms[selection.config_id], selection.model))) {
          throw new SessionModelRequestError(404, "model-unavailable");
        }
        let effort: ThinkingEffortLevel | null | undefined = body.thinking_effort === null ? null : undefined;
        if (body.thinking_effort != null && selection !== null) {
          const target = selection ? { llm_selection: selection } : session;
          const { config } = resolveEffectiveFromSettings(settings, { ...target, thinking_effort: undefined });
          const parsedEffort = ThinkingEffortLevelSchema.safeParse(body.thinking_effort);
          const openAiProtocol = config.protocol === "openai" || config.protocol === "openai-responses";
          if (!parsedEffort.success || !openAiProtocol || !isThinkingLevelAllowed(config.model, parsedEffort.data, config.protocol)) {
            throw new SessionModelRequestError(400, "unsupported-effort");
          }
          effort = parsedEffort.data;
        }
        return { selection, thinking_effort: selection === null ? null : effort };
      });
      if (!updated) return reply.code(404).send({ error: "session-not-found" });
      return {
        success: true,
        session: updated,
        effective_model: effectiveModelResponse(resolveEffectiveFromSettings(settings, updated)),
      };
    } catch (error) {
      if (error instanceof SessionModelRequestError) return reply.code(error.status).send({ error: error.message });
      throw error;
    }
  });

  // Archive a session
  app.post("/api/chat/:userId/sessions/:sessionId/archive", async (req) => {
    const { userId, sessionId } = req.params as { userId: string; sessionId: string };
    const chatService = scopedOr(req, ctx.chatService, requestChatService);
    const ok = await chatService.archiveSession(userId, sessionId);
    return { success: ok };
  });

  // Delete a session
  app.delete("/api/chat/:userId/sessions/:sessionId", async (req, reply) => {
    const { userId, sessionId } = req.params as { userId: string; sessionId: string };
    const chatService = scopedOr(req, ctx.chatService, requestChatService);
    const gitStateService = scopedOr(req, ctx.gitStateService, requestGitService);
    const viewStateService = ctx.viewStateService
      ? scopedOr(req, ctx.viewStateService, requestViewStateService)
      : mapScopeOf(req)
        ? requestViewStateService(req)
        : undefined;

    // Git commit before deletion — snapshot so session can be restored
    await gitStateService.autoCommitIfAvailable(userId, `pre-delete-session: ${sessionId}`);

    const ok = await chatService.deleteSession(userId, sessionId);
    if (!ok) {
      req.log.warn({ userId, sessionId }, "chat: DELETE session not found");
      return reply.code(404).send({ error: "Session not found" });
    }
    // 删除会话必须同时 Q 掉其 turn 与挂起的 ask_user（尤其是 none 永不超时档，
    // 否则 turn 占写锁、ask 占 pendingAskMap直到后端重启）。abort 覆盖在跑+排队；
    // reject 覆盖 abort 信号到不了的竞态（如 execute 尚未注册监听瞬间）。
    const aborted = activeTurnRegistry.abortByUserSession(userId, sessionId);
    const rejected = rejectPendingAsksForSession(userId, sessionId, "ask_user aborted: session deleted");
    // 跨端视图状态：顺带清理该会话的视图包（view-state 独立文件，按会话分份记）。
    if (viewStateService) {
      await viewStateService.deleteSessionView(userId, sessionId);
    }
    req.log.info({ userId, sessionId, aborted: aborted.count, rejectedAsks: rejected }, "chat: DELETE session cleaned up turn and pending asks");
    return { success: true };
  });

  // Update session title (user-initiated or fallback when SSE title generation fails)
  app.put("/api/chat/:userId/sessions/:sessionId/title", async (req, reply) => {
    const { userId, sessionId } = req.params as { userId: string; sessionId: string };
    const chatService = scopedOr(req, ctx.chatService, requestChatService);
    const gitStateService = scopedOr(req, ctx.gitStateService, requestGitService);
    const body = req.body as { title?: string; source?: "user" | "llm" };
    if (!body.title?.trim()) {
      return reply.code(400).send({ error: "title is required" });
    }
    // User-initiated edits always set source="user"; "llm" only for internal/test use
    const source: "user" | "llm" = body.source === "llm" ? "llm" : "user";
    const ok = await chatService.updateSessionTitle(userId, sessionId, body.title.trim(), source);
    if (!ok) {
      req.log.warn({ userId, sessionId, source }, "chat: PUT title session not found or write blocked");
      return reply.code(403).send({ error: "Session not found or title write blocked" });
    }

    // Git commit after title change — snapshot so change can be restored
    await gitStateService.autoCommitIfAvailable(userId, `session-title: ${sessionId} → ${body.title.trim()}`);

    return { success: true };
  });

  // Legacy: get history (returns active session messages)
  app.get("/api/chat/:userId/history", async (req) => {
    const { userId } = req.params as { userId: string };
    const chatService = scopedOr(req, ctx.chatService, requestChatService);
    const index = await chatService.readIndex(userId);
    const activeSession = await chatService.getActiveSession(userId);

    if (activeSession) {
      return {
        sessions: index.sessions,
        active_session_id: index.active_session_id,
        active: activeSession,
      };
    }

    // Fallback for legacy chat-history.json users
    const messages = await chatService.readHistory(userId);
    return { messages };
  });
}
