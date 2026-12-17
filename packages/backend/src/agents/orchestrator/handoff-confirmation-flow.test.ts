import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { TestContext } from "../test-context.js";
import { createMockModel } from "../mock-llm.js";
import { executeAgentFlow } from "../agent-flow.js";
import { getPendingAskForSession, resolveAskResponse } from "../tools/ask-user-tool.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { createBatchRecord, resumeHandoffBatch } from "./background-batch.js";
import { confirmationQuestion, manualResolutionQuestion } from "./handoff-confirmation.js";
import { buildMainAgentExecutor } from "./main-agent-executor.js";
import type { TaskNode } from "@knowledge-world/shared";

describe("真实 ask_user 确认后恢复交接", () => {
  it("结果不明必须通过本会话的人工完成确认才能继续", async () => {
    const dir = path.join(process.cwd(), `data-test-manual-confirm-${process.pid}-${Date.now()}`);
    const ctx = new TestContext(dir);
    try {
      await ctx.initUser("u", [{ id: "old", label: "旧页" }]);
      const session = await ctx.chatService.createSession("u");
      const { batchId } = await createBatchRecord({ userId: "u", dataDir: dir, userRequest: "整理", parentSessionId: session.id });
      const service = new TaskBatchService(dir);
      const batch = await service.readBatch("u", batchId);
      batch.status = "running";
      batch.tasks.main = { id: "main", parentId: "root", type: "main-agent", status: "suspended", childIds: [], attempt: 1,
        createdAt: new Date().toISOString(), spec: { type: "main-agent", description: "整理旧页", acceptanceCriteria: [], inputs: {} },
        handoff: { operationId: `${batchId}/main`, state: "uncertain", attemptId: "a1", reason: "执行中断" } };
      batch.tasks.root.childIds.push("main");
      await service.writeBatch("u", batch);
      const question = manualResolutionQuestion(batchId, "main", "a1", "整理旧页", "执行中断");
      let scheduled = 0;
      const model = createMockModel({ multiRound: [
        { toolCalls: [{ toolName: "ask_user", args: { question, options: ["确认已人工完成", "取消"] } }] },
        { toolCalls: [{ toolName: "resume_batch_handoff", args: { batch_id: batchId, task_id: "main" } }] },
        { text: "已继续" },
      ] });
      let answer: Promise<void> | undefined;
      for await (const event of executeAgentFlow({ userId: "u", dataDir: dir, sessionId: session.id, userMessage: "我已核对，请继续",
        mapService: ctx.mapService, llmConfig: {}, modelOverride: model, skillBatchActive: "batch",
        skillBatch: { resumeHandoff: async () => { scheduled++; } } })) {
        if (event.type === "tool_call_start" && event.tool_name === "ask_user") answer = (async () => {
          for (let i = 0; i < 200; i++) {
            const pending = getPendingAskForSession("u", session.id);
            if (pending) { resolveAskResponse("u", session.id, pending.ask_id, { selected_options: ["确认已人工完成"] }); return; }
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          throw new Error("ask_user 未进入等待状态");
        })();
      }
      await answer;
      const saved = (await service.readBatch("u", batchId)).tasks.main;
      assert.equal(saved.status, "completed");
      assert.equal(saved.handoff?.manualResolution?.attemptId, "a1");
      assert.equal(saved.handoff?.manualResolution?.sessionId, session.id);
      assert.equal(scheduled, 1);
    } finally { await removeDirWithRetry(dir); }
  });
  it("有引用的删除经用户确认后续跑，真实地图和批次都完成", async () => {
    const dir = path.join(process.cwd(), `data-test-handoff-confirm-e2e-${process.pid}-${Date.now()}`);
    const ctx = new TestContext(dir);
    try {
      await ctx.initUser("u", [{ id: "old", label: "旧页" }, { id: "parent", label: "父页" }]);
      await ctx.mapService.addLinkNode("u", "parent", { id: "old-link", label: "引用", link_target: "old" });
      const session = await ctx.chatService.createSession("u");
      const { batchId } = await createBatchRecord({ userId: "u", dataDir: dir, userRequest: "删除旧页", parentSessionId: session.id });
      const llmConfig = { protocol: "openai" as const, provider: "mock", model: "mock-model", api_key: "test-key", base_url: "http://localhost:1234/v1" };
      const task: TaskNode = { id: "main", parentId: "root", type: "main-agent", status: "running", childIds: [], attempt: 1,
        createdAt: new Date().toISOString(), spec: { type: "main-agent", description: "删除旧页", acceptanceCriteria: [], inputs: {
          constraints: { verification: { tool: "delete_node", args: { node_id: "old" } } },
        } }, handoff: { operationId: `${batchId}/main`, state: "running", attemptId: "a1" } };
      const first = buildMainAgentExecutor({ userId: "u", dataDir: dir, batchId, sessionId: session.id, userRequest: "删除旧页", llmConfig, mapService: ctx.mapService,
        modelOverride: createMockModel({ multiRound: [{ toolCalls: [{ toolName: "delete_node", args: { node_id: "old" } }] }, { text: "需要确认" }] }) });
      const blocked = await first({ task, attemptId: "a1", signal: new AbortController().signal });
      assert.equal(blocked.status, "needs_user");
      assert.ok(blocked.confirmation);
      const service = new TaskBatchService(dir);
      const batch = await service.readBatch("u", batchId);
      batch.status = "running";
      batch.tasks.main = { ...task, status: "suspended", handoff: { ...task.handoff!, state: "needs_user", confirmation: blocked.confirmation } };
      batch.tasks.root.childIds.push("main");
      await service.writeBatch("u", batch);
      const question = confirmationQuestion(batchId, "main", "old", ["old-link"]);
      let settled!: () => void;
      const done = new Promise<void>((resolve) => { settled = resolve; });
      const model = createMockModel({ multiRound: [
        { toolCalls: [{ toolName: "ask_user", args: { question, options: ["确认删除", "取消"] } }] },
        { toolCalls: [{ toolName: "resume_batch_handoff", args: { batch_id: batchId, task_id: "main" } }] },
        { text: "已恢复" },
      ] });
      let answer: Promise<void> | undefined;
      for await (const event of executeAgentFlow({ userId: "u", dataDir: dir, sessionId: session.id, userMessage: "继续处理", mapService: ctx.mapService,
        llmConfig: {}, modelOverride: model, skillBatchActive: "batch", skillBatch: { resumeHandoff: async (args) => resumeHandoffBatch({ ...args,
          plannerModelOverride: createMockModel({ multiRound: [{ toolCalls: [{ toolName: "finalize_batch", args: {} }] }, { text: "完成" }] }),
          mainAgentModelOverride: createMockModel({ multiRound: [
            { toolCalls: [{ toolName: "delete_node", args: { node_id: "old", force: ["old-link"] } }] },
            { toolCalls: [{ toolName: "finish_handoff", args: { report: "已删除" } }] }, { text: "完成" },
          ] }), onSettled: settled,
        }) } })) {
        if (event.type === "tool_call_start" && event.tool_name === "ask_user") answer = (async () => {
          for (let i = 0; i < 200; i++) {
            const pending = getPendingAskForSession("u", session.id);
            if (pending) { resolveAskResponse("u", session.id, pending.ask_id, { selected_options: ["确认删除"] }); return; }
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          throw new Error("ask_user 未进入等待状态");
        })();
      }
      await answer;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try { await Promise.race([done, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("续跑超时")), 15000); })]); }
      finally { if (timer) clearTimeout(timer); }
      const final = await service.readBatch("u", batchId);
      assert.equal(final.tasks.main.status, "completed");
      assert.equal(final.status, "completed");
      await assert.rejects(() => ctx.mapService.readNode("u", "old"), /ENOENT/);
      await assert.rejects(() => ctx.mapService.readNode("u", "old-link"), /ENOENT/);
    } finally { await removeDirWithRetry(dir); }
  });
  it("会话内选择确认后才批准并调度交接", async () => {
    const dir = path.join(process.cwd(), `data-test-handoff-confirm-flow-${process.pid}-${Date.now()}`);
    const ctx = new TestContext(dir);
    try {
      await ctx.initUser("u", [{ id: "old", label: "旧页" }]);
      const session = await ctx.chatService.createSession("u");
      const { batchId } = await createBatchRecord({ userId: "u", dataDir: dir, userRequest: "删除旧页", parentSessionId: session.id });
      const service = new TaskBatchService(dir);
      const batch = await service.readBatch("u", batchId);
      batch.status = "running";
      batch.tasks.main = { id: "main", parentId: "root", type: "main-agent", status: "suspended", childIds: [], attempt: 1,
        createdAt: new Date().toISOString(), spec: { type: "main-agent", description: "删除旧页", acceptanceCriteria: [], inputs: {} },
        handoff: { operationId: `${batchId}/main`, state: "needs_user", confirmation: {
          kind: "delete_referrers", nodeId: "old", nodeHash: "a".repeat(64), referrers: ["old-link"], approved: false,
        } } };
      batch.tasks.root.childIds.push("main");
      await service.writeBatch("u", batch);
      const question = confirmationQuestion(batchId, "main", "old", ["old-link"]);
      let scheduled = 0;
      const model = createMockModel({ multiRound: [
        { toolCalls: [{ toolName: "ask_user", args: { question, options: ["确认删除", "取消"], option_mode: "single" } }] },
        { toolCalls: [{ toolName: "resume_batch_handoff", args: { batch_id: batchId, task_id: "main" } }] },
        { text: "已恢复" },
      ] });
      let answer: Promise<void> | undefined;
      for await (const event of executeAgentFlow({
        userId: "u", dataDir: dir, sessionId: session.id, userMessage: "继续处理", mapService: ctx.mapService,
        llmConfig: {}, modelOverride: model, skillBatch: { resumeHandoff: async () => { scheduled++; } }, skillBatchActive: "batch",
      })) {
        if (event.type === "tool_call_start" && event.tool_name === "ask_user") {
          answer = (async () => {
            for (let i = 0; i < 200; i++) {
              const pending = getPendingAskForSession("u", session.id);
              if (pending) {
                assert.equal(resolveAskResponse("u", session.id, pending.ask_id, { selected_options: ["确认删除"] }), true);
                return;
              }
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
            throw new Error("ask_user 未进入等待状态");
          })();
        }
      }
      await answer;
      assert.equal(scheduled, 1);
      const result = await service.readBatch("u", batchId);
      assert.equal(result.tasks.main.status, "pending");
      assert.equal(result.tasks.main.handoff?.confirmation?.approved, true);
    } finally {
      await removeDirWithRetry(dir);
    }
  });
});
