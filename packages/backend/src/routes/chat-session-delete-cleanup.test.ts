/**
 * DELETE /api/chat/:userId/sessions/:sessionId 的 turn/ask 清理语义。
 *
 * 删会话必须同时 Q 掉该 session 的 turn（abortByUserSession）与挂起的
 * ask_user（rejectPendingAsksForSession）。尤其是 timeout_mode=none 永不超时档：
 * 不清理则 turn 永久占写锁、ask 永久占 pendingAskMap，直到后端重启。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { registerChatSessionRoutes } from "./chat-session-routes.js";
import { ChatService } from "../services/chat-service.js";
import { ConfigService } from "../services/config-service.js";
import { GitStateService } from "../services/git-state-service.js";
import { activeTurnRegistry } from "../services/debug/active-turn-registry.js";
import {
  makeAskUserTools,
  pendingAskCount,
  _clearPendingAsks,
  ASK_USER_TOOL_NAME,
} from "../agents/tools/ask-user-tool.js";
import type { ToolContext } from "../agents/tools/context.js";

const TEST_DIR = path.join(process.cwd(), "data-test-chat-session-delete");

function makeCtx(userId: string, sessionId: string): ToolContext {
  return {
    userId,
    dataDir: TEST_DIR,
    rawLog: { sessionId, sessionTitle: null },
  } as unknown as ToolContext;
}

describe("DELETE session 清理 turn 与挂起 ask", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    activeTurnRegistry.clear();
    _clearPendingAsks();
    app = Fastify({ logger: false });
    app.register(async (instance) => {
      registerChatSessionRoutes(instance, {
        chatService: new ChatService(TEST_DIR),
        configService: new ConfigService(TEST_DIR),
        gitStateService: new GitStateService(TEST_DIR),
      });
    });
    await app.ready();
  });

  afterEach(async () => {
    activeTurnRegistry.clear();
    _clearPendingAsks();
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  it("删会话 → turn 被 abort，none 档挂起 ask 被 reject（不泄漏）", async () => {
    const chatService = new ChatService(TEST_DIR);
    const session = await chatService.createSession("user1");

    const controller = new AbortController();
    const entry = activeTurnRegistry.register({ userId: "user1", sessionId: session.id, controller });
    try {
      const tools = makeAskUserTools(makeCtx("user1", session.id));
      const p = tools[ASK_USER_TOOL_NAME].execute({
        question: "Q1？",
        options: ["a", "b"],
        timeout_mode: "none",
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(pendingAskCount(), 1);

      const res = await app.inject({ method: "DELETE", url: `/api/chat/user1/sessions/${session.id}` });
      assert.equal(res.statusCode, 200);
      assert.equal(controller.signal.aborted, true, "turn 应被 abort");
      assert.equal(pendingAskCount(), 0, "挂起 ask 应被清理");
      await assert.rejects(p, /deleted/, "挂起的 execute 应以删除原因 reject");
    } finally {
      entry.dispose();
    }
  });

  it("删无 turn/ask 的会话 → 200 成功（清理路径幂等）", async () => {
    const chatService = new ChatService(TEST_DIR);
    const session = await chatService.createSession("user1");
    const res = await app.inject({ method: "DELETE", url: `/api/chat/user1/sessions/${session.id}` });
    assert.equal(res.statusCode, 200);
    assert.equal(pendingAskCount(), 0);
  });
});
