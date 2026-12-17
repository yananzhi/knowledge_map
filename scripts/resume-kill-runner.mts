#!/usr/bin/env node
/**
 * resume-kill-runner.mts — H 重启续跑 e2e 的被杀子进程（不提交逻辑，只当夹具）。
 *
 * 用法：node --import tsx scripts/resume-kill-runner.mts --dataDir <dir> --userId <u>
 * 行为：startBatchJob 起 4 探索任务（mock planner/sub，子任务 sleep 2.5s 保证
 * "跑一半"可观测）→ 打印 `READY <batchId>` → 永远 hang 住等 SIGKILL。
 * 后台 job 死在本进程；父测试进程负责 scan + resume（跨进程唯一桥梁是落盘）。
 */
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_SRC = path.join(__dirname, "..", "packages", "backend", "src");

const mod = (p: string) => pathToFileURL(p).href;
const { createMockModel } = await import(mod(path.join(BACKEND_SRC, "agents", "mock-llm.js")));
const { startBatchJob } = await import(mod(path.join(BACKEND_SRC, "agents", "orchestrator", "background-batch.js")));

function arg(name: string): string {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0 || !process.argv[i + 1]) throw new Error(`missing --${name}`);
  return process.argv[i + 1];
}

const dataDir = arg("dataDir");
const userId = arg("userId");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const plannerModel = createMockModel({
  multiRound: ["node-a", "node-b", "node-c", "node-d"].map((nodeId, i) => ({
    toolCalls: [{ toolName: "write_subtask_spec", args: {
      taskId: `task-${i + 1}`, type: "explore", description: `探索 ${nodeId}`,
      acceptanceCriteria: [], parentId: "root", inputs: { nodeId },
    } }],
  })).concat([{ toolCalls: [{ toolName: "dispatch_pending", args: {} }] }, { text: "规划完成" }]),
  subsequentResponse: { toolCalls: [{ toolName: "finalize_batch", args: { summary: "ok" } }] },
});

const subAgentModel = createMockModel({
  text: "探索报告：完成",
  onBeforeStream: async () => { await sleep(2500); },
});

const { batchId } = await startBatchJob({
  userId,
  dataDir,
  userRequest: "H kill 测试：探索四个节点",
  parentSessionId: "sess-kill",
  llmConfig: {
    protocol: "openai", provider: "mock", model: "mock-model",
    api_key: "test-key", base_url: "http://mock",
  } as never,
  concurrency: 2,
  plannerModelOverride: plannerModel,
  subAgentModelOverride: subAgentModel,
});

console.log(`READY ${batchId}`);
// Hang 住等杀：后台 job 跑在本进程事件循环里，随进程同生共死。
await new Promise(() => {});
