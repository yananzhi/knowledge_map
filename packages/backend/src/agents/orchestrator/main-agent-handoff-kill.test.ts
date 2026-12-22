import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { CURRENT_TASK_BATCH_VERSION, type TaskBatch } from "@knowledge-world/shared";
import { TestContext } from "../test-context.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { removeDirWithRetry } from "../../_test-utils.js";

const userId = "kill-user";
const batchId = "batch-kill-handoff";
const handoffModule = pathToFileURL(path.join(process.cwd(), "src/agents/orchestrator/main-agent-handoff.ts")).href;
const serviceModule = pathToFileURL(path.join(process.cwd(), "src/services/task-batch-service.ts")).href;
const mapModule = pathToFileURL(path.join(process.cwd(), "src/services/map-service.ts")).href;

describe("主 Agent 交接进程中断", () => {
  for (const phase of ["before-claim", "claimed", "effect", "partial-effect", "receipt"] as const) {
    it(`进程在 ${phase} 后终止时保留可信状态`, async () => {
      const previousMode = process.env.KW_CONCURRENCY_MODE;
      if (phase === "partial-effect") process.env.KW_CONCURRENCY_MODE = "compat";
      const dir = path.join(process.cwd(), `data-test-handoff-kill-${phase}-${process.pid}-${Date.now()}`);
      const ctx = new TestContext(dir);
      const service = new TaskBatchService(dir);
      const now = new Date().toISOString();
      await ctx.initUser(userId, [{ id: "old", label: "旧节点" }]);
      if (phase === "partial-effect") {
        await ctx.mapService.addLinkNode(userId, "root", { id: "old-link-a", label: "引用 A", link_target: "old" });
        await ctx.mapService.addLinkNode(userId, "root", { id: "old-link-b", label: "引用 B", link_target: "old" });
      }
      const batch: TaskBatch = {
        _version: CURRENT_TASK_BATCH_VERSION, batchId, userRequest: "删除旧节点", parentSessionId: "session",
        status: "running", concurrency: 1, rootTaskId: "root", createdAt: now, updatedAt: now, traceId: "trace",
        tasks: {
          root: { id: "root", parentId: null, type: "explore", status: "running", childIds: ["page", "main"], attempt: 0, createdAt: now, spec: { type: "explore", description: "root", acceptanceCriteria: [], inputs: {} } },
          page: { id: "page", parentId: "root", type: "page-gen", status: "completed", childIds: [], attempt: 1, createdAt: now, spec: { type: "page-gen", description: "page", acceptanceCriteria: [], inputs: {} }, result: { status: "completed", report: "done", artifacts: { updatedNodeIds: ["page"], files: [] }, metrics: { steps: 1, durationMs: 1 } } },
          main: { id: "main", parentId: "root", type: "main-agent", status: "pending", childIds: [], attempt: 0, createdAt: now, spec: { type: "main-agent", description: "delete", acceptanceCriteria: [], inputs: {}, dependsOn: ["page"] }, handoff: { operationId: "operation", state: "pending" } },
        },
      };
      await service.writeBatch(userId, batch);
      const source = `
        const { TaskBatchService } = await import(${JSON.stringify(serviceModule)});
        const { MapService } = await import(${JSON.stringify(mapModule)});
        const { claimMainAgentTask, finishMainAgentTask } = await import(${JSON.stringify(handoffModule)});
        const service = new TaskBatchService(process.argv[1]);
        const phase = process.argv[2];
        if (phase !== "before-claim") {
          const claim = await claimMainAgentTask(service, "kill-user", "batch-kill-handoff", "main");
          if (!claim) throw new Error("claim failed");
          if (phase === "effect" || phase === "receipt") await new MapService(process.argv[1]).deleteNode("kill-user", "old");
          if (phase === "partial-effect") {
            const map = new MapService(process.argv[1]);
            const internals = map;
            const originalMove = internals.moveToTrash.bind(map);
            let moves = 0;
            internals.moveToTrash = async (...args) => {
              await originalMove(...args);
              moves++;
              if (moves === 1) {
                process.send("partial-effect");
                await new Promise(() => {});
              }
            };
            await map.deleteNode("kill-user", "old", { force: ["old-link-a", "old-link-b"] });
          }
          if (phase === "receipt") await finishMainAgentTask(service, "kill-user", "batch-kill-handoff", "main", claim.attemptId, "完成");
        }
        if (phase !== "partial-effect") process.send("ready");
        setInterval(() => {}, 1000);
      `;
      const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", source, dir, phase], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
      let stderr = "";
      child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
      try {
        const ready = await Promise.race([
          once(child, "message").then(([message]) => message),
          once(child, "exit").then(([code]) => { throw new Error(`child exited ${String(code)}: ${stderr}`); }),
          new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(new Error("等待子进程超时")), 20_000); timer.unref(); }),
        ]);
        assert.equal(ready, phase === "partial-effect" ? "partial-effect" : "ready");
        child.kill();
        await once(child, "exit");
        await service.scanForResume(userId);
        const saved = await service.readBatch(userId, batchId);
        assert.equal(saved.tasks.page.status, "completed");
        assert.equal(saved.tasks.main.handoff?.state, phase === "before-claim" ? "pending" : phase === "receipt" ? "completed" : "uncertain");
        if (phase === "effect" || phase === "receipt") await assert.rejects(() => ctx.mapService.readNode(userId, "old"), /ENOENT/);
        if (phase === "partial-effect") {
          assert.equal((await ctx.mapService.readNode(userId, "old")).id, "old", "目标节点必须保留，不能把部分删除误报成完成");
          const linkStates = await Promise.all(["old-link-a", "old-link-b"].map(async (id) => {
            try {
              await ctx.mapService.readNode(userId, id);
              return "present";
            } catch {
              return "trashed";
            }
          }));
          assert.equal(linkStates.filter((state) => state === "trashed").length, 1, "应只移动一个引用后中断");
          assert.equal(linkStates.filter((state) => state === "present").length, 1, "另一个引用应保持原状");
          const { claimMainAgentTask } = await import("./main-agent-handoff.js");
          assert.equal(await claimMainAgentTask(service, userId, batchId, "main"), null, "不确定的部分副作用不得自动重派");
        }
        if (phase === "before-claim" || phase === "claimed") {
          assert.equal((await ctx.mapService.readNode(userId, "old")).id, "old");
        }
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        if (previousMode === undefined) delete process.env.KW_CONCURRENCY_MODE;
        else process.env.KW_CONCURRENCY_MODE = previousMode;
        await removeDirWithRetry(dir);
      }
    });
  }
});
