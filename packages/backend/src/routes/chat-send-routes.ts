import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import {
  ChatImageUploadSchema,
  CurrentContextSchema,
  NoteChatTargetSchema,
  SELECTION_CONTEXTS_MAX,
  SelectionContextSchema,
  type CurrentContext,
  type CurrentContextPage,
  type CurrentUiContext,
  type NoteChatTarget,
} from "@knowledge-world/shared";
import { ChatService } from "../services/chat-service.js";
import { decodeUploadData, saveImages } from "../services/attachment-service.js";
import { ConfigService } from "../services/config-service.js";
import { config, DEFAULT_TIMEOUT_SECONDS } from "../config.js";
import { executeAgentFlow, type AgentFlowInput } from "../agents/agent-flow.js";
import { appendTraceLog } from "../agents/trace.js";
import { GitStateService } from "../services/git-state-service.js";
import { ReplayLogService } from "../services/replay-log-service.js";
import { MapService, LockAcquireTimeoutError } from "../services/map-service.js";
import { logWarn } from "../services/logger.js";
import { rebuildSessionStats } from "../services/cache-stats-service.js";
import { resolveSessionEffectiveLlm } from "../services/session-llm-resolver.js";
import type { LLMConfig } from "../services/llm/llm.js";
import { LlmProxyError } from "../services/llm/proxy-fetch.js";
import { turnRegistry } from "../services/debug/turn-registry.js";
import { activeTurnRegistry } from "../services/debug/active-turn-registry.js";
import { sessionTurnRegistry } from "../services/concurrency/session-turn-registry.js";
import { normalizeActivePage } from "../agents/context.js";
import { createNoteToolWiring, type NoteToolWiring } from "../agents/tools/context.js";
import { resolveMessageNoteIntent } from "../agents/tools/note-rewrite-intent.js";
import { NoteServiceError, type NoteService } from "../services/notes/note-service.js";
import { isValidNoteSelection } from "../services/notes/note-selection.js";
import { noteServiceForRequest } from "./note-service-factory.js";
import {
  mapScopeOf,
  markMapScoped,
  requestChatService,
  requestConfigService,
  requestGitService,
  requestMapService,
  requestReplayLogService,
  scopedOr,
} from "./request-scope.js";

const LEARNING_PAGE_NODE_TYPES: ReadonlySet<string> = new Set([
  "page:intro",
  "page:review",
  "page:reference",
  "page:other",
]);

/**
 * 归一化当前学习页面 / 当前考试槽位：节点必须存在且类型匹配（以服务端地图数据为准）。
 * 不匹配/不可用 → null（fail-soft，不因旧 tab 或已删节点阻断整轮消息）。
 */
async function normalizeCurrentContextPage(
  userId: string,
  mapService: MapService,
  raw: CurrentContextPage | null,
  kind: "page" | "exam",
): Promise<CurrentContextPage | null> {
  if (!raw) return null;
  const node = await mapService.readNode(userId, raw.nodeId).catch(() => null);
  if (!node) return null;
  const nodeType = node.node_type ?? "";
  if (kind === "exam") {
    if (nodeType !== "page:quiz") return null;
  } else if (!LEARNING_PAGE_NODE_TYPES.has(nodeType)) {
    return null;
  }
  const htmlFile = raw.htmlFile || node.primary_html_file || node.html_files?.[0] || "";
  if (!htmlFile) return null;
  return {
    nodeId: raw.nodeId,
    htmlFile,
    title: node.label || raw.title,
    nodeType,
  };
}

interface SessionTurnRunOptions {
  readonly timeoutMs: number;
  readonly holderId?: string | null;
  readonly signal?: AbortSignal;
  readonly onWait?: (holder: { sessionId: string } | null) => void;
}

/**
 * Run one chat turn under its physical session placeholder. Same-session turns
 * queue FIFO (abortable/timeoutable); different sessions may await the LLM
 * concurrently. Individual data writes still take their own map locks.
 */
async function runSessionTurn<T>(
  userId: string,
  sessionId: string | null,
  fn: (lease: import("../services/concurrency/session-turn-registry.js").SessionTurnLease) => Promise<T>,
  opts: SessionTurnRunOptions,
): Promise<T> {
  if (!sessionId) {
    throw new Error("chat: active session is not initialized");
  }
  const lease = await sessionTurnRegistry.acquire({
    userId,
    sessionId,
    signal: opts.signal,
    timeoutMs: opts.timeoutMs,
    ...(opts.onWait
      ? { onQueued: (holder) => opts.onWait?.({ sessionId: holder.sessionId }) }
      : {}),
  });
  try {
    return await fn(lease);
  } finally {
    lease.release();
  }
}

export interface ChatSendRouteContext {
  chatService: ChatService;
  configService: ConfigService;
  gitStateService: GitStateService;
  replayLogService: ReplayLogService;
  mapService: MapService;
}

export function registerChatSendRoute(
  app: FastifyInstance,
  ctx: ChatSendRouteContext,
): void {
  markMapScoped(app);

  app.post("/api/chat/:userId", async (req, reply) => {
    const { userId } = req.params as { userId: string };
    const mapService = scopedOr(req, ctx.mapService, requestMapService);
    const chatService = scopedOr(req, ctx.chatService, requestChatService);
    const gitStateService = scopedOr(req, ctx.gitStateService, requestGitService);
    const replayLogService = scopedOr(req, ctx.replayLogService, requestReplayLogService);
    // LLM 配置是共享设置：V1 读 <space>/settings/config.json（dirKey="settings"），
    // 旧布局仍是 <root>/<userId>/config.json。
    const scopedConfig = mapScopeOf(req) ? requestConfigService(req) : null;
    const configService = scopedConfig?.service ?? ctx.configService;
    const settingsKey = scopedConfig?.dirKey ?? userId;
    const dataDir = mapService.dataDir;
    const body = req.body as { message: string; selected_node_id?: string | null; session_id?: string; active_page?: unknown; activePage?: unknown; images?: unknown; noteTarget?: unknown; selectionContext?: unknown; selection_context?: unknown; selectionContexts?: unknown; current_context?: unknown; currentContext?: unknown };

    if (!body.message?.trim()) {
      return reply.code(400).send({ error: "message is required" });
    }

    // 2026-09-28 chat images：随消息上传的图片（base64）→ 准入落盘 → 透传 agent-flow。
    // 任一张非法则整批 400（附件零落盘，原子语义见 saveImages）。
    let imageInputs: NonNullable<import("../agents/agent-flow.js").AgentFlowInput["imageInputs"]> = [];
    if (body.images !== undefined) {
      const parsedImages = ChatImageUploadSchema.array().max(8).safeParse(body.images);
      if (!parsedImages.success) {
        req.log.warn({ userId, issues: parsedImages.error.issues }, "chat: POST /api/chat/:userId images validation failed");
        return reply.code(400).send({ error: "images 格式非法（仅支持 PNG/JPEG/WebP/GIF，最多 8 张）" });
      }
      try {
        // saveImages 保持同序返回元信息；字节按序重解（避免大 base64 在内存中长期驻留两份）。
        const uploads = parsedImages.data.map((u) => ({
          mediaType: u.mediaType,
          data: decodeUploadData(u.data),
          ...(u.name ? { name: u.name } : {}),
        }));
        const metas = await saveImages(dataDir, userId, uploads);
        imageInputs = metas.map((meta, i) => ({ meta, data: uploads[i]!.data }));
      } catch (err) {
        req.log.warn({ userId, err: err instanceof Error ? err.message : String(err) }, "chat: POST /api/chat/:userId images admission failed");
        return reply.code(400).send({ error: err instanceof Error ? err.message : "图片保存失败" });
      }
    }

    // 划选菜单引用上下文（可选）：单条（selectionContext）或多张卡片（selectionContexts）。
    // 校验失败直接 400，必须在 SSE 头写出之前。
    const selectionContexts: import("@knowledge-world/shared").SelectionContext[] = [];
    const rawSelectionContext = body.selectionContext ?? body.selection_context ?? null;
    if (rawSelectionContext !== null && rawSelectionContext !== undefined) {
      const parsedSelection = SelectionContextSchema.safeParse(rawSelectionContext);
      if (!parsedSelection.success) {
        req.log.warn({ userId, issues: parsedSelection.error.issues }, "chat: selectionContext validation failed");
        return reply.code(400).send({ error: "selectionContext 格式非法" });
      }
      selectionContexts.push(parsedSelection.data);
    }
    if (body.selectionContexts !== null && body.selectionContexts !== undefined) {
      const parsedSelections = SelectionContextSchema.array()
        .max(SELECTION_CONTEXTS_MAX)
        .safeParse(body.selectionContexts);
      if (!parsedSelections.success) {
        req.log.warn({ userId, issues: parsedSelections.error.issues }, "chat: selectionContexts validation failed");
        return reply.code(400).send({ error: "selectionContexts 格式非法" });
      }
      selectionContexts.push(...parsedSelections.data);
    }
    if (selectionContexts.length > SELECTION_CONTEXTS_MAX) {
      req.log.warn({ userId, count: selectionContexts.length }, "chat: too many selection contexts");
      return reply.code(400).send({ error: `selectionContexts 最多 ${SELECTION_CONTEXTS_MAX} 条` });
    }
    const selectionContextList = selectionContexts.length > 0 ? selectionContexts : undefined;

    // 当前界面上下文三槽（可选）：先做形状校验；归属/类型/标题由服务端在下方按请求作用域归一化。
    const rawCurrentContextInput = body.current_context ?? body.currentContext ?? null;
    let rawCurrentContext: CurrentContext | undefined;
    if (rawCurrentContextInput !== null && rawCurrentContextInput !== undefined) {
      const parsedCurrent = CurrentContextSchema.safeParse(rawCurrentContextInput);
      if (!parsedCurrent.success) {
        req.log.warn({ userId, issues: parsedCurrent.error.issues }, "chat: current_context validation failed");
        return reply.code(400).send({ error: "current_context 格式非法" });
      }
      rawCurrentContext = parsedCurrent.data;
    }

    // Ensure an active session exists
    const index = await chatService.readIndex(userId);
    if (!index.active_session_id) {
      await chatService.createSession(userId, {
        nodeId: body.selected_node_id ?? undefined,
      });
    } else if (body.session_id && body.session_id !== index.active_session_id) {
      await chatService.setActiveSession(userId, body.session_id);
    }

    // Read active session ID after ensuring session
    const currentIndex = await chatService.readIndex(userId);
    const activeSessionId = currentIndex.active_session_id;

    // Bind a temporary note target to the real request scope and active session.
    // The target is never stored in the session or trusted for permissions.
    // Without a noteTarget, a map-scoped chat still wires note creation tools so the
    // agent can propose a new Markdown note under a parent node it chooses itself.
    let noteService: NoteService | undefined;
    let noteWiring: NoteToolWiring | undefined;
    let boundNoteContext: CurrentUiContext["note"] = null;
    const noteMapScope = mapScopeOf(req);
    if (body.noteTarget !== undefined) {
      if (!noteMapScope) {
        req.log.warn({ userId }, "chat: noteTarget requires an explicit map scope");
        return reply.code(400).send({ error: "noteTarget 需要明确的地图作用域" });
      }
      const parsedTarget = NoteChatTargetSchema.safeParse(body.noteTarget);
      if (!parsedTarget.success) {
        req.log.warn({ userId, issues: parsedTarget.error.issues }, "chat: noteTarget validation failed");
        return reply.code(400).send({ error: "noteTarget 格式非法" });
      }
      const candidate = parsedTarget.data;
      if (candidate.kind === "existing" && (!candidate.nodeId || !candidate.noteUid || !candidate.revision)) {
        req.log.warn({ userId, source: candidate.source }, "chat: existing noteTarget is incomplete");
        return reply.code(400).send({ error: "已有笔记目标必须包含 nodeId、noteUid 和 revision" });
      }
      if (candidate.kind === "new" && !candidate.parentId) {
        req.log.warn({ userId, source: candidate.source }, "chat: new noteTarget is missing parentId");
        return reply.code(400).send({ error: "新建笔记目标必须包含原始父节点 parentId" });
      }
      noteService = noteServiceForRequest(req, noteMapScope.dirKey);
      let effectiveTarget: NoteChatTarget = candidate;
      if (candidate.kind === "existing") {
        if (!candidate.nodeId || !candidate.noteUid) {
          return reply.code(400).send({ error: "已有笔记目标必须包含 nodeId 和 noteUid" });
        }
        const nodeId = candidate.nodeId;
        const noteUid = candidate.noteUid;
        try {
          const snapshot = await noteService.readNote(nodeId, noteUid);
          if (snapshot.revision !== candidate.revision) {
            return reply.code(409).send({
              code: "NOTE_CONFLICT",
              message: "笔记版本已变化，请重新打开笔记后再发送",
              currentRevision: snapshot.revision,
            });
          }
          if (candidate.selection && !isValidNoteSelection(snapshot.markdown, candidate.selection)) {
            req.log.warn({ userId, nodeId, selection: candidate.selection }, "chat: note selection is invalid for the bound manuscript");
            return reply.code(400).send({ code: "INVALID_NOTE", message: "选区超出当前笔记正文范围或切开了代理对，请重新选择" });
          }
          const forcedReadOnly = candidate.readOnly || snapshot.linkSourceId !== null || !snapshot.canWrite;
          // 用户本轮原文明确要求“整篇重写/覆盖原文”时，页面级 append 升级为 rewrite 授权；
          // 选区（replace-selection）等其他意图不受影响。
          effectiveTarget = {
            ...candidate,
            intent: resolveMessageNoteIntent(candidate.intent, body.message),
            readOnly: forcedReadOnly,
          };
          boundNoteContext = {
            nodeId,
            noteUid,
            revision: snapshot.revision,
            title: snapshot.label || nodeId,
            ...(forcedReadOnly ? { readOnly: true } : {}),
          };
        } catch (error) {
          if (error instanceof NoteServiceError) {
            req.log.warn({ userId, nodeId, code: error.code, err: error.message }, "chat: noteTarget could not be bound");
            return reply.code(error.status).send({ code: error.code, message: error.message });
          }
          req.log.error({ userId, nodeId, err: error }, "chat: noteTarget binding failed unexpectedly");
          return reply.code(503).send({ code: "NOTE_RECOVERY_REQUIRED", message: "无法确认笔记目标，请稍后重试" });
        }
      }
      noteWiring = createNoteToolWiring(
        noteService,
        effectiveTarget,
        activeSessionId ?? null,
        imageInputs.map((input) => input.meta),
      );
    } else if (rawCurrentContext?.note && noteMapScope) {
      // 当前笔记槽位：即使笔记 tab 未激活（最近打开/从列表选），也按 nodeId + noteUid 绑定为本轮笔记目标。
      // revision 校验沿用现有语义：带 revision 且不一致 → 409；不带 revision（未打开编辑器）→ 以服务端最新快照为准。
      noteService = noteServiceForRequest(req, noteMapScope.dirKey);
      const ctxNote = rawCurrentContext.note;
      let ctxSnapshot: Awaited<ReturnType<NoteService["readNote"]>> | null = null;
      try {
        ctxSnapshot = await noteService.readNote(ctxNote.nodeId, ctxNote.noteUid);
      } catch (error) {
        req.log.warn(
          { userId, nodeId: ctxNote.nodeId, noteUid: ctxNote.noteUid, err: error instanceof Error ? error.message : String(error) },
          "chat: current_context note unavailable; dropping note slot",
        );
      }
      if (ctxSnapshot) {
        if (ctxNote.revision && ctxSnapshot.revision !== ctxNote.revision) {
          req.log.warn(
            { userId, nodeId: ctxNote.nodeId, expectedRevision: ctxNote.revision, currentRevision: ctxSnapshot.revision },
            "chat: current_context note revision conflict",
          );
          return reply.code(409).send({
            code: "NOTE_CONFLICT",
            message: "笔记版本已变化，请重新打开笔记后再发送",
            currentRevision: ctxSnapshot.revision,
          });
        }
        const noteNode = await mapService.readNode(userId, ctxNote.nodeId).catch(() => null);
        if (!noteNode || noteNode.node_type !== "page:note") {
          req.log.warn({ userId, nodeId: ctxNote.nodeId }, "chat: current_context note is not a page:note node; dropping note slot");
        } else {
          const forcedReadOnly = ctxNote.readOnly === true || ctxSnapshot.linkSourceId !== null || !ctxSnapshot.canWrite;
          const effectiveTarget: NoteChatTarget = {
            kind: "existing",
            nodeId: ctxNote.nodeId,
            noteUid: ctxNote.noteUid,
            revision: ctxSnapshot.revision,
            source: "page",
            intent: resolveMessageNoteIntent("append", body.message),
            readOnly: forcedReadOnly,
            requestId: randomUUID(),
          };
          boundNoteContext = {
            nodeId: ctxNote.nodeId,
            noteUid: ctxNote.noteUid,
            revision: ctxSnapshot.revision,
            title: ctxSnapshot.label || noteNode.label || ctxNote.title,
            ...(forcedReadOnly ? { readOnly: true } : {}),
          };
          noteWiring = createNoteToolWiring(
            noteService,
            effectiveTarget,
            activeSessionId ?? null,
            imageInputs.map((input) => input.meta),
          );
        }
      }
    } else if (noteMapScope) {
      noteService = noteServiceForRequest(req, noteMapScope.dirKey);
      noteWiring = createNoteToolWiring(
        noteService,
        null,
        activeSessionId ?? null,
        imageInputs.map((input) => input.meta),
      );
    }

    // SSE headers
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      // Tell nginx/reverse proxies to NOT buffer this response.
      // Without this header, nginx's default proxy_buffering accumulates
      // SSE chunks and only flushes when its buffer fills (~4-8KB),
      // causing "all text appears at once after long delay" behavior.
      "X-Accel-Buffering": "no",
    });

    // Abort stream when client disconnects. In Node 20 `IncomingMessage#close`
    // fires once the request body is fully consumed, so it cannot be used
    // alone to detect a later client disconnect of an SSE response. Watch the
    // response close/aborted events and the underlying socket instead.
    const streamAbortController = new AbortController();
    let clientDisconnected = false;
    const onClientClose = () => {
      if (clientDisconnected) return;
      clientDisconnected = true;
      req.log.info({ userId, sessionId: activeSessionId }, "[abort] chat: client connection closed");
      streamAbortController.abort();
    };
    const onRequestAborted = () => {
      if (!req.raw.complete) onClientClose();
    };
    const onResponseClose = () => {
      if (!reply.raw.writableEnded) onClientClose();
    };
    const responseSocket = reply.raw.socket;
    const onSocketClose = () => {
      if (!reply.raw.writableEnded) onClientClose();
    };
    req.raw.on("close", onRequestAborted);
    req.raw.on("aborted", onClientClose);
    reply.raw.on("close", onResponseClose);
    responseSocket?.on("close", onSocketClose);

    // Normalize active page (single active tab snapshot). Accepts both snake and camel.
    const rawActivePage = (body as Record<string, unknown>).active_page ?? (body as Record<string, unknown>).activePage ?? null;
    const activePage = normalizeActivePage(rawActivePage);

    // Normalize current_context (three slots) against the real request scope/map nodes.
    let currentContext: CurrentUiContext | undefined;
    if (rawCurrentContext) {
      const ctxPage = await normalizeCurrentContextPage(userId, mapService, rawCurrentContext.page ?? null, "page");
      let ctxExam = await normalizeCurrentContextPage(userId, mapService, rawCurrentContext.exam ?? null, "exam");
      if (!ctxExam && rawCurrentContext.page) {
        ctxExam = await normalizeCurrentContextPage(userId, mapService, rawCurrentContext.page, "exam");
      }
      currentContext = {
        note: boundNoteContext,
        page: ctxPage,
        exam: ctxExam,
      };
    }

    // Pre-generate userStepId so DebugSteps can reference it
    const userStepId = replayLogService.generateUserStepId();

    // Set true the moment the first write tool completes (via onWriteTool callback).
    // More reliable than the `done` event's had_write_tool field, which is missing
    // on cancel/error/disconnect. Used for git-commit decision AND revision bump.
    let turnHadWrite = false;

    // P0-2：与 agent-flow 实际生效值一致（会话覆盖优先；agent-flow 内会重算，此处仅保持一致性）。
    const effectiveLlm = await resolveSessionEffectiveLlm(configService, chatService, {
      configUserId: settingsKey, chatUserId: userId, sessionId: activeSessionId,
    });

    const agentInput: AgentFlowInput = {
      userId,
      userMessage: body.message,
      selectedNodeId: body.selected_node_id,
      activePage,
      ...(currentContext ? { currentContext } : {}),
      ...(selectionContextList ? { selectionContexts: selectionContextList } : {}),
      ...(imageInputs.length > 0 ? { imageInputs } : {}),
      ...(noteWiring ? { noteTools: noteWiring } : {}),
      dataDir,
      llmConfig: effectiveLlm.config,
      sessionId: activeSessionId,
      gitStateService,
      replayLogService,
      enableDebugCommits: config.enableDebugCommits,
      userStepId,
      introGenerationMode: await resolveIntroGenerationMode(configService, settingsKey),
      reviewAnimationMode: await resolveReviewAnimationMode(configService, settingsKey),
      // S6.3：后置 HTML 校验是否要求 data-viz-intent（按同一开关条件化）
      visualReviewMode: (await configService.readConfig(settingsKey)).content_gen?.visual_review_mode ?? "auto",
      pageGenerationStyle: await resolvePageGenerationStyle(configService, settingsKey),
      // S4/S5：视觉审核后置钩子。**在这里组装**（组合根），agent-flow 只拿一个回调，
      // 因此 agent-flow 不 import 浏览器/pipeline，单测天然零开销。
      // 组装复用 `pipeline/build-hook.ts` —— 与**批量路径同一份门禁逻辑**，避免两边漂移。
      // 方案一：传入会话生效模型，允许审核发现 high/medium 后自动修复并复验。
      visualReview: await buildVisualReviewHookFor(
        dataDir, userId, settingsKey, configService, req.log, effectiveLlm.config, activeSessionId ?? null,
      ),
      // Phase6：旧 batchMode 早返与 guidedLearning 整组装配已删。长程/系统学习一律走
      // Skill 路（skillBatch 常开，LLM 自主激活；手动开关字段见 shared config V13 迁移）。
      skillBatch: true,
      abortSignal: streamAbortController.signal,
      timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
      // M8 S-N2：共享锁单例透传 → batch 工具 deps → startBatchJob → 终态唤醒分支。
      // 缺席即禁用唤醒（只回推）；此处恒在场（ctx.mapService 即 app.mapService）。
      mapService,
      // Learn "writes happened" the moment the first write tool completes —
      // independent of whether `done` is ever received (cancel/error/disconnect
      // may abort before done). Used to bump map revision on ALL termination paths.
      onWriteTool: () => { turnHadWrite = true; },
      // Feed the debug dashboard's live turn registry. The agent flow emits
      // start/phase/round/end events; we translate them into registry mutations
      // so /api/debug/turns can answer "which turn is on which step right now".
      onTurnLifecycle: (event, payload) => {
        const { traceId } = payload;
        if (event === "start") {
          turnTraceId = traceId;
          turnStartedMs = Date.now();
          // Late-arriving traceId (agent-flow start) — makes the turn
          // addressable by traceId on the debug page as well.
          turnEntry.attachTraceId(traceId);
          turnRegistry.startTurn({
            traceId,
            userId,
            sessionId: payload.sessionId ?? activeSessionId ?? null,
            userMessage: payload.userMessage ?? body.message,
            lockAcquiredAt: payload.lockAcquiredAt ?? null,
          });
          if (payload.phase) {
            turnRegistry.updateTurn(traceId, { phase: payload.phase });
          }
        } else if (event === "phase") {
          turnRegistry.updateTurn(traceId, {
            phase: payload.phase,
            currentToolName: payload.currentToolName,
            lastToolDurationMs: payload.lastToolDurationMs,
          });
        } else if (event === "round") {
          if (payload.roundIndex !== undefined) {
            turnRegistry.updateTurn(traceId, { roundIndex: payload.roundIndex });
          }
        } else if (event === "step_timing") {
          // Fine-grained per-step breakdown (incl. llm_stream_receive_ms) from
          // agent-flow. Append to the turn's steps[] for /api/debug/turns + trace.
          if (payload.stepTiming) {
            turnRegistry.appendStepTiming(traceId, payload.stepTiming);
          }
        } else if (event === "end") {
          finishDebugTurn(traceId, payload.phase === "error");
        }
      },
    };

    // Pre-prompt git commit — snapshot state before processing. Done INSIDE the
    // write lock below so the snapshot is consistent with the turn's writes and
    // no concurrent operation can mutate data between snapshot and turn.
    let preCommitHash: string | null = null;

    let traceId: string | undefined;
    let toolCallCount = 0;
    const updatedNodes: string[] = [];

    // Turn-level phase timing (measured locally in chat-send-routes.ts; the per-step
    // breakdown lives in turnRegistry.steps). turnTraceId is captured from the
    // agent-flow "start" lifecycle event (available before done). endedSteps is
    // captured at "end" (turnRegistry deletes the turn there, so we snapshot).
    let turnTraceId: string | undefined;
    let endedSteps: import("../agents/turn-timing-types.js").StepTimingBreakdown[] | null = null;
    const phaseMs = { lockWait: 0 as number, preCommit: 0 as number, postCommit: 0 as number, replayLog: 0 as number };
    let turnStartedMs = 0;

    function finishDebugTurn(id: string, failed: boolean): void {
      // A nested skill run shares its parent's trace. Only the first end owns the steps.
      const steps = turnRegistry.getSteps(id);
      if (!steps) return;
      endedSteps = steps;
      if (failed) turnRegistry.updateTurn(id, { phase: "error" });
      turnRegistry.endTurn(id);
    }

    // Application-layer abort channel (activeTurnRegistry): register this turn
    // AFTER the agentInput awaits above (resolveSessionEffectiveLlm etc.) —
    // registering earlier would leak the entry if one of those awaits threw
    // before the lock-wait try/catch (dispose() runs on every terminal path
    // below, but never on a reject that escapes the handler). Still BEFORE
    // the write-lock wait, so an explicit POST /api/chat/:userId/abort can
    // cancel this turn even while it is queued behind another operation.
    // traceId is attached when agent-flow emits its "start" lifecycle event;
    // dispose() runs on every terminal path below.
    const turnEntry = activeTurnRegistry.register({
      userId,
      sessionId: activeSessionId ?? null,
      controller: streamAbortController,
    });

    // Acquire the per-user write lock for the entire turn (pre-commit → agent
    // flow → post-commit). This serializes this turn against other chat turns,
    // direct REST edits, and git reverts — scheme B's coarse-grained pessimistic
    // lock. The lock is reentrant, so the agent's own writeNode/withWriteLock
    // calls inside the turn run directly without self-deadlock.
    //
    // Wait timeout is 60s: if another turn/edit/revert holds the lock longer
    // than that, this request gives up with a lock_timeout event (the SSE
    // connection is the "queue slot" while waiting — frontend shows "排队中").
    // Once acquired, the turn runs to completion with no execution timeout
    // (long agent turns are fine; the 60s is a queue give-up, not a hold cap).
    const CHAT_LOCK_TIMEOUT_MS = 60_000;
    let lockAcquired = false;
    const lockWaitStartMs = Date.now();
    try {
      await runSessionTurn(
        userId,
        activeSessionId ?? null,
        async (sessionTurnLease) => {
          lockAcquired = true;
          // Turn started executing — status polling (GET /turn) flips queued→running.
          turnEntry.markRunning();
          phaseMs.lockWait = Date.now() - lockWaitStartMs;
          // The entire fn body (preCommit → agent flow → postCommit → replay log)
          // runs under the write lock. ANY error here must still emit a terminal
          // SSE event (error+done) so the client doesn't hang. The outer try below
          // (in withWriteLockTimed's caller) does NOT cover this — it only handles
          // lock-acquire failures — so we wrap the body here.
          try {
            const preCommitStart = Date.now();
            const preCommit = await gitStateService.autoCommitIfAvailable(userId, `pre-prompt: ${body.message.slice(0, 80)}`);
            preCommitHash = preCommit?.fullHash ?? null;
            phaseMs.preCommit = Date.now() - preCommitStart;

            for await (const event of executeAgentFlow({ ...agentInput, sessionTurnLease })) {
              reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);

              // Collect metadata for replay log
              if (event.type === "tool_call_end") {
                toolCallCount++;
              }
              if (event.type === "done") {
                traceId = typeof event.trace_id === "string" ? event.trace_id : turnTraceId;
                if (event.error && traceId) turnRegistry.updateTurn(traceId, { phase: "error" });
                if ((event as any).updated_nodes) {
                  updatedNodes.push(...(event as any).updated_nodes);
                }
                // OR with the done event's flag as a defensive backstop; the
                // onWriteTool callback is the primary signal (fires earlier, and
                // on paths where done is never received).
                turnHadWrite = turnHadWrite || ((event as any).had_write_tool ?? false);
              }
            }

            // Bump map content revision if any write tool ran this turn. Placed
            // inside the lock + after the agent flow so it fires on normal
            // completion — letting polling clients refresh to the persisted state.
            if (turnHadWrite) {
              mapService.bumpRevision(userId);
            }

            // Post-prompt git commit + replay log entry.
            // Skip autoCommit when no write tool was called (git.status() would be a no-op).
            let postCommitHash: string | null;
            if (turnHadWrite) {
              const postCommitStart = Date.now();
              const postCommit = await gitStateService.autoCommitIfAvailable(userId, `post-prompt: ${body.message.slice(0, 80)}`);
              postCommitHash = postCommit?.fullHash ?? null;
              phaseMs.postCommit = Date.now() - postCommitStart;
            } else {
              postCommitHash = preCommitHash;
            }
            const replayStart = Date.now();
            await replayLogService.appendUserStep(userId, {
              step_id: userStepId,
              step_type: "user",
              trace_id: traceId ?? "unknown",
              pre_commit_hash: preCommitHash,
              post_commit_hash: postCommitHash,
              user_message: body.message,
              selected_node_id: body.selected_node_id ?? null,
              llm_model: (await resolveSessionEffectiveLlm(configService, chatService, {
                configUserId: settingsKey, chatUserId: userId, sessionId: activeSessionId,
              })).config.model,
              timestamp: new Date().toISOString(),
              tool_call_count: toolCallCount,
              updated_nodes: updatedNodes,
            });
            phaseMs.replayLog = Date.now() - replayStart;

            // M7-T6：turn 结束刷新会话派生视图（fail-soft：派生失败只告警，
            // 永不阻断 turn；后台 batch 行由读端点水位懒补覆盖）。
            if (activeSessionId) {
              try {
                await rebuildSessionStats(dataDir, userId, activeSessionId);
              } catch (err) {
                req.log.warn({ userId, sessionId: activeSessionId, err },
                  "chat: cache-stats refresh failed (fail-soft)");
              }
            }
          } catch (err) {
            // Covers: agent-flow SSE errors, preCommit/postCommit git failures,
            // appendUserStep IO failures, and any other post-flow error. The agent
            // flow may have already streamed a `done` event (in which case the
            // client already terminated normally); we still log and, for non-agent
            // errors, emit an error+done so the client learns the turn is over.
            // Guard against double-terminating: only emit if the agent flow hasn't
            // already sent a done (traceId set means done was received).
            const agentAlreadyDone = traceId !== undefined;
            if (!agentAlreadyDone) {
              // Agent flow never completed (errored before/ during) OR pre/post
              // flow threw before agent flow could emit done.
              const isTimeout = err instanceof Error && (err.name === "AbortError" || /timeout|timed out/i.test(err.message));
              const errorType = err instanceof LlmProxyError ? "proxy_error" : isTimeout ? "timeout" : "provider_error";
              const content = err instanceof LlmProxyError ? err.message
                : isTimeout ? `请求超时，AI服务${DEFAULT_TIMEOUT_SECONDS}秒内未返回数据，请稍后重试`
                : "AI 服务初始化失败，请检查模型设置或稍后重试。";
              req.log.error({ userId, traceId: turnTraceId, err }, "chat: turn failed inside write lock");
              // Tool/model setup can throw after the user message and lifecycle start,
              // but before the stream's try/finally. Persist BEFORE done triggers sync.
              if (turnTraceId && activeSessionId) {
                finishDebugTurn(turnTraceId, true);
                await chatService.appendMessage(userId, activeSessionId, {
                  role: "assistant", status: "error", content: `**错误**: ${content}`, ts: new Date().toISOString(),
                }).catch(saveErr => req.log.error({ err: saveErr, traceId: turnTraceId }, "chat: error message save failed"));
                await appendTraceLog(dataDir, userId, turnTraceId, {
                  trace_id: turnTraceId, event: "error", errorType, error: content,
                }, { agentId: activeSessionId, kind: "main", sessionId: activeSessionId })
                  .catch(traceErr => req.log.warn({ err: traceErr, traceId: turnTraceId }, "chat: error trace failed"));
              }
              reply.raw.write(`data: ${JSON.stringify({ type: "error", content, errorType })}\n\n`);
              reply.raw.write(`data: ${JSON.stringify({ type: "done", error: true, trace_id: turnTraceId ?? "unknown" })}\n\n`);
            } else {
              // Agent flow already emitted done, but a post-flow step (postCommit,
              // appendUserStep) failed. The client has terminated normally; log the
              // error server-side for diagnosis (don't confuse the client with a
              // late error after done).
              req.log.error({ userId, message: body.message.slice(0, 100), err, lockReleasedByFinally: true }, "chat: post-flow step failed after agent flow done");
            }
          }
        },
        {
          timeoutMs: CHAT_LOCK_TIMEOUT_MS,
          holderId: activeSessionId,
          // Application-layer abort channel: an explicit abort request (or a
          // client disconnect observed via req.raw close) while this turn is
          // still queued removes it from the queue and rejects here with
          // AbortError — handled in the catch below (立即 error+done).
          signal: streamAbortController.signal,
          onWait: (holder) => {
            // Same physical session is busy — tell the client it's queued.
            reply.raw.write(`data: ${JSON.stringify({
              type: "queued",
              holder_session_id: holder?.sessionId ?? null,
              message: holder?.sessionId
                ? `该会话正在进行上一轮回复（${holder.sessionId.slice(0, 8)}），已排队等待…`
                : "其他操作正在进行，已排队等待…",
            })}\n\n`);
          },
        },
      );
    } catch (err) {
      // Lock acquire timed out (LockAcquireTimeoutError) — never held the lock.
      if (!lockAcquired && err instanceof LockAcquireTimeoutError) {
        req.log.warn({ userId, sessionId: activeSessionId, waitMs: err.waitMs, holder: err.holder }, "chat: write lock acquire timed out");
        try {
          reply.raw.write(`data: ${JSON.stringify({
            type: "error",
            content: "其他会话正在修改数据，等待超时，请稍后重试",
            errorType: "lock_timeout",
            holder_session_id: err.holder?.sessionId ?? null,
          })}\n\n`);
          reply.raw.write(`data: ${JSON.stringify({ type: "done", error: true, trace_id: "unknown" })}\n\n`);
        } catch (writeErr) {
          req.log.warn({ userId, err: writeErr }, "chat: SSE write failed on lock_timeout (client may be gone)");
        }
      } else if (!lockAcquired && err instanceof Error && err.name === "AbortError") {
        // Application-layer abort while queued (explicit POST /chat/abort, or
        // client disconnect via req.raw close). The waiter removed itself from
        // the lock queue inside withWriteLockTimed; terminate the SSE stream
        // immediately — do NOT wait for the current holder / the 60s timeout.
        req.log.info({ userId, sessionId: activeSessionId }, "chat: turn aborted while queued (application-layer abort)");
        try {
          reply.raw.write(`data: ${JSON.stringify({ type: "error", content: "已停止", errorType: "aborted" })}\n\n`);
          reply.raw.write(`data: ${JSON.stringify({ type: "done", error: true, trace_id: "unknown" })}\n\n`);
        } catch (writeErr) {
          // Client already gone (e.g. page closed then abort raced) — nothing
          // to deliver; the turn is still cancelled, which is the point.
          req.log.warn({ userId, err: writeErr }, "chat: SSE write failed on queued-abort (client gone)");
        }
      } else if (!lockAcquired) {
        // Unexpected error before acquiring — surface as generic error.
        req.log.error({ userId, err }, "chat: write lock acquire failed unexpectedly");
        reply.raw.write(`data: ${JSON.stringify({
          type: "error",
          content: "Internal server error",
          errorType: "provider_error",
        })}\n\n`);
        reply.raw.write(`data: ${JSON.stringify({ type: "done", error: true, trace_id: "unknown" })}\n\n`);
      }
      // If lockAcquired is true, the error happened inside fn — but fn has its
      // own try/catch (above) that emits error+done on every failure path, so by
      // the time we reach here fn has already terminated the SSE stream. Nothing
      // more to do. (If this branch ever runs with lockAcquired=true, it means fn
      // itself threw in a way its catch didn't cover — a bug worth investigating,
      // but the lock is already released by withWriteLockTimed's finally.)
      if (lockAcquired) {
        // Diagnostic log: fn's catch should have handled this. If we ever land
        // here, the SSE stream may be missing a terminal event. The lock is
        // already released (runHolding finally), but record the escaped error
        // so a stuck-client incident is traceable to its cause.
        req.log.error({ userId, sessionId: activeSessionId, err, lockReleasedByFinally: true },
          "chat: error escaped fn's try/catch (lockAcquired=true) — investigate");
      }
    }

    req.raw.removeListener("close", onRequestAborted);
    req.raw.removeListener("aborted", onClientClose);
    reply.raw.removeListener("close", onResponseClose);
    responseSocket?.removeListener("close", onSocketClose);
    // Turn is over (done/error/abort/lock-timeout — every path above converges
    // here). Remove the turn from the abort registry so a later abort request
    // for the same session does NOT hit this stale controller.
    turnEntry.dispose();
    // Turn timing: persist the full breakdown to trace.jsonl. endedSteps (per-step,
    // incl. llm_stream_receive_ms) was snapshotted at the agent-flow "end" event;
    // phaseMs (turn-level lock_wait/pre_commit/post_commit/replay_log) was measured
    // locally. Fire-and-forget - must not block the SSE close.
    if (turnTraceId && endedSteps) {
      void appendTraceLog(dataDir, userId, turnTraceId, {
        trace_id: turnTraceId,
        event: "turn_timing",
        total_ms: turnStartedMs ? Date.now() - turnStartedMs : null,
        phase_timings: {
          lock_wait_ms: phaseMs.lockWait || null,
          pre_commit_ms: phaseMs.preCommit || null,
          agent_flow_ms: null,
          post_commit_ms: phaseMs.postCommit || null,
          replay_log_ms: phaseMs.replayLog || null,
        },
        steps: endedSteps,
        // M7-T1：turn_timing 进主 agent 文件（activeSessionId 即主 agentId；
        // turn 未知不填，聚合期经 turn_trace_id 归位）。否则每 turn 漏一个 legacy 文件。
      }, activeSessionId ? { agentId: activeSessionId, kind: "main", sessionId: activeSessionId } : undefined).catch((err) => {
        logWarn("chat: failed to append turn_timing to trace", {
          traceId: turnTraceId, err: err instanceof Error ? err.message : String(err),
        });
      });
    }

    reply.raw.end();
  });

  // --- Helper functions (显式传入共享配置服务与键，避免闭包捕获旧布局实例) ---
  // 注：旧本地 resolveEffectiveLlmConfig 已删（P0-2 起统一走 session-llm-resolver）。

  async function resolveIntroGenerationMode(service: ConfigService, key: string): Promise<"simple" | "single-file"> {
    try {
      const userConfig = await service.readConfig(key);
      return userConfig.content_gen?.intro_generation_mode ?? "simple";
    } catch {
      return "simple";
    }
  }

  async function resolveReviewAnimationMode(service: ConfigService, key: string): Promise<"off" | "auto" | "always"> {
    try {
      const userConfig = await service.readConfig(key);
      return userConfig.content_gen?.review_animation_mode ?? "auto";
    } catch {
      return "auto";
    }
  }

  async function resolvePageGenerationStyle(service: ConfigService, key: string): Promise<"diagram" | "animation"> {
    try {
      const userConfig = await service.readConfig(key);
      return userConfig.content_gen?.page_generation_style ?? "diagram";
    } catch {
      return "diagram";
    }
  }

  /**
   * S4/S5：组装视觉审核钩子（**复用共享实现**，与批量路径同一份门禁逻辑）。
   *
   * 方案一（2026-12）：传入会话生效模型，启用审核后的自动修复 + 复验。
   * 修复由独立 review 子代理执行（只改审核发现的 high/medium 问题），
   * 改完重新截图再调 critic 核对；用户界面会收到 `fixed` / `issues-remain`
   * 结果横幅（不再永久停在"发现 N 个未解决的问题"）。
   * quiz/exercise 仍由钩子按 node_type 降级为只报告不修。
   */
  async function buildVisualReviewHookFor(
    dataDir: string,
    mapDirKey: string,
    settingsKey: string,
    service: ConfigService,
    log: { warn: (obj: Record<string, unknown>, msg: string) => void },
    fixLlmConfig: LLMConfig,
    sessionId: string | null,
  ) {
    const { buildVisualReviewHook } = await import("../agents/visual-review/pipeline/build-hook.js");
    return buildVisualReviewHook({
      userId: mapDirKey,
      configUserId: settingsKey,
      dataDir,
      configService: service,
      fixLlmConfig,
      sessionId,
      warn: (obj, msg) => log.warn(obj, msg),
    });
  }

  /**
   * Phase6 存档注：旧 resolveBatchMode / resolveGuidedLearning 已删。
   * content_gen.batch_mode / guided_learning 字段见 shared config V13 迁移（删除 + lazy 洗数据）；
   * 路由不再读取，残留值被 zod 丢弃。长程/系统学习一律走 Skill 路（skillBatch 常开）。
   */
}
