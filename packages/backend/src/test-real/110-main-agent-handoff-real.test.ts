import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { runRealCaseAndSaveOnPass, type RealMode } from "./_helpers.js";
import { TaskBatchService } from "../services/task-batch-service.js";
import { MapService } from "../services/map-service.js";

describe("110-main-agent-handoff (real)", () => {
  it("后台读取、主 Agent 删除和后续读取按依赖顺序执行", async () => {
    const realMode = (process.env.TEST_REAL_MODE ?? "force-real") as RealMode;
    await runRealCaseAndSaveOnPass("110-main-agent-handoff", {
      realMode,
      introGenerationMode: "simple",
      visualReviewMode: "off",
    }, async (result) => {
      assert.ok(result.steps.some((step) => step.toolCalls.some((call) => call.tool_name === "start_batch")), "聊天必须实际启动批次");
      const service = new TaskBatchService(result.dataDir);
      const ids = await service.listBatches(result.userId);
      assert.equal(ids.length, 1, "应只创建一个批次");
      const terminalMarker = path.join(result.dataDir, result.userId, "tasks", `${ids[0]}.terminal-reported.json`);
      const deadline = Date.now() + 8 * 60_000;
      let batch = await service.readBatch(result.userId, ids[0]);
      let orchestratorDrained = false;
      while (!orchestratorDrained && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        batch = await service.readBatch(result.userId, ids[0]);
        try {
          await fs.access(terminalMarker);
          batch = await service.readBatch(result.userId, ids[0]);
          orchestratorDrained = batch.status === "completed" || batch.status === "failed";
        } catch {
          // finalize_batch and terminal follow-up can persist at adjacent moments; require both.
        }
      }
      assert.ok(orchestratorDrained, "后台 orchestrator 必须退出并写入终态通知 marker，避免过早保存不完整录制");
      batch = await service.readBatch(result.userId, ids[0]);
      assert.equal(batch.status, "completed", `批次未完成：${JSON.stringify(batch.tasks)}`);
      const tasks = Object.values(batch.tasks).filter((task) => task.id !== batch.rootTaskId);
      const main = tasks.find((task) => task.type === "main-agent" && task.handoff?.state === "completed");
      assert.ok(main, "需要实际完成的主 Agent 交接");
      const pageTasks = tasks.filter((task) => task.type === "page-gen");
      assert.ok(pageTasks.some((task) => task.spec.inputs.nodeId === "handoff-evaporation"));
      assert.ok(pageTasks.some((task) => task.spec.inputs.nodeId === "handoff-rain"));
      const before = pageTasks.find((task) => main.spec.dependsOn?.includes(task.id));
      const after = tasks.find((task) => task.spec.dependsOn?.includes(main.id));
      assert.ok(before && after, "主 Agent 交接必须具有前后依赖任务");
      assert.equal(before.type, "page-gen", "交接前由后台页面任务完成前置交付");
      assert.equal(after.type, "explore", "交接后由后台读取任务核对源节点仍可读");
      assert.equal(after.spec.inputs.nodeId, "handoff-source");
      for (const pageTask of pageTasks) {
        assert.ok(main.spec.dependsOn?.includes(pageTask.id), `${pageTask.id} must be a delete prerequisite`);
        assert.equal(pageTask.status, "completed");
        assert.ok(pageTask.completedAt && main.startedAt && pageTask.completedAt <= main.startedAt);
      }
      assert.equal(before.status, "completed");
      assert.equal(after.status, "completed");
      assert.ok(main.completedAt && after.startedAt && main.completedAt <= after.startedAt);
      assert.ok(await new MapService(result.dataDir).readNode(result.userId, "handoff-evaporation"));
      assert.ok(await new MapService(result.dataDir).readNode(result.userId, "handoff-rain"));
      await assert.rejects(() => new MapService(result.dataDir).readNode(result.userId, "handoff-obsolete"), /ENOENT/);
    });
  });
});
