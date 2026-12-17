import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  NoteCreateRequestSchema,
  NoteProposalFromMessageRequestSchema,
  NoteProposalApplyRequestSchema,
  NoteRestoreRequestSchema,
  NoteSaveRequestSchema,
  NoteSaveVersionRequestSchema,
  NoteImageCancelRequestSchema,
  NoteImageStageRequestSchema,
} from "@knowledge-world/shared";
import { isValidNodeId } from "../agents/path-guard.js";
import { NoteServiceError } from "../services/notes/note-service.js";
import type { NoteService } from "../services/notes/note-service.js";
import { noteServiceForRequest } from "./note-service-factory.js";
import { markMapScoped, requestChatService, scopedRoute } from "./request-scope.js";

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

  scopedRoute(app, "post", "/api/map/:userId/notes/proposals/from-message", async (req, reply) => {
    const { userId: dirKey } = req.params as { userId: string };
    const parsed = NoteProposalFromMessageRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      req.log.warn({ userId: dirKey, issues: parsed.error.issues }, "note: from-message validation failed");
      return sendError(reply, 400, "INVALID_NOTE", "Invalid proposal from-message request");
    }
    const requestId = parsed.data.requestId;
    const sessionId = parsed.data.sessionId ?? parsed.data.session_id!;
    const answerId = parsed.data.answerId ?? parsed.data.answer_id!;
    const selectedText = parsed.data.selectedText ?? parsed.data.selected_text;
    try {
      const chatService = requestChatService(req);
      const session = await chatService.readSession(dirKey, sessionId);
      if (!session) {
        req.log.warn({ userId: dirKey, sessionId }, "note: from-message source session missing");
        return sendError(reply, 404, "NOTE_NOT_FOUND", "原会话不存在或已删除");
      }
      const answer = session.messages.find((message) => message.id === answerId);
      if (!answer) {
        req.log.warn({ userId: dirKey, sessionId, answerId }, "note: from-message source answer missing");
        return sendError(reply, 404, "NOTE_NOT_FOUND", "原回答不存在或已删除");
      }
      if (answer.role !== "assistant") {
        req.log.warn({ userId: dirKey, sessionId, answerId }, "note: from-message source is not an assistant answer");
        return sendError(reply, 400, "INVALID_NOTE", "来源不是助手回答");
      }
      const answerText = typeof answer.content === "string" ? answer.content : "";
      if (!answerText.trim()) {
        req.log.warn({ userId: dirKey, sessionId, answerId }, "note: from-message source answer is empty");
        return sendError(reply, 400, "INVALID_NOTE", "原回答没有可写入的内容");
      }
      if (selectedText !== undefined && !answerText.includes(selectedText)) {
        req.log.warn({ userId: dirKey, sessionId, answerId }, "note: from-message selection is stale");
        return reply.code(409).send({
          code: "NOTE_CONFLICT",
          message: "所选内容已不在原回答中，请重新选择",
          requestId,
        });
      }
      const proposal = await serviceFor(req, dirKey).createProposalFromAnswer({
        requestId,
        sessionId,
        answerId,
        content: selectedText ?? answerText,
        mode: parsed.data.mode ?? "append",
        target: parsed.data.target,
      });
      return reply.code(201).send(proposal);
    } catch (err) {
      return handleError(req, reply, err, requestId, undefined);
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
