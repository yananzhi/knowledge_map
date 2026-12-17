import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import path from "node:path";
import { CURRENT_TASK_BATCH_VERSION, type TaskBatch } from "@knowledge-world/shared";
import { MapService } from "../../services/map-service.js";
import { ChatService } from "../../services/chat-service.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import { listDataScopes } from "../../services/knowledge-maps/paths.js";

async function freePort(): Promise<number> {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const port = address.port;
  await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  return port;
}

describe("两种后端启动入口恢复交接", () => {
  for (const entry of ["index.ts", "server-main.ts"] as const) {
    it(`${entry} 启动后通过 HTTP 展示中断交接，即使没有模型配置`, async () => {
      const dir = path.join(process.cwd(), `data-test-handoff-start-${entry}-${process.pid}-${Date.now()}`);
      const userId = "handoff-start";
      const batchId = "batch-startup-test";
      const map = new MapService(dir);
      await map.initUser(userId, [{ id: "old", label: "旧页" }]);
      const session = await new ChatService(dir).createSession(userId);
      const now = new Date().toISOString();
      const batch: TaskBatch = {
        _version: CURRENT_TASK_BATCH_VERSION, batchId, userRequest: "删除旧页", parentSessionId: session.id,
        status: "running", concurrency: 1, rootTaskId: "root", createdAt: now, updatedAt: now, traceId: "trace",
        tasks: {
          root: { id: "root", parentId: null, type: "explore", status: "running", childIds: ["main"], attempt: 0, createdAt: now, spec: { type: "explore", description: "root", acceptanceCriteria: [], inputs: {} } },
          main: { id: "main", parentId: "root", type: "main-agent", status: "running", childIds: [], attempt: 1, createdAt: now, spec: { type: "main-agent", description: "删除旧页", acceptanceCriteria: [], inputs: {} }, handoff: { operationId: "operation", state: "running", attemptId: "attempt" } },
        },
      };
      await new TaskBatchService(dir).writeBatch(userId, batch);
      const port = await freePort();
      const child = spawn(process.execPath, ["--import", "tsx", `src/${entry}`], {
        cwd: process.cwd(), env: { ...process.env, DATA_DIR: dir, BACKEND_PORT: String(port), BACKEND_HOST: "127.0.0.1", AUTH_USERNAME: "", AUTH_PASSWORD: "" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.stdout?.resume();
      child.stderr?.resume();
      try {
        const deadline = Date.now() + 45_000;
        let found = false;
        while (Date.now() < deadline) {
          if (child.exitCode !== null) throw new Error(`后端提前退出：${child.exitCode}`);
          try {
            const response = await fetch(`http://127.0.0.1:${port}/api/batches/${userId}/${batchId}`);
            if (response.ok) {
              const body = await response.json() as { tasks: Array<{ taskId: string; reportSummary?: string }> };
              if (body.tasks.find((task) => task.taskId === "main")?.reportSummary?.includes("结果不明")) { found = true; break; }
            }
          } catch { /* 服务尚未监听 */ }
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        assert.ok(found, "启动恢复应在 HTTP 快照中展示结果不明");
        // 启动期自动迁移后，活动数据在 V1 兼容图；旧目录只作回退副本。
        const scopes = await listDataScopes(dir);
        const scope = scopes.find((s) => s.layout === "v1" && s.userId === userId) ?? {
          dataDir: dir,
          dirKey: userId,
        };
        const batchNow = await new TaskBatchService(scope.dataDir).readBatch(scope.dirKey, batchId);
        assert.equal(batchNow.tasks.main.handoff?.state, "uncertain");
        assert.equal((await new MapService(scope.dataDir).readNode(scope.dirKey, "old")).id, "old");
      } finally {
        if (child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, "exit"); }
        await removeDirWithRetry(dir);
      }
    });
  }
});
