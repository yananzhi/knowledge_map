import type { FastifyInstance } from "fastify";
import {
  getPendingAskForSession,
  resolveAskResponse,
} from "../agents/tools/ask-user-tool.js";
import { AskUserAnswerSchema } from "@knowledge-world/shared";
import { z } from "zod";
import { markMapScoped } from "./request-scope.js";

const AskResponseBodySchema = z.object({
  ask_id: z.string().min(1),
  selected_options: z.array(z.string()).optional().default([]),
  free_text: z.string().optional().default(""),
  skipped: z.boolean().optional(),
});

export function registerChatAskRoutes(app: FastifyInstance): void {
  markMapScoped(app);
  app.post("/api/chat/:userId/sessions/:sessionId/ask-response", async (req, reply) => {
    const { userId, sessionId } = req.params as { userId: string; sessionId: string };
    const parsed = AskResponseBodySchema.safeParse(req.body);
    if (!parsed.success) {
      req.log.warn(
        { userId, sessionId, issues: parsed.error.issues },
        "chat-ask: POST ask-response invalid body",
      );
      return reply.code(400).send({ error: "ask_id is required" });
    }
    const { ask_id: askId, selected_options, free_text, skipped } = parsed.data;
    // 防御性校验回答形状（与工具侧一致）。
    const answerCheck = AskUserAnswerSchema.safeParse({
      ask_id: askId,
      selected_options,
      free_text,
      timed_out: false,
      ...(skipped === true ? { skipped: true } : {}),
    });
    if (!answerCheck.success) {
      req.log.warn(
        { userId, sessionId, askId, issues: answerCheck.error.issues },
        "chat-ask: POST ask-response invalid answer",
      );
      return reply.code(400).send({ error: "invalid answer payload" });
    }
    const result = resolveAskResponse(userId, sessionId, askId, {
      selected_options,
      free_text,
      skipped,
    });
    if (result === "not-found") {
      req.log.warn({ userId, sessionId, askId }, "chat-ask: POST ask-response ask not found or timed out");
      return reply.code(404).send({ error: "ask not found or timed out" });
    }
    // resolveAskResponse 在成功时从 map 删除；重复提交自然落到 not-found。
    // 为区分语义：若工具侧已处理但前端重试，统一视为 404（前端据此置卡片为已提交态）。
    req.log.info({ userId, sessionId, askId }, "chat-ask: POST ask-response resolved");
    return reply.send({ ok: true });
  });

  app.get("/api/chat/:userId/sessions/:sessionId/pending-ask", async (req, reply) => {
    const { userId, sessionId } = req.params as { userId: string; sessionId: string };
    try {
      const ask = getPendingAskForSession(userId, sessionId);
      return reply.send({ ask });
    } catch (err) {
      req.log.error({ userId, sessionId, err }, "chat-ask: GET pending-ask failed");
      return reply.code(500).send({ error: "failed to read pending ask" });
    }
  });
}
