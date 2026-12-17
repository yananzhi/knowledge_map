import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { registerChatAskRoutes } from "./chat-ask-routes.js";
import {
  makeAskUserTools,
  _clearPendingAsks,
  getPendingAskForSession,
  ASK_USER_TOOL_NAME,
} from "../agents/tools/ask-user-tool.js";
import type { ToolContext } from "../agents/tools/context.js";

const USER = "u-route";
const SESSION = "s-route";

function makeCtx(): ToolContext {
  return {
    userId: USER,
    dataDir: "/tmp/ask-route-test",
    rawLog: { sessionId: SESSION, sessionTitle: null },
  } as unknown as ToolContext;
}

async function buildApp() {
  const app = Fastify({ logger: false });
  registerChatAskRoutes(app);
  await app.ready();
  return app;
}

describe("chat ask routes", () => {
  beforeEach(() => {
    _clearPendingAsks();
  });

  it("POST 合法唤醒挂起的 execute（200）", async () => {
    const app = await buildApp();
    try {
      const tools = makeAskUserTools(makeCtx());
      const p = tools[ASK_USER_TOOL_NAME].execute({ question: "选？", options: ["a", "b"] });
      await new Promise((r) => setTimeout(r, 10));
      const pending = getPendingAskForSession(USER, SESSION);
      assert.ok(pending);
      const res = await app.inject({
        method: "POST",
        url: `/api/chat/${USER}/sessions/${SESSION}/ask-response`,
        payload: { ask_id: pending.ask_id, selected_options: ["a"], free_text: "" },
      });
      assert.equal(res.statusCode, 200);
      const out = await p;
      assert.equal(out.success, true);
    } finally {
      await app.close();
    }
  });

  it("POST 未知 ask_id 返回 404", async () => {
    const app = await buildApp();
    try {
      const res = await app.inject({
        method: "POST",
        url: `/api/chat/${USER}/sessions/${SESSION}/ask-response`,
        payload: { ask_id: "m_missing", selected_options: [] },
      });
      assert.equal(res.statusCode, 404);
    } finally {
      await app.close();
    }
  });

  it("POST 非法 body（缺 ask_id）返回 400", async () => {
    const app = await buildApp();
    try {
      const res = await app.inject({
        method: "POST",
        url: `/api/chat/${USER}/sessions/${SESSION}/ask-response`,
        payload: { selected_options: [] },
      });
      assert.equal(res.statusCode, 400);
    } finally {
      await app.close();
    }
  });

  it("GET 有挂起时返回 ask", async () => {
    const app = await buildApp();
    try {
      const tools = makeAskUserTools(makeCtx());
      const p = tools[ASK_USER_TOOL_NAME].execute({ question: "选？", options: ["a", "b"] });
      await new Promise((r) => setTimeout(r, 10));
      const res = await app.inject({
        method: "GET",
        url: `/api/chat/${USER}/sessions/${SESSION}/pending-ask`,
      });
      assert.equal(res.statusCode, 200);
      const body = res.json() as { ask: { question: string } | null };
      assert.equal(body.ask?.question, "选？");
      // 清理挂起，避免测试间泄漏
      const pending = getPendingAskForSession(USER, SESSION);
      assert.ok(pending);
      const { resolveAskResponse } = await import("../agents/tools/ask-user-tool.js");
      resolveAskResponse(USER, SESSION, pending.ask_id, {});
      await p;
    } finally {
      await app.close();
    }
  });

  it("GET 无挂起时返回 null（空态）", async () => {
    const app = await buildApp();
    try {
      const res = await app.inject({
        method: "GET",
        url: `/api/chat/${USER}/sessions/${SESSION}/pending-ask`,
      });
      assert.equal(res.statusCode, 200);
      assert.equal((res.json() as { ask: null }).ask, null);
    } finally {
      await app.close();
    }
  });
});
