import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getUserDir, runRealCase, type RealMode } from "./_helpers.js";
import { TaskBatchService } from "../services/task-batch-service.js";
import { readTraceLog } from "../agents/trace.js";
import { cancelBatchJob } from "../agents/orchestrator/background-batch.js";

describe("页面生成步数预算（真实 LLM）", () => {
  it("后台页面生成器收到 500 步上限", { timeout: 900_000 }, async () => {
    const result = await runRealCase("page-gen-500", {
      realMode: (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode,
      deferSave: true,
    });
    const calls = result.steps.flatMap((step) => step.toolCalls);
    assert.ok(calls.some((call) => call.tool_name === "start_batch" && call.result === "success"), "应真实启动后台批次");
    const batches = new TaskBatchService(result.dataDir);
    const deadline = Date.now() + 600_000;
    let observed = false;
    try {
      while (Date.now() < deadline) {
        for (const batchId of await batches.listBatches(result.userId)) {
          const batch = await batches.readBatch(result.userId, batchId);
          if (!batch.traceId) continue;
          const events = await readTraceLog(result.dataDir, result.userId, batch.traceId);
          if (events.some((event) => event.event === "subagent_start" && event.type === "page-gen" && event.maxSteps === 500)) {
            observed = true;
            break;
          }
        }
        if (observed) break;
        await new Promise((resolve) => setTimeout(resolve, 5_000));
      }
      assert.ok(observed, `应在真实执行轨迹看到 page-gen maxSteps=500：${getUserDir(result)}`);
      await result.saveRecording?.();
    } finally {
      for (const batchId of await batches.listBatches(result.userId)) {
        await cancelBatchJob(result.userId, result.dataDir, batchId);
      }
    }
  });
});
