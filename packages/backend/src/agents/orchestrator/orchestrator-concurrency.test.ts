/**
 * orchestrator-concurrency.test.ts — S8c 并发池逻辑验证。
 *
 * 用 mock-llm 的 onBeforeStream 钩子在 doStream 入口插桩，精确制造并发态，
 * 断言：
 * - T6 并发峰值：concurrency=3 + 5 子任务 → maxInFlight 恰好 3（不超过池大小）
 * - T7 无重复派发：5 个 task 各被派发恰好 1 次（无残留 running/无 duplicate）
 * - T8 无丢更新：5 个子任务各返回不同 report，final batch 全部保留
 * - T9 写临界区串行：withBatchWrite 内 maxWriteInFlight===1
 *
 * mock-llm 不经全局 LLM Semaphore（modelOverride 绕过 createModel），所以
 * 并发池的 Semaphore(N) 是唯一限流——onBeforeStream 观察到的 inFlight 直接
 * 反映派发池的并发度。
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { createMockModel } from "../mock-llm.js";
import { runOrchestrator } from "./orchestrator.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import type { LLMConfig } from "../../services/llm/llm.js";

const TEST_DIR = path.join(process.cwd(), `data-test-orch-conc-${process.pid}-${Date.now()}`);
const MOCK_LLM_CONFIG: LLMConfig = {
  protocol: "openai", provider: "mock", model: "mock-model",
  api_key: "mock-key", base_url: "http://mock", max_tokens: 4096,
};

const TEST_HTML = `<!DOCTYPE html><html><head><title>T</title></head>
<body><div id="anim-test"><canvas id="test-canvas"></canvas></div></body></html>`;

async function setupNode(userId: string, nodeId: string): Promise<void> {
  const nodeDir = path.join(TEST_DIR, userId, "nodes", nodeId);
  await fse.ensureDir(nodeDir);
  await fse.writeFile(path.join(nodeDir, `${nodeId}.html`), TEST_HTML);
  await fse.writeJson(path.join(nodeDir, "node.json"), {
    id: nodeId, label: nodeId, parent: "root", children: [],
    status: "need_review", node_type: "page", html_files: [`${nodeId}.html`],
  });
}

/**
 * 造 planner mock：规划 N 个 explore 子任务（task-0..task-N）+ dispatch_pending + 文本总结，
 * Review turn 调 finalize_batch。
 */
function makePlannerMock(taskCount: number) {
  const writeSpecs = Array.from({ length: taskCount }, (_, i) =>
    ({ toolCalls: [{ toolName: "write_subtask_spec", args: {
      taskId: `task-${i}`, type: "explore", description: `探索 ${i}`,
      acceptanceCriteria: [], parentId: "root", inputs: { nodeId: `node-${i}` },
    } }] }),
  );
  return createMockModel({
    multiRound: [
      ...writeSpecs,
      { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
      { text: "已规划并触发派发" },
    ],
    subsequentResponse: {
      toolCalls: [{ toolName: "finalize_batch", args: { summary: "全部通过" } }],
    },
  });
}

/** 造 N 个测试节点 */
async function setupNodes(userId: string, count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    await setupNode(userId, `node-${i}`);
  }
}

describe("Orchestrator 并发池 (S8c)", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("T6：concurrency=3 + 5 子任务 → 并发峰值恰好 3（不超过池大小）", async () => {
    await setupNodes("u1", 5);

    let inFlight = 0;
    let maxInFlight = 0;
    // gate：doStream 进入后阻塞，直到测试放行
    let releaseGate: () => void = () => {};
    const gatePromise = new Promise<void>(resolve => { releaseGate = resolve; });
    let enteredCount = 0;

    const subAgentModel = createMockModel({
      // 5 轮响应（每个子任务 1 轮 explore，单步文本结束）
      multiRound: Array.from({ length: 5 }, (_, i) => ({ text: `报告-${i}` })),
      onBeforeStream: async () => {
        inFlight++;
        enteredCount++;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        // 前 3 个进入后阻塞在 gate（制造并发峰值），第 4+ 个被 Semaphore 挡在外面
        if (enteredCount <= 3) {
          await gatePromise;
        }
        // 放行后递减（在 doStream 真正返回前递减，近似）
        inFlight--;
      },
    });

    // 启动 orchestrator（不 await），让它跑到 doStream 卡在 gate
    const orchPromise = runOrchestrator({
      userId: "u1", dataDir: TEST_DIR, userRequest: "探索 5 节点", parentSessionId: "s",
      llmConfig: MOCK_LLM_CONFIG,
      plannerModelOverride: makePlannerMock(5),
      subAgentModelOverride: subAgentModel,
      concurrency: 3,
    });

    // 等待前 3 个 doStream 都进入 gate（轮询 enteredCount）
    const startWait = Date.now();
    while (enteredCount < 3 && Date.now() - startWait < 5000) {
      await new Promise(r => setTimeout(r, 20));
    }
    assert.equal(enteredCount, 3, `前 3 个应进入 doStream，实际 enteredCount=${enteredCount}`);
    assert.equal(maxInFlight, 3, "并发峰值应为 3");

    // 放行 gate，让 3 个完成，剩下 2 个随后进入
    releaseGate();

    const result = await orchPromise;

    assert.ok(result.status === "completed" || result.status === "reviewing",
      `批次应完成/审核，实际 status=${result.status}`);
    // 池大小 3，峰值不应超过 3
    assert.ok(maxInFlight <= 3, `并发峰值 ${maxInFlight} 不应超过池大小 3`);
    assert.equal(maxInFlight, 3, "并发峰值应恰好等于池大小 3");
  });

  it("T7：concurrency=3 + 5 子任务 → 无重复派发（各 task 恰好派发 1 次）", async () => {
    await setupNodes("u2", 5);

    const dispatchedTaskIds: string[] = [];
    // 用 onCallOptions 捕获每次 doStream 的 prompt（含 taskId）——但 prompt 不直接含 taskId。
    // 改用：每个子任务返回唯一 report，通过 final batch 的 task 状态判断重复。
    // 真正的"重复派发"会表现为某 task 被 mark running 两次 → 但 withBatchWrite 临界区防住了。
    // 这里验证最终态：5 个 task 都 completed，无残留 running/pending。
    const subAgentModel = createMockModel({
      multiRound: Array.from({ length: 5 }, (_, i) => ({ text: `唯一报告-${i}` })),
      onBeforeStream: async () => {
        // 微延迟放大竞态窗口，让重复 pick 有机会发生
        await new Promise(r => setTimeout(r, 5));
      },
    });

    const result = await runOrchestrator({
      userId: "u2", dataDir: TEST_DIR, userRequest: "r", parentSessionId: "s",
      llmConfig: MOCK_LLM_CONFIG,
      plannerModelOverride: makePlannerMock(5),
      subAgentModelOverride: subAgentModel,
      concurrency: 3,
    });

    // 5 个 task 都应是 completed（无残留 running/pending = 无重复派发卡死）
    for (let i = 0; i < 5; i++) {
      const t = result.tasks[`task-${i}`];
      assert.ok(t, `task-${i} 应存在`);
      assert.equal(t.status, "completed", `task-${i} 应 completed，实际 ${t.status}`);
    }
    // 恰好 5 个顶层子任务（无额外 duplicate task）
    const topLevelTasks = Object.values(result.tasks).filter(t => t.id !== "root");
    assert.equal(topLevelTasks.length, 5, `应恰好 5 个子任务，实际 ${topLevelTasks.length}`);
  });

  it("T8：concurrency=3 + 5 子任务各不同 report → 无丢更新（全部保留）", async () => {
    await setupNodes("u3", 5);

    const subAgentModel = createMockModel({
      multiRound: Array.from({ length: 5 }, (_, i) => ({ text: `唯一报告-${i}` })),
      onBeforeStream: async () => {
        await new Promise(r => setTimeout(r, 5));
      },
    });

    const result = await runOrchestrator({
      userId: "u3", dataDir: TEST_DIR, userRequest: "r", parentSessionId: "s",
      llmConfig: MOCK_LLM_CONFIG,
      plannerModelOverride: makePlannerMock(5),
      subAgentModelOverride: subAgentModel,
      concurrency: 3,
    });

    // 落盘读回验证
    const taskService = new TaskBatchService(TEST_DIR);
    const batch = await taskService.readBatch("u3", result.batchId);

    // 5 个 report 全部保留（无互相覆盖）。Under concurrency, the mock's
    // multiRound responses are consumed in non-deterministic order, so we
    // can't assert task-i got report-i — instead verify all 5 tasks have
    // reports and the set of reports has 5 unique values (no lost update).
    const reports = new Set<string>();
    for (let i = 0; i < 5; i++) {
      const t = batch.tasks[`task-${i}`];
      assert.ok(t.result, `task-${i} 应有 result`);
      assert.ok(t.result.report, `task-${i} 应有 report`);
      reports.add(t.result.report);
    }
    assert.equal(reports.size, 5, `5 个 report 应互不相同（无覆盖），实际: ${[...reports].join(", ")}`);
  });

  it("T9：concurrency=3 → withBatchWrite 写临界区串行（maxWriteInFlight===1）", async () => {
    await setupNodes("u4", 5);

    // 插桩 TaskBatchService.withBatchWrite：计数并发进入
    let writeInFlight = 0;
    let maxWriteInFlight = 0;
    const origService = TaskBatchService;
    // monkey-patch withBatchWrite 包装计数
    const origWithBatchWrite = origService.prototype.withBatchWrite;
    origService.prototype.withBatchWrite = function <T>(this: TaskBatchService, userId: string, batchId: string, fn: () => Promise<T>): Promise<T> {
      // 计数必须放在 origWithBatchWrite 串行化之后（即 fn 内部），
      // 否则 3 个并发 wrapper 都先 ++ 再排队，会误报 maxWriteInFlight=3。
      return origWithBatchWrite.call(this, userId, batchId, async () => {
        writeInFlight++;
        if (writeInFlight > maxWriteInFlight) maxWriteInFlight = writeInFlight;
        try {
          return await fn();
        } finally {
          writeInFlight--;
        }
      });
    };

    try {
      const subAgentModel = createMockModel({
        multiRound: Array.from({ length: 5 }, (_, i) => ({ text: `报告-${i}` })),
        onBeforeStream: async () => {
          await new Promise(r => setTimeout(r, 5));
        },
      });

      await runOrchestrator({
        userId: "u4", dataDir: TEST_DIR, userRequest: "r", parentSessionId: "s",
        llmConfig: MOCK_LLM_CONFIG,
        plannerModelOverride: makePlannerMock(5),
        subAgentModelOverride: subAgentModel,
        concurrency: 3,
      });

      assert.equal(maxWriteInFlight, 1, `写临界区应串行 maxWriteInFlight===1，实际 ${maxWriteInFlight}`);
    } finally {
      origService.prototype.withBatchWrite = origWithBatchWrite;
    }
  });
});
