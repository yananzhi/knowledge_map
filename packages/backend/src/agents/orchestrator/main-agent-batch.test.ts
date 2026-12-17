import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { TestContext } from "../test-context.js";
import { createMockModel } from "../mock-llm.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { startBatchJob, waitBatchTerminal } from "./background-batch.js";

describe("后台批次与主 Agent 交接", () => {
  it("生产组装路径：后台探索 → 主 Agent 删除 → 后续探索", async () => {
    const dir = path.join(process.cwd(), `data-test-main-batch-${process.pid}-${Date.now()}`);
    const ctx = new TestContext(dir);
    try {
      await ctx.initUser("u", [{ id: "old", label: "旧页" }, { id: "source", label: "来源" }]);
      await ctx.mapService.addHtmlFile("u", "source", "source.html", "<html><body>内容</body></html>");
      const session = await ctx.chatService.createSession("u");
      const planner = createMockModel({
        multiRound: [
          { toolCalls: [{ toolName: "write_subtask_spec", args: { taskId: "a", type: "explore", description: "读取来源", inputs: { nodeId: "source", htmlFilename: "source.html" }, acceptanceCriteria: [] } }] },
          { toolCalls: [{ toolName: "write_subtask_spec", args: { taskId: "delete", type: "main-agent", description: "删除旧页", inputs: { constraints: { verification: { tool: "delete_node", args: { node_id: "old" } } } }, acceptanceCriteria: ["旧页已删除"], dependsOn: ["a"] } }] },
          { toolCalls: [{ toolName: "write_subtask_spec", args: { taskId: "b", type: "explore", description: "检查来源", inputs: { nodeId: "source", htmlFilename: "source.html" }, acceptanceCriteria: [], dependsOn: ["delete"] } }] },
          { toolCalls: [{ toolName: "dispatch_pending", args: {} }] }, { text: "已规划" },
        ],
        subsequentResponse: { toolCalls: [{ toolName: "finalize_batch", args: {} }] },
      });
      const main = createMockModel({ multiRound: [
        { toolCalls: [{ toolName: "delete_node", args: { node_id: "old" } }] },
        { toolCalls: [{ toolName: "finish_handoff", args: { report: "旧页已删除" } }] },
        { text: "完成" },
      ] });
      let notifyFinished!: () => void;
      const finished = new Promise<void>((resolve) => { notifyFinished = resolve; });
      const { batchId } = await startBatchJob({
        userId: "u", dataDir: dir, userRequest: "读取来源后删除旧页再检查来源", parentSessionId: session.id,
        llmConfig: { protocol: "openai", provider: "mock", model: "mock-model", api_key: "test-key", base_url: "http://localhost:1234/v1" },
        plannerModelOverride: planner, subAgentModelOverride: createMockModel({ text: "来源已读取" }), mainAgentModelOverride: main,
        mapService: ctx.mapService, skipTerminalFollowup: true, skipMilestones: true,
        onTerminal: () => { notifyFinished(); },
      });
      const summary = await waitBatchTerminal("u", dir, batchId, { timeoutMs: 15000, intervalMs: 50 });
      assert.equal(summary.status, "completed");
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([finished, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("后台任务未退出")), 15000); })]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      const batch = await new TaskBatchService(dir).readBatch("u", batchId);
      assert.equal(batch.tasks.delete.handoff?.state, "completed");
      assert.equal(batch.tasks.b.status, "completed");
      assert.ok(batch.tasks.a.completedAt! <= batch.tasks.delete.startedAt!);
      assert.ok(batch.tasks.delete.completedAt! <= batch.tasks.b.startedAt!);
      await assert.rejects(() => ctx.mapService.readNode("u", "old"), /ENOENT/);
    } finally {
      await removeDirWithRetry(dir);
    }
  });
});
