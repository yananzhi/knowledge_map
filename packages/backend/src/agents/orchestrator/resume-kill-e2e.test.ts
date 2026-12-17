/**
 * resume-kill-e2e.test.ts — H 重启续跑 e2e（真杀进程，mock LLM 0 token）。
 *
 * P1/resume.test.ts 只 mock 证过"状态机可续"；本文件证"进程死后仅凭落盘可接回"：
 * 子进程起 batch 跑一半 → 父进程 SIGKILL → 父进程 scanForResume + resumeFrom →
 * 终态 completed 全收敛。
 *
 * 杀点选择：completed>=1（已有交付）且仍有未终态任务（running/pending 存在）。
 * 原子发布保证（task-batch-service）：kill 落在写中间态时，读者只看到旧完整版或
 * 新完整版，scan 不会读到撕裂文件——本测试每次跑都在证这一点。
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fse from "fs-extra";
import { createMockModel } from "../mock-llm.js";
import { TestContext } from "../test-context.js";
import { MapService } from "../../services/map-service.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { runOrchestrator } from "./orchestrator.js";
import { queryBatchJob } from "./background-batch.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import { __clearBatchControlRegistryForTests } from "./batch-control.js";
import type { LLMConfig } from "../../services/llm/llm.js";

const TEST_DIR = path.join(process.cwd(), `data-test-resume-kill-${process.pid}-${Date.now()}`);
const USER = "u-kill";
const RUNNER = path.join(process.cwd(), "..", "..", "scripts", "resume-kill-runner.mts");

const MOCK_LLM_CONFIG: LLMConfig = {
  protocol: "openai",
  provider: "mock",
  model: "mock-model",
  api_key: "test-key",
  base_url: "http://mock",
  max_tokens: 4096,
};

async function seedExploreNode(nodeId: string): Promise<void> {
  const mapService = new MapService(TEST_DIR);
  await mapService.addNode(USER, "math", { id: nodeId, label: nodeId });
  await mapService.addHtmlFile(USER, nodeId, `${nodeId}.html`,
    `<!DOCTYPE html><html><head><title>T</title></head><body><div id="a"></div></body></html>`);
}

async function waitReady(child: ChildProcess): Promise<string> {
  let buf = "";
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`runner 意外退出（code=${child.exitCode}）`);
    const m = buf.match(/READY (\S+)/);
    if (m) return m[1];
    const [chunk] = await Promise.race([
      once(child.stdout!, "data").then(([c]) => [c] as const),
      new Promise((r) => setTimeout(() => r([null] as const), 500)),
    ]);
    if (chunk) buf += String(chunk);
  }
  throw new Error("等 runner READY 超时 60s");
}

async function pollMidRun(batchId: string) {
  const deadline = Date.now() + 90_000;
  for (;;) {
    const s = await queryBatchJob(USER, TEST_DIR, batchId);
    if (s.status !== "running" && s.status !== "planning") {
      throw new Error(`batch 跑飞：杀点前已终态 ${s.status}（mock 太快或失败）`);
    }
    // 杀点：已有交付 + 仍有未终态（在途 running 或待派 pending 至少其一）
    if (s.completed >= 1 && (s.running >= 1 || s.pending >= 1)) return s;
    if (Date.now() > deadline) throw new Error(`等杀点超时 90s：${JSON.stringify(s)}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

describe("H 重启续跑 e2e（真杀进程）", () => {
  let child: ChildProcess | null = null;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    __clearBatchControlRegistryForTests();
    const ctx = new TestContext(TEST_DIR);
    await ctx.initUser(USER, [{ id: "math", label: "数学" }]);
    for (const n of ["node-a", "node-b", "node-c", "node-d"]) await seedExploreNode(n);
  });

  afterEach(async () => {
    try {
      if (child && child.exitCode === null) child.kill();
    } catch { /* 已死无妨 */ }
    child = null;
    await removeDirWithRetry(TEST_DIR);
    __clearBatchControlRegistryForTests();
  });

  it("batch 跑一半杀进程 → 新进程 scan 接回 → resume 全收敛 completed", async () => {
    // node entry 传原生反斜杠绝对路径（无 shell 原样透传，node 可解析；
    // file:// 只适用于 import()，见 runner 内 pathToFileURL）。
    child = spawn(process.execPath, ["--import", "tsx", RUNNER, "--dataDir", TEST_DIR, "--userId", USER], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    // 子进程 stderr 排空（不管内容，防 pipe 撑爆 hang 住子进程）
    child.stderr?.on("data", () => {});
    const batchId = await waitReady(child);
    assert.match(batchId, /^(batch|prebuild)-/, `batchId 形状合法，实际 ${batchId}`);

    const mid = await pollMidRun(batchId);
    assert.ok(mid.completed >= 1, "杀时已有交付");

    // 真杀：SIGTERM（Windows 下直接终止进程，内存锁表/在途 promise 全部消失）
    child.kill();
    await once(child, "exit");

    // 新进程（本测试进程）仅凭落盘接回：scan 应找到该 batch 且有待重派任务
    const taskService = new TaskBatchService(TEST_DIR);
    const scan = await taskService.scanForResume(USER);
    const hit = scan.find((r) => r.batchId === batchId);
    assert.ok(hit, `scanForResume 应找到被杀 batch，实际扫到: ${scan.map((r) => r.batchId).join(",") || "(空)"}`);
    assert.ok(hit.tasksToResume.length > 0, `应有待重派任务，实际 ${hit.tasksToResume.length}`);

    // resumeFrom 续跑（review 直接 finalize；子任务快 mock）
    const result = await runOrchestrator({
      userId: USER,
      dataDir: TEST_DIR,
      userRequest: "H kill 测试：探索四个节点",
      parentSessionId: "sess-kill",
      llmConfig: MOCK_LLM_CONFIG,
      plannerModelOverride: createMockModel({
        toolCalls: [{ toolName: "finalize_batch", args: { summary: "resume 后全部通过" } }],
      }),
      subAgentModelOverride: createMockModel({ text: "resume 后探索报告" }),
      concurrency: 2,
      resumeFrom: { batchId },
    });

    assert.equal(result.batchId, batchId, "resume 复用原 batchId");
    assert.equal(result.status, "completed", `resume 后应 completed，实际 ${result.status}`);
    for (const t of Object.values(result.tasks).filter((x) => x.id !== result.batchId && x.id !== "root")) {
      assert.equal(t.status, "completed", `任务 ${t.id} 应 completed，实际 ${t.status}`);
    }
    const persisted = await taskService.readBatch(USER, batchId);
    assert.equal(persisted.status, "completed", "落盘终态 completed");
  });
});
