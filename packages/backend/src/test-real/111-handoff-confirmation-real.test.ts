import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { TestContext } from "../agents/test-context.js";
import { executeAgentFlow } from "../agents/agent-flow.js";
import { getPendingAskForSession, resolveAskResponse } from "../agents/tools/ask-user-tool.js";
import { createBatchRecord, resumeHandoffBatch } from "../agents/orchestrator/background-batch.js";
import { buildMainAgentExecutor } from "../agents/orchestrator/main-agent-executor.js";
import { confirmationQuestion } from "../agents/orchestrator/handoff-confirmation.js";
import { TaskBatchService } from "../services/task-batch-service.js";
import { ConfigService } from "../services/config-service.js";
import { removeDirWithRetry } from "../_test-utils.js";
import { resolveRealLLMConfig } from "./_helpers.js";
import type { TaskNode } from "@knowledge-world/shared";

describe("111-handoff-confirmation (real)", () => {
  it("引用删除由用户确认后交接继续，实际节点和批次完成", async () => {
    const cfg = await resolveRealLLMConfig();
    assert.ok(cfg, "需要完整的真实 LLM 配置");
    const dir = path.join(process.cwd(), `data-test-confirm-real-${process.pid}-${Date.now()}`);
    const ctx = new TestContext(dir);
    try {
      await ctx.initUser("u", [{ id: "old", label: "旧页" }, { id: "parent", label: "父页" }]);
      const configService = new ConfigService(dir);
      await configService.addLLMConfig("u", "real", cfg);
      await configService.setActiveLLM("u", "real");
      await ctx.mapService.addLinkNode("u", "parent", { id: "old-link", label: "引用", link_target: "old" });
      const session = await ctx.chatService.createSession("u");
      const { batchId } = await createBatchRecord({ userId: "u", dataDir: dir, userRequest: "删除旧页", parentSessionId: session.id });
      const task: TaskNode = { id: "main", parentId: "root", type: "main-agent", status: "running", childIds: [], attempt: 1,
        createdAt: new Date().toISOString(), spec: { type: "main-agent", description: "删除节点 old", acceptanceCriteria: [], inputs: {
          constraints: { verification: { tool: "delete_node", args: { node_id: "old" } } },
        } }, handoff: { operationId: `${batchId}/main`, state: "running", attemptId: "attempt" } };
      const execute = buildMainAgentExecutor({ userId: "u", dataDir: dir, batchId, sessionId: session.id,
        userRequest: "删除旧页", llmConfig: cfg, mapService: ctx.mapService });
      const blocked = await execute({ task, attemptId: "attempt", signal: new AbortController().signal });
      assert.equal(blocked.status, "needs_user");
      assert.ok(blocked.status === "needs_user" && blocked.confirmation);
      assert.equal((await ctx.mapService.readNode("u", "old")).id, "old");
      assert.equal((await ctx.mapService.readNode("u", "old-link")).id, "old-link");
      const service = new TaskBatchService(dir);
      const batch = await service.readBatch("u", batchId);
      batch.status = "running";
      batch.tasks.main = { ...task, status: "suspended", handoff: { ...task.handoff!, state: "needs_user", confirmation: blocked.confirmation } };
      batch.tasks.root.childIds.push("main");
      await service.writeBatch("u", batch);
      const question = confirmationQuestion(batchId, "main", "old", ["old-link"]);
      let settled!: () => void;
      const done = new Promise<void>((resolve) => { settled = resolve; });
      let answer: Promise<void> | undefined;
      const calls: string[] = [];
      const request = `请恢复批次 ${batchId} 的任务 main。先用 ask_user 原样询问：${question}。选项依次为“确认删除”和“取消”，只在确认后调用 resume_batch_handoff。`;
      for await (const event of executeAgentFlow({ userId: "u", dataDir: dir, sessionId: session.id, userMessage: request,
        mapService: ctx.mapService, llmConfig: cfg, skillBatchActive: "batch", skillBatch: {
          resumeHandoff: async (args) => resumeHandoffBatch({ ...args, onSettled: settled }),
        } })) {
        if (event.type !== "tool_call_start") continue;
        calls.push(event.tool_name);
        if (event.tool_name === "ask_user") answer = (async () => {
          for (let i = 0; i < 300; i++) {
            const pending = getPendingAskForSession("u", session.id);
            if (pending) { resolveAskResponse("u", session.id, pending.ask_id, { selected_options: ["确认删除"] }); return; }
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          throw new Error("ask_user 未进入等待状态");
        })();
      }
      await answer;
      assert.ok(calls.includes("ask_user") && calls.includes("resume_batch_handoff"), `未执行确认和恢复：${calls.join(", ")}`);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try { await Promise.race([done, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("续跑超时")), 180_000); })]); }
      finally { if (timer) clearTimeout(timer); }
      const final = await service.readBatch("u", batchId);
      assert.equal(final.tasks.main.status, "completed");
      assert.equal(final.status, "completed");
      await assert.rejects(() => ctx.mapService.readNode("u", "old"), /ENOENT/);
      await assert.rejects(() => ctx.mapService.readNode("u", "old-link"), /ENOENT/);
    } finally { await removeDirWithRetry(dir); }
  });
});
