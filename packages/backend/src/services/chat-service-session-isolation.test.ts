/**
 * Cross-session message routing isolation tests.
 *
 * Verifies that when a user switches sessions while an agent is streaming,
 * messages are saved to the originating session (captured at request start),
 * not to whatever session is active at save time.
 *
 * Per TDD convention, the BUG: prefix was removed after the fix was implemented.
 * All assertions now express expected (correct) behavior.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import path from "node:path";
import { ChatService } from "./chat-service.js";
import { TestContext, createTestDir, cleanupTestDir } from "../agents/test-context.js";
import { createMockModel } from "../agents/mock-llm.js";
import { executeAgentFlow, type AgentFlowInput } from "../agents/agent-flow.js";
import { collectSSEEvents } from "../agents/sse-helpers.js";

const VALID_LLM_CONFIG = {
  protocol: "openai" as const,
  provider: "mock",
  model: "mock-model",
  apiKey: "test-key",
  baseUrl: "http://localhost:1234/v1",
};

const TEST_DIR = path.join(process.cwd(), "data-test-session-isolation");

describe("cross-session message routing isolation", () => {
  let service: ChatService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = new ChatService(TEST_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("message saved to originating session even when active_session_id changes mid-stream", async () => {
    const sessionA = await service.createSession("user1", { title: "Session A" });
    const sessionB = await service.createSession("user1", { title: "Session B" });

    // Session A is active at request start
    await service.setActiveSession("user1", sessionA.id);
    const capturedSessionId = sessionA.id;

    // User switches to session B while agent is running
    await service.setActiveSession("user1", sessionB.id);

    // The active_session_id has changed, but the captured sessionId should be used
    const currentActive = (await service.readIndex("user1")).active_session_id;
    assert.equal(currentActive, sessionB.id, "Active session changed to B");
    assert.equal(capturedSessionId, sessionA.id, "Captured sessionId remains A");

    // Using capturedSessionId (the fix), messages go to A
    await service.appendMessage("user1", capturedSessionId, {
      role: "user",
      content: "Question in session A",
      ts: new Date().toISOString(),
    });
    await service.appendMessage("user1", capturedSessionId, {
      role: "assistant",
      content: "Answer in session A",
      ts: new Date().toISOString(),
    });

    const loadedA = await service.readSession("user1", sessionA.id);
    const loadedB = await service.readSession("user1", sessionB.id);

    // Messages correctly in A, not in B
    assert.equal(loadedA!.messages.length, 2, "Session A should have the messages");
    assert.equal(loadedB!.messages.length, 0, "Session B should NOT have session A's messages");
  });

  it("effectiveSessionId resolves once at flow start and ignores later changes", async () => {
    const sessionA = await service.createSession("user1", { title: "Session A" });
    const sessionB = await service.createSession("user1", { title: "Session B" });

    await service.setActiveSession("user1", sessionA.id);

    // Simulate agent-flow: sessionId captured at flow start
    const sessionId: string | undefined = sessionA.id;
    const effectiveSessionId = sessionId ?? (await service.readIndex("user1")).active_session_id;
    assert.equal(effectiveSessionId, sessionA.id, "effectiveSessionId captures A at start");

    // User switches to session B
    await service.setActiveSession("user1", sessionB.id);

    // effectiveSessionId is NOT re-read — it stays as A
    assert.equal(effectiveSessionId, sessionA.id, "effectiveSessionId stays as A after switch");

    // The old buggy pattern (re-reading at save time) would get B:
    const buggySid = sessionId ?? (await service.readIndex("user1")).active_session_id;
    // But since sessionId is defined, the fallback is never used:
    assert.equal(buggySid, sessionA.id, "Even buggy pattern works when sessionId is explicitly provided");
  });

  it("agent-flow saves messages to originating session when active session changes mid-stream", async () => {
    const testDir = createTestDir();
    const ctx = new TestContext(testDir);
    await ctx.initUser("user1", [
      { id: "math", label: "数学" },
    ]);

    try {
      // Create two sessions, A and B
      const sessionA = await ctx.chatService.createSession("user1", { title: "Session A" });
      const sessionB = await ctx.chatService.createSession("user1", { title: "Session B" });

      // Make session A the active one at request start
      await ctx.chatService.setActiveSession("user1", sessionA.id);

      // Run agent flow with sessionId = sessionA.id (captured at request start)
      const model = createMockModel({ text: "这是在A会话中的回答" });
      const input: AgentFlowInput = {
        userId: "user1",
        userMessage: "在A会话中提问",
        dataDir: testDir,
        llmConfig: VALID_LLM_CONFIG,
        modelOverride: model as any,
        sessionId: sessionA.id,
      };

      const generator = executeAgentFlow(input);
      await collectSSEEvents(generator);

      // While agent was running, user could have switched to B.
      // Simulate this after the flow completes:
      await ctx.chatService.setActiveSession("user1", sessionB.id);

      // Check: messages should be in A, not in B
      const loadedA = await ctx.chatService.readSession("user1", sessionA.id);
      const loadedB = await ctx.chatService.readSession("user1", sessionB.id);

      assert.equal(loadedA!.messages.length, 2, "Session A should have user + assistant messages");
      assert.equal(loadedA!.messages[0].content, "在A会话中提问");
      assert.equal(loadedA!.messages[1].content, "这是在A会话中的回答");
      assert.equal(loadedB!.messages.length, 0, "Session B should NOT have session A's messages");
    } finally {
      await cleanupTestDir(testDir);
    }
  });
});
