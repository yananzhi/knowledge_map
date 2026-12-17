import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { TestContext } from "../agents/test-context.js";
import { executeAgentFlow } from "../agents/agent-flow.js";
import { getPendingAskForSession, resolveAskResponse } from "../agents/tools/ask-user-tool.js";
import { createBatchRecord, resumeHandoffBatch } from "../agents/orchestrator/background-batch.js";
import { manualResolutionQuestion } from "../agents/orchestrator/handoff-confirmation.js";
import { TaskBatchService } from "../services/task-batch-service.js";
import { ConfigService } from "../services/config-service.js";
import { removeDirWithRetry } from "../_test-utils.js";
import { resolveRealLLMConfig } from "./_helpers.js";

describe("112-handoff-manual-resolution (real)", () => {
  it("用户人工处理结果不明的任务后确认，真实模型恢复批次", async () => {
    const cfg = await resolveRealLLMConfig();
    assert.ok(cfg, "需要完整的真实 LLM 配置");
    const dir = path.join(process.cwd(), `data-test-manual-real-${process.pid}-${Date.now()}`);
    const ctx = new TestContext(dir);
    try {
      await ctx.initUser("u", [{ id: "old", label: "旧页" }]);
      const configService = new ConfigService(dir);
      await configService.addLLMConfig("u", "real", cfg);
      await configService.setActiveLLM("u", "real");
      const session = await ctx.chatService.createSession("u");
      const { batchId } = await createBatchRecord({ userId: "u", dataDir: dir, userRequest: "删除旧页", parentSessionId: session.id });
      const service = new TaskBatchService(dir);
      const batch = await service.readBatch("u", batchId);
      batch.status = "running";
      batch.tasks.main = { id: "main", parentId: "root", type: "main-agent", status: "suspended", childIds: [], attempt: 1,
        createdAt: new Date().toISOString(), spec: { type: "main-agent", description: "删除旧节点 old", acceptanceCriteria: [], inputs: {} },
        handoff: { operationId: `${batchId}/main`, state: "uncertain", attemptId: "attempt-1", reason: "执行中断，结果不明" } };
      batch.tasks.root.childIds.push("main");
      await service.writeBatch("u", batch);
      // 模拟用户在确认前人工处理；这不是由模型发起的删除。
      await ctx.mapService.deleteNode("u", "old");
      const question = manualResolutionQuestion(batchId, "main", "attempt-1", "删除旧节点 old", "执行中断，结果不明");
      let settled!: () => void;
      const done = new Promise<void>((resolve) => { settled = resolve; });
      let answer: Promise<void> | undefined;
      const calls: string[] = [];
      for await (const event of executeAgentFlow({ userId: "u", dataDir: dir, sessionId: session.id,
        userMessage: `我已人工处理任务。请按这个问题通过 ask_user 确认：${question}。选项依次为“确认已人工完成”和“取消”，确认后调用 resume_batch_handoff 恢复批次 ${batchId} 的任务 main。`,
        mapService: ctx.mapService, llmConfig: cfg, skillBatchActive: "batch",
        skillBatch: { resumeHandoff: async (args) => resumeHandoffBatch({ ...args, onSettled: settled }) } })) {
        if (event.type !== "tool_call_start") continue;
        calls.push(event.tool_name);
        if (event.tool_name === "ask_user") answer = (async () => {
          for (let i = 0; i < 300; i++) {
            const pending = getPendingAskForSession("u", session.id);
            if (pending) { resolveAskResponse("u", session.id, pending.ask_id, { selected_options: ["确认已人工完成"] }); return; }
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
      const saved = await service.readBatch("u", batchId);
      assert.equal(saved.status, "completed");
      assert.equal(saved.tasks.main.handoff?.manualResolution?.attemptId, "attempt-1");
      assert.match(saved.tasks.main.result?.report ?? "", /用户已人工核对/);
      await assert.rejects(() => ctx.mapService.readNode("u", "old"), /ENOENT/);
    } finally { await removeDirWithRetry(dir); }
  });
});
