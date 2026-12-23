import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  NoteCreateRequestSchema,
  NoteSaveRequestSchema,
  NoteSaveVersionRequestSchema,
  NoteImageCancelRequestSchema,
  NoteImageStageRequestSchema,
  NoteProposalApplyRequestSchema,
  NoteRestoreRequestSchema,
  NoteSummaryFromMessageRequestSchema,
} from "@knowledge-world/shared";
import { isValidNodeId } from "../agents/path-guard.js";
import { generateNoteSummary, NOTE_SUMMARY_MODE_LABELS } from "../agents/note-summary.js";
import { NoteServiceError } from "../services/notes/note-service.js";
import type { NoteService } from "../services/notes/note-service.js";
import { resolveSessionEffectiveLlm } from "../services/session-llm-resolver.js";
import { noteServiceForRequest } from "./note-service-factory.js";
import { markMapScoped, requestChatService, requestConfigService, scopedRoute } from "./request-scope.js";

const REQUEST_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function noteRoutes(app: FastifyInstance): Promise<void> {
  markMapScoped(app);

  scopedRoute(app, "post", "/api/map/:userId/notes", async (req, reply) => {
    const { userId: dirKey } = req.params as { userId: string };
    const parsed = NoteCreateRequestSchema.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, "INVALID_NOTE", "Invalid note creation request");
    try {
      return reply.code(201).send(await serviceFor(req, dirKey).createNote(parsed.data));
    } catch (err) {
      return handleError(req, reply, err, parsed.data.requestId, undefined);
    }
  });

  scopedRoute(app, "get", "/api/map/:userId/nodes/:nodeId/note", async (req, reply) => {
    const { userId: dirKey, nodeId } = req.params as { userId: string; nodeId: string };
    if (!isValidNodeId(nodeId)) return sendError(reply, 400, "INVALID_NOTE", "Invalid node id");
    const query = req.query as { expectedNoteUid?: unknown };
    const expectedNoteUid = typeof query.expectedNoteUid === "string" ? query.expectedNoteUid : undefined;
    try {
      return await serviceFor(req, dirKey).readNote(nodeId, expectedNoteUid);
    } catch (err) {
      return handleError(req, reply, err, undefined, nodeId);
    }
  });

  scopedRoute(app, "get", "/api/map/:userId/nodes/:nodeId/note/revision", async (req, reply) => {
    const { userId: dirKey, nodeId } = req.params as { userId: string; nodeId: string };
    const query = req.query as { noteUid?: unknown };
    if (!isValidNodeId(nodeId) || typeof query.noteUid !== "string") {
      return sendError(reply, 400, "INVALID_NOTE", "noteUid and a valid node id are required");
    }
    try {
      return await serviceFor(req, dirKey).readRevision(nodeId, query.noteUid);
    } catch (err) {
      return handleError(req, reply, err, undefined, nodeId);
    }
  });

  app.post("/api/map/:userId/nodes/:nodeId/note/uploads", { bodyLimit: 30 * 1024 * 1024 }, async (req, reply) => {
    const { userId: dirKey, nodeId } = req.params as { userId: string; nodeId: string };
    if (!isValidNodeId(nodeId)) return sendError(reply, 400, "INVALID_NOTE", "Invalid node id");
    const parsed = NoteImageStageRequestSchema.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, "INVALID_NOTE", "Invalid note image request");
    try {
      return reply.code(201).send(await serviceFor(req, dirKey).stageImage(nodeId, parsed.data));
    } catch (err) {
      return handleError(req, reply, err, parsed.data.requestId, nodeId);
    }
  });

  scopedRoute(app, "delete", "/api/map/:userId/nodes/:nodeId/note/uploads/:uploadId", async (req, reply) => {
    const { userId: dirKey, nodeId, uploadId } = req.params as { userId: string; nodeId: string; uploadId: string };
    if (!isValidNodeId(nodeId)) return sendError(reply, 400, "INVALID_NOTE", "Invalid node id");
    const parsed = NoteImageCancelRequestSchema.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, "INVALID_NOTE", "Invalid note image cancellation request");
    try {
      await serviceFor(req, dirKey).cancelImage(nodeId, parsed.data, uploadId);
      return reply.code(200).send({ ok: true });
    } catch (err) {
      return handleError(req, reply, err, undefined, nodeId);
    }
  });

  scopedRoute(app, "get", "/api/map/:userId/nodes/:nodeId/note/assets/:fileName", async (req, reply) => {
    const { userId: dirKey, nodeId, fileName } = req.params as { userId: string; nodeId: string; fileName: string };
    const query = req.query as { noteUid?: unknown; commit?: unknown };
    if (!isValidNodeId(nodeId) || typeof query.noteUid !== "string") {
      return sendError(reply, 400, "INVALID_NOTE", "noteUid and a valid node id are required");
    }
    try {
      const service = serviceFor(req, dirKey);
      const image = typeof query.commit === "string"
        ? await service.readHistoryAsset(nodeId, query.noteUid, query.commit, fileName)
        : await service.readAsset(nodeId, query.noteUid, fileName);
      return reply.header("Cache-Control", "no-store").type(image.mediaType).send(image.bytes);
    } catch (err) {
      return handleError(req, reply, err, undefined, nodeId);
    }
  });
  scopedRoute(app, "put", "/api/map/:userId/nodes/:nodeId/note", async (req, reply) => {
    const { userId: dirKey, nodeId } = req.params as { userId: string; nodeId: string };
    if (!isValidNodeId(nodeId)) return sendError(reply, 400, "INVALID_NOTE", "Invalid node id");
    const parsed = NoteSaveRequestSchema.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, "INVALID_NOTE", "Invalid note save request");
    try {
      return await serviceFor(req, dirKey).saveNote(nodeId, parsed.data);
    } catch (err) {
      return handleError(req, reply, err, parsed.data.requestId, nodeId);
    }
  });

  scopedRoute(app, "get", "/api/map/:userId/notes/operations/:requestId", async (req, reply) => {
    const { userId: dirKey, requestId } = req.params as { userId: string; requestId: string };
    if (!REQUEST_ID_RE.test(requestId)) return sendError(reply, 400, "INVALID_NOTE", "Invalid request id");
    try {
      return await serviceFor(req, dirKey).getOperation(requestId);
    } catch (err) {
      return handleError(req, reply, err, requestId, undefined);
    }
  });

  scopedRoute(app, "get", "/api/map/:userId/nodes/:nodeId/note/history", async (req, reply) => {
    const { userId: dirKey, nodeId } = req.params as { userId: string; nodeId: string };
    const query = req.query as { noteUid?: unknown; cursor?: unknown };
    if (!isValidNodeId(nodeId) || typeof query.noteUid !== "string") {
      return sendError(reply, 400, "INVALID_NOTE", "noteUid and a valid node id are required");
    }
    const cursor = typeof query.cursor === "string" && query.cursor.length > 0 ? query.cursor : null;
    try {
      return await serviceFor(req, dirKey).listHistory(nodeId, query.noteUid, cursor);
    } catch (err) {
      return handleError(req, reply, err, undefined, nodeId);
    }
  });

  scopedRoute(app, "get", "/api/map/:userId/nodes/:nodeId/note/history/:commit", async (req, reply) => {
    const { userId: dirKey, nodeId, commit } = req.params as { userId: string; nodeId: string; commit: string };
    const query = req.query as { noteUid?: unknown };
    if (!isValidNodeId(nodeId) || typeof query.noteUid !== "string") {
      return sendError(reply, 400, "INVALID_NOTE", "noteUid and a valid node id are required");
    }
    try {
      return await serviceFor(req, dirKey).readHistoryDetail(nodeId, query.noteUid, commit);
    } catch (err) {
      return handleError(req, reply, err, undefined, nodeId);
    }
  });

  scopedRoute(app, "post", "/api/map/:userId/nodes/:nodeId/note/versions", async (req, reply) => {
    const { userId: dirKey, nodeId } = req.params as { userId: string; nodeId: string };
    const parsed = NoteSaveVersionRequestSchema.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, "INVALID_NOTE", "Invalid note version request");
    try {
      return await serviceFor(req, dirKey).saveVersion(nodeId, parsed.data);
    } catch (err) {
      return handleError(req, reply, err, parsed.data.requestId, nodeId);
    }
  });

  scopedRoute(app, "post", "/api/map/:userId/nodes/:nodeId/note/restore", async (req, reply) => {
    const { userId: dirKey, nodeId } = req.params as { userId: string; nodeId: string };
    const parsed = NoteRestoreRequestSchema.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, "INVALID_NOTE", "Invalid note restore request");
    try {
      return await serviceFor(req, dirKey).restoreNote(nodeId, parsed.data);
    } catch (err) {
      const requestId = "requestId" in parsed.data ? parsed.data.requestId : undefined;
      return handleError(req, reply, err, requestId, nodeId);
    }
  });

  scopedRoute(app, "post", "/api/map/:userId/notes/summarize-message", async (req, reply) => {
    const { userId: dirKey } = req.params as { userId: string };
    const parsed = NoteSummaryFromMessageRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      req.log.warn({ userId: dirKey, issues: parsed.error.issues }, "note: summarize-message validation failed");
      return sendError(reply, 400, "INVALID_NOTE", "Invalid note summary request");
    }
    const input = parsed.data;
    try {
      const chatService = requestChatService(req);
      const session = await chatService.readSession(dirKey, input.sessionId);
      if (!session) {
        req.log.warn({ userId: dirKey, sessionId: input.sessionId }, "note: summarize-message source session missing");
        return sendError(reply, 404, "NOTE_NOT_FOUND", "原会话不存在或已删除");
      }
      const answer = session.messages.find((message) => message.id === input.answerId);
      if (!answer) {
        req.log.warn({ userId: dirKey, sessionId: input.sessionId, answerId: input.answerId }, "note: summarize-message source answer missing");
        return sendError(reply, 404, "NOTE_NOT_FOUND", "原回答不存在或已删除");
      }
      if (answer.role !== "assistant") {
        req.log.warn({ userId: dirKey, sessionId: input.sessionId, answerId: input.answerId }, "note: summarize-message source is not an assistant answer");
        return sendError(reply, 400, "INVALID_NOTE", "来源不是助手回答");
      }
      const answerText = typeof answer.content === "string" ? answer.content : "";
      if (!answerText.trim()) {
        req.log.warn({ userId: dirKey, sessionId: input.sessionId, answerId: input.answerId }, "note: summarize-message source answer is empty");
        return sendError(reply, 400, "INVALID_NOTE", "原回答没有可总结的内容");
      }
      if (input.selectedText !== undefined && !answerText.includes(input.selectedText)) {
        req.log.warn({ userId: dirKey, sessionId: input.sessionId, answerId: input.answerId }, "note: summarize-message selection is stale");
        return reply.code(409).send({
          code: "NOTE_CONFLICT",
          message: "所选内容已不在原回答中，请重新选择",
          requestId: input.requestId,
        });
      }
      const service = serviceFor(req, dirKey);
      const snapshot = await service.readNote(input.target.nodeId, input.target.noteUid);
      if (snapshot.linkSourceId || !snapshot.canWrite) {
        req.log.warn({ userId: dirKey, nodeId: input.target.nodeId }, "note: summarize-message target is read-only");
        return sendError(reply, 409, "NOTE_READ_ONLY", "当前笔记为只读，不能写入总结");
      }
      if (snapshot.revision !== input.target.baseRevision) {
        req.log.warn({ userId: dirKey, nodeId: input.target.nodeId }, "note: summarize-message base revision is stale");
        return reply.code(409).send({
          code: "NOTE_CONFLICT",
          message: "笔记已有新内容，请重新打开笔记后再试",
          currentRevision: snapshot.revision,
          requestId: input.requestId,
        });
      }
      const configCtx = requestConfigService(req);
      const effective = await resolveSessionEffectiveLlm(configCtx.service, chatService, {
        configUserId: configCtx.dirKey,
        chatUserId: dirKey,
        sessionId: input.sessionId,
      });
      const generated = await generateNoteSummary({
        llmConfig: effective.config,
        mode: input.mode,
        sourceText: input.selectedText ?? answerText,
        noteLabel: snapshot.label,
        userId: dirKey,
      });
      const proposedMarkdown = appendSummaryMarkdown(snapshot.markdown, generated.markdown);
      const applied = await service.applyAiEdit({
        requestId: input.requestId,
        nodeId: input.target.nodeId,
        noteUid: input.target.noteUid,
        baseRevision: input.target.baseRevision,
        proposedMarkdown,
        summary: `AI 总结 · ${NOTE_SUMMARY_MODE_LABELS[input.mode]}`,
        commitSummary: `AI 总结（${NOTE_SUMMARY_MODE_LABELS[input.mode]}）· ${snapshot.label}`,
      });
      return reply.code(200).send({
        mode: input.mode,
        markdown: generated.markdown,
        revision: applied.revision,
        commit: applied.commit,
        snapshot: applied.snapshot,
      });
    } catch (err) {
      if (err instanceof NoteServiceError) {
        return handleError(req, reply, err, input.requestId, input.target.nodeId);
      }
      req.log.error(
        { userId: dirKey, sessionId: input.sessionId, answerId: input.answerId, mode: input.mode, err },
        "note: summarize-message failed",
      );
      return reply.code(502).send({
        code: "NOTE_SUMMARY_FAILED",
        message: err instanceof Error ? `生成笔记总结失败：${err.message}` : "生成笔记总结失败，请稍后重试",
        requestId: input.requestId,
      });
    }
  });

  scopedRoute(app, "get", "/api/map/:userId/notes/proposals/:proposalId", async (req, reply) => {
    const { userId: dirKey, proposalId } = req.params as { userId: string; proposalId: string };
    try {
      return await serviceFor(req, dirKey).getProposal(proposalId);
    } catch (err) {
      return handleError(req, reply, err, undefined, undefined);
    }
  });

  scopedRoute(app, "post", "/api/map/:userId/notes/proposals/:proposalId/apply", async (req, reply) => {
    const { userId: dirKey, proposalId } = req.params as { userId: string; proposalId: string };
    const parsed = NoteProposalApplyRequestSchema.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, "INVALID_NOTE", "Invalid note proposal apply request");
    try {
      return await serviceFor(req, dirKey).applyProposal(proposalId, parsed.data);
    } catch (err) {
      return handleError(req, reply, err, parsed.data.requestId, undefined);
    }
  });

  scopedRoute(app, "post", "/api/map/:userId/notes/proposals/:proposalId/dismiss", async (req, reply) => {
    const { userId: dirKey, proposalId } = req.params as { userId: string; proposalId: string };
    try {
      return await serviceFor(req, dirKey).dismissProposal(proposalId);
    } catch (err) {
      return handleError(req, reply, err, undefined, undefined);
    }
  });
}

function serviceFor(req: FastifyRequest, dirKey: string): NoteService {
  return noteServiceForRequest(req, dirKey);
}

function handleError(
  req: FastifyRequest,
  reply: FastifyReply,
  err: unknown,
  requestId: string | undefined,
  nodeId: string | undefined,
) {
  if (err instanceof NoteServiceError) {
    return reply.code(err.status).send({ code: err.code, message: err.message, ...err.details });
  }
  req.log.error({ err, requestId, nodeId }, "note route failed");
  return sendError(reply, 503, "NOTE_RECOVERY_REQUIRED", "笔记操作未能确认，请先查询操作状态再重试");
}

function sendError(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ code, message });
}

function appendSummaryMarkdown(base: string, summary: string): string {
  const cleanSummary = summary.trim();
  if (!cleanSummary) return base;
  if (base.length === 0) return `${cleanSummary}\n`;
  const separator = base.endsWith("\n\n") ? "" : base.endsWith("\n") ? "\n" : "\n\n";
  return `${base}${separator}${cleanSummary}\n`;
}
