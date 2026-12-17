/**
 * resume.test.ts — Orchestrator resume 模式单测（S10a）。
 *
 * 验证设计文档 §6.3 的 resume 流程：
 * - T2：造含 interrupted 节点的 batch（模拟进程中断态），调 runOrchestrator({resumeFrom}），
 *   断言 interrupted→pending→running→completed + 批次最终 completed
 * - T5：对同一 interrupted batch 连调两次 scanForResume，第二次 tasksToResume 为空
 *   （幂等：已 interrupted 的不会被再标，completed 的跳过）
 *
 * mock 策略：
 * - resume 跳过 Plan turn（isResume），只走 Review turn（subsequentResponse 调 finalize_batch）
 * - 子 agent mock 直接返回文本报告（explore 薄壳）
 * （2026-09-21 S11 核对：TC-M8-12 等价覆盖：T2 断言 resume 到 completed，T5 断言完成后 scan 跳过；终态回推消息由 batch-terminal-followup.test.ts 的 S-N1 用例覆盖）
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { createMockModel } from "../mock-llm.js";
import { runOrchestrator } from "./orchestrator.js";
import { reconcilePrebuildBatches, resumeUserBatches } from "./resume.js";
import { MapService } from "../../services/map-service.js";
import { LearningPlanService } from "../../services/learning-plan-service.js";
import { ChatService } from "../../services/chat-service.js";
import { startPrebuildBatch } from "../../services/learning-prebuild-service.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import { deleteNodeWithOperation } from "../../services/map/node-delete-operation.js";
import { CURRENT_TASK_BATCH_VERSION } from "@knowledge-world/shared";
import type { TaskBatch, LLMConfig as SharedLLMConfig } from "@knowledge-world/shared";
import type { LLMConfig } from "../../services/llm/llm.js";

const TEST_DIR = path.join(process.cwd(), `data-test-resume-${process.pid}-${Date.now()}`);

const MOCK_LLM_CONFIG: LLMConfig = {
  protocol: "openai",
  provider: "mock",
  model: "mock-model",
  api_key: "mock-key",
  base_url: "http://mock",
  max_tokens: 4096,
};

const TEST_HTML = `<!DOCTYPE html><html><head><title>T</title></head>
<body><div id="anim-test"><canvas id="test-canvas"></canvas></div></body></html>`;

/** 造测试节点（含 HTML + node.json，让 explore 薄壳能预读） */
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
 * 直接造一个模拟"派发中途进程崩了"的 TaskBatch（绕过 planning）。
 * 结构：root(running, 编排占位) + task-1(running, 派发中被 kill)。
 * scanForResume 会把两个 running→interrupted 并都收进 tasksToResume；
 * resume 入口只把 task-1（parentId!==null 真正子任务）→pending（attempt+1），
 * root 占位留 interrupted 不重派。
 */
async function writeInterruptedBatch(userId: string, batchId: string): Promise<void> {
  const now = new Date().toISOString();
  const batch: TaskBatch = {
    _version: CURRENT_TASK_BATCH_VERSION,
    batchId,
    userRequest: "探索节点（中断后恢复）",
    parentSessionId: "sess-resume",
    status: "running",
    concurrency: 1,
    rootTaskId: "root",
    tasks: {
      root: {
        id: "root",
        parentId: null,
        type: "explore",
        spec: { type: "explore", description: "探索节点（中断后恢复）", acceptanceCriteria: [], inputs: {} },
        status: "running", // 编排占位 running（批次进行中）
        childIds: ["task-1"],
        attempt: 0,
        createdAt: now,
      },
      "task-1": {
        id: "task-1",
        parentId: "root",
        type: "explore",
        spec: {
          type: "explore",
          description: "探索节点 A",
          acceptanceCriteria: [],
          inputs: { nodeId: "node-a" },
        },
        status: "running", // 派发中被 kill（真实中断态）
        childIds: [],
        attempt: 1,
        createdAt: now,
        startedAt: now,
      },
    },
    createdAt: now,
    updatedAt: now,
    traceId: "trace-interrupted",
  };
  const taskService = new TaskBatchService(TEST_DIR);
  await taskService.writeBatch(userId, batch);
}

describe("Orchestrator resume (S10a)", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("缺少 LLM 配置时仍将中断的主 Agent 交接标为结果不明", async () => {
    await writeInterruptedBatch("u1", "batch-no-config");
    const service = new TaskBatchService(TEST_DIR);
    const batch = await service.readBatch("u1", "batch-no-config");
    batch.tasks["task-1"] = { ...batch.tasks["task-1"], type: "main-agent",
      spec: { ...batch.tasks["task-1"].spec, type: "main-agent" },
      handoff: { operationId: "op", state: "running", attemptId: "attempt" } };
    await service.writeBatch("u1", batch);
    await resumeUserBatches("u1", TEST_DIR);
    const saved = await service.readBatch("u1", "batch-no-config");
    assert.equal(saved.tasks["task-1"].status, "suspended");
    assert.equal(saved.tasks["task-1"].handoff?.state, "uncertain");
  });

  it("重启时用删除操作日志补齐部分关系清理并完成原 uncertain attempt", async () => {
    const userId = "u-delete-recovery";
    const batchId = "batch-delete-recovery";
    const mapService = new MapService(TEST_DIR);
    await mapService.initUser(userId, [
      { id: "target", label: "待删" },
      { id: "relation-a", label: "关系 A" },
      { id: "relation-b", label: "关系 B" },
    ]);
    for (const id of ["relation-a", "relation-b"]) {
      const node = await mapService.readNode(userId, id);
      node.relations = ["target"];
      await mapService.writeNode(userId, node);
    }
    const originalWriteNode = mapService.writeNode.bind(mapService);
    let failedOnce = false;
    mapService.writeNode = async (id, node) => {
      if (node.id === "relation-b" && node.relations.length === 0 && !failedOnce) {
        failedOnce = true;
        throw new Error("simulated process interruption during relations cleanup");
      }
      await originalWriteNode(id, node);
    };
    await assert.rejects(
      () => deleteNodeWithOperation(mapService, userId, "target", undefined, `${batchId}/delete`),
      /simulated process interruption/,
    );
    mapService.writeNode = originalWriteNode;

    const now = new Date().toISOString();
    const batch: TaskBatch = {
      _version: CURRENT_TASK_BATCH_VERSION, batchId, userRequest: "删除待删节点", parentSessionId: "session",
      status: "running", concurrency: 1, rootTaskId: "root", traceId: "trace", createdAt: now, updatedAt: now,
      tasks: {
        root: { id: "root", parentId: null, type: "explore", status: "running", childIds: ["delete"], attempt: 0, createdAt: now,
          spec: { type: "explore", description: "root", acceptanceCriteria: [], inputs: {} } },
        delete: { id: "delete", parentId: "root", type: "main-agent", status: "running", childIds: [], attempt: 1, createdAt: now,
          spec: { type: "main-agent", description: "删除待删节点", acceptanceCriteria: ["节点已删除"], inputs: {
            constraints: { verification: { tool: "delete_node", args: { node_id: "target" } } },
          } },
          handoff: { operationId: `${batchId}/delete`, state: "running", attemptId: "attempt-1" } },
      },
    };
    const service = new TaskBatchService(TEST_DIR);
    await service.writeBatch(userId, batch);
    await resumeUserBatches(userId, TEST_DIR, mapService);

    const recovered = await service.readBatch(userId, batchId);
    assert.equal(recovered.tasks.delete.status, "completed");
    assert.equal(recovered.tasks.delete.handoff?.state, "completed");
    assert.match(recovered.tasks.delete.result?.report ?? "", /副作用日志恢复/);
    assert.equal((await mapService.readNode(userId, "relation-b")).relations.includes("target"), false);
    const trash = await mapService.readTrash(userId);
    assert.equal(trash.entries.some((entry) => entry.id === "target"), true);
  });

  it("T2: resume interrupted→completed（跳过 planning，重派 interrupted 节点）", async () => {
    await setupNode("u1", "node-a");
    const batchId = "batch-resume-t2";
    await writeInterruptedBatch("u1", batchId);

    // 真实流程：resumeAllBatches 先 scanForResume（running→interrupted）再 resume。
    // 这里也先 scan，让 task-1 从 running→interrupted，resume 入口才能 interrupted→pending。
    const taskService0 = new TaskBatchService(TEST_DIR);
    await taskService0.scanForResume("u1");

    // resume 不走 Plan turn（isResume 跳过 planning），只走 Review turn。
    // Review turn 是唯一一次 streamText 调用，直接配单轮 finalize_batch。
    // 若 resume 错误地走了 Plan turn，Plan 会消费这轮 finalize_batch——
    // Plan system prompt 不该调 finalize_batch，行为会异常（finalizeTriggered 但无子任务），
    // 测试能抓到（status 不会到 completed）。
    const plannerModel = createMockModel({
      toolCalls: [{ toolName: "finalize_batch", args: { summary: "resume 后全部通过" } }],
    });

    // 子 agent mock：直接返回文本报告（explore 薄壳）
    const subAgentModel = createMockModel({ text: "resume 后探索报告：找到目标" });

    const result = await runOrchestrator({
      userId: "u1",
      dataDir: TEST_DIR,
      userRequest: "探索节点（中断后恢复）",
      parentSessionId: "sess-resume",
      llmConfig: MOCK_LLM_CONFIG,
      plannerModelOverride: plannerModel,
      subAgentModelOverride: subAgentModel,
      concurrency: 1,
      resumeFrom: { batchId },
    });

    // 断言：批次最终 completed（resume 重派 task-1: interrupted→pending→running→completed→reviewing→completed）
    assert.equal(result.status, "completed", `resume 后批次应 completed，实际 status=${result.status}`);
    assert.equal(result.batchId, batchId, "resume 应复用原 batchId");
    // task-1 应 completed 且有结果（attempt 从 1→2，因 resume 入口 attempt+1）
    assert.equal(result.tasks["task-1"]?.status, "completed", "task-1 应被重派到 completed");
    assert.ok(result.tasks["task-1"]?.result, "task-1 应有结果");
    assert.equal(result.tasks["task-1"]?.attempt, 2, "task-1 attempt 应 +1（1→2）");
    // root 占位不被重派执行，但 finalize 收尾时同步终态为 completed（B2 终态加固：
    // root 恒 interrupted/running 会污染进度统计；“不重派”指不执行，只终态标记）。
    assert.equal(result.tasks["root"]?.status, "completed", "root 占位应随 finalize 终态为 completed");
    assert.ok(
      result.report.includes("resume 后探索报告"),
      `report 应含子任务报告，实际: ${result.report}`,
    );

    // 落盘可读回，状态一致
    const taskService = new TaskBatchService(TEST_DIR);
    const persisted = await taskService.readBatch("u1", batchId);
    assert.equal(persisted.status, "completed");
    assert.equal(persisted.tasks["task-1"].status, "completed");
    assert.equal(persisted.tasks["task-1"].attempt, 2);
  });

  it("T5: resume 幂等——第二次 scanForResume tasksToResume 为空（interrupted 不重复收）", async () => {
    await setupNode("u2", "node-b");
    const batchId = "batch-resume-t5";
    await writeInterruptedBatch("u2", batchId);

    const taskService = new TaskBatchService(TEST_DIR);

    // 第一次 scan：root(running) + task-1(running) → 两个都标 interrupted 并收进 tasksToResume
    const firstScan = await taskService.scanForResume("u2");
    assert.equal(firstScan.length, 1, "应扫到 1 个未完成批次");
    assert.equal(firstScan[0].batchId, batchId);
    assert.deepEqual(
      firstScan[0].tasksToResume.sort(),
      ["root", "task-1"],
      `第一次 scan tasksToResume 应含 root + task-1，实际: ${JSON.stringify(firstScan[0].tasksToResume)}`,
    );

    // 验证 scan 副作用：两个节点都标 interrupted
    const afterFirst = await taskService.readBatch("u2", batchId);
    assert.equal(afterFirst.tasks["root"].status, "interrupted");
    assert.equal(afterFirst.tasks["task-1"].status, "interrupted");

    // 第二次 scan：root + task-1 已是 interrupted（scanForResume 只收 running/suspended→interrupted
    // 和 pending，不收已是 interrupted 的）→ tasksToResume 为空。这就是幂等：
    // 多次重启不会重复把 interrupted 当待重派任务。
    const secondScan = await taskService.scanForResume("u2");
    assert.equal(secondScan.length, 1, "批次仍未完成，仍应被扫到");
    assert.equal(secondScan[0].batchId, batchId);
    assert.deepEqual(
      secondScan[0].tasksToResume,
      [],
      `第二次 scan tasksToResume 应为空（interrupted 不重复收），实际: ${JSON.stringify(secondScan[0].tasksToResume)}`,
    );

    // resume 跑完后批次 completed，再 scan 应跳过该批次（不返回）
    const plannerModel = createMockModel({
      toolCalls: [{ toolName: "finalize_batch", args: { summary: "done" } }],
    });
    const subAgentModel = createMockModel({ text: "T5 子任务报告" });
    await runOrchestrator({
      userId: "u2",
      dataDir: TEST_DIR,
      userRequest: "探索节点（中断后恢复）",
      parentSessionId: "sess-resume",
      llmConfig: MOCK_LLM_CONFIG,
      plannerModelOverride: plannerModel,
      subAgentModelOverride: subAgentModel,
      concurrency: 1,
      resumeFrom: { batchId },
    });

    // 第三次 scan：批次已 completed，scanForResume 跳过（不返回该批次）
    const thirdScan = await taskService.scanForResume("u2");
    const stillPending = thirdScan.find(r => r.batchId === batchId);
    assert.equal(stillPending, undefined, "resume 完成后 scanForResume 应跳过 completed 批次");
  });

  it("T-selfloop: planning 中断批次含自依赖 pending，resume 应派发（自边视为满足）", async () => {
    // 线上事故 batch-36536_674rjy 复现：planning 态批次 + root interrupted + 全部
    // pending，其中 intro 的 spec.dependsOn 含自己 → dispatch 永远取不到 ready
    // pending，resume 10ms 空转返回 planning，"恢复完成"谎报成功。
    // 修复后：自依赖边视为满足，任务照常派发，批次可 completed。
    await setupNode("u-self", "node-s");
    const batchId = "batch-resume-selfloop";
    const now = new Date().toISOString();
    const batch: TaskBatch = {
      _version: CURRENT_TASK_BATCH_VERSION,
      batchId,
      userRequest: "自依赖中断恢复",
      parentSessionId: "sess-self",
      status: "planning",
      concurrency: 1,
      rootTaskId: "root",
      tasks: {
        root: {
          id: "root",
          parentId: null,
          type: "explore",
          spec: { type: "explore", description: "自依赖中断恢复", acceptanceCriteria: [], inputs: {} },
          status: "interrupted",
          childIds: ["task-self"],
          attempt: 0,
          createdAt: now,
        },
        "task-self": {
          id: "task-self",
          parentId: "root",
          type: "explore",
          spec: {
            type: "explore",
            description: "自依赖任务",
            acceptanceCriteria: [],
            inputs: { nodeId: "node-s" },
            dependsOn: ["task-self"],
          },
          status: "pending",
          childIds: [],
          attempt: 0,
          createdAt: now,
        },
      },
      createdAt: now,
      updatedAt: now,
      traceId: "trace-selfloop",
    };
    await new TaskBatchService(TEST_DIR).writeBatch("u-self", batch);

    const plannerModel = createMockModel({
      toolCalls: [{ toolName: "finalize_batch", args: { summary: "自依赖恢复后通过" } }],
    });
    const subAgentModel = createMockModel({ text: "自依赖任务报告" });

    const result = await runOrchestrator({
      userId: "u-self",
      dataDir: TEST_DIR,
      userRequest: "自依赖中断恢复",
      parentSessionId: "sess-self",
      llmConfig: MOCK_LLM_CONFIG,
      plannerModelOverride: plannerModel,
      subAgentModelOverride: subAgentModel,
      concurrency: 1,
      resumeFrom: { batchId },
    });

    assert.equal(result.status, "completed", `自依赖任务应被派发执行，实际 status=${result.status}`);
    assert.equal(result.tasks["task-self"]?.status, "completed", "task-self 应 completed");
  });
});

describe("C4-G2 重启收敛 prebuild（状态同步+回填+失败上报，无 LLM）", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  async function setupPrebuild(userId: string, batchId: string, sessionId: string) {
    const mapService = new MapService(TEST_DIR);
    await mapService.initUser(userId, [{ id: "math", label: "数学" }]);
    const plans = new LearningPlanService(mapService);
    const plan = await plans.createPlan(userId, {
      goal: "学习勾股定理",
      goal_concept: "勾股定理",
      overview: { purpose: "入门", status: "pending" },
      prerequisites: [],
      concepts: [
        { id: "c1", parent_id: null, concept: "勾股定理", depends_on: [], tasks: [
          { task_type: "intro", target_concept: "勾股定理" },
          // 用 quiz 而非 exercise：预构建自 2026-10-05 起不再建练习页（只剩 intro + quiz）
          { task_type: "quiz", target_concept: "勾股定理" },
        ] },
      ],
    } as never);
    await startPrebuildBatch({
      dataDir: TEST_DIR, userId, plans, mapService,
      taskService: new TaskBatchService(TEST_DIR),
      sessionId, runner: () => {}, idGen: () => batchId,
    }, { planId: plan.id, scope: "full", slugs: { "勾股定理": "pythagoras" } });
    return { plans, planId: plan.id };
  }

  it("终态 failed + plan running → 同步 failed + 会话收到失败清单", async () => {
    const chat = new ChatService(TEST_DIR);
    const session = await chat.createSession("u3", { title: "t" });
    const { plans, planId } = await setupPrebuild("u3", "batch-g2-1", session.id);
    const tasks = new TaskBatchService(TEST_DIR);
    // intro 页真失败，quiz 页取消（cancelBatchJob 落取消文案；模拟 cancel 后进程死，runner 没跑）
    await tasks.updateTaskStatus("u3", "batch-g2-1", "pythagoras-intro", "failed", {
      result: { status: "failed", report: "页面生成失败：超时", artifacts: { updatedNodeIds: [], files: [] }, metrics: { steps: 1, durationMs: 10 } },
    });
    await tasks.updateTaskStatus("u3", "batch-g2-1", "pythagoras-quiz", "failed", {
      result: { status: "failed", report: "用户取消（cancel_batch），未执行", artifacts: { updatedNodeIds: [], files: [] }, metrics: { steps: 0, durationMs: 0 } },
    });
    const batch = await tasks.readBatch("u3", "batch-g2-1");
    await tasks.writeBatch("u3", { ...batch, status: "failed" });

    const out = await reconcilePrebuildBatches("u3", TEST_DIR);
    assert.deepEqual(out, ["batch-g2-1:synced-failed"]);
    assert.equal((await plans.getPlan("u3", planId))?.prebuild?.status, "failed");
    const text = ((await chat.readSession("u3", session.id))?.messages ?? []).map((m) => m.content).join("\n");
    assert.ok(text.includes("pythagoras-intro"), "失败清单应列真失败页");
    assert.ok(!text.includes("pythagoras-quiz"), "取消页不得列入失败清单");
  });

  it("终态 completed + 已完成槽位 → 回填 + 同步 completed", async () => {
    const chat = new ChatService(TEST_DIR);
    const session = await chat.createSession("u4", { title: "t" });
    const { plans, planId } = await setupPrebuild("u4", "batch-g2-2", session.id);
    const tasks = new TaskBatchService(TEST_DIR);
    await tasks.updateTaskStatus("u4", "batch-g2-2", "pythagoras-intro", "completed");
    await tasks.updateTaskStatus("u4", "batch-g2-2", "pythagoras-quiz", "completed");
    const batch = await tasks.readBatch("u4", "batch-g2-2");
    await tasks.writeBatch("u4", { ...batch, status: "completed" });

    const out = await reconcilePrebuildBatches("u4", TEST_DIR);
    assert.deepEqual(out, ["batch-g2-2:synced-completed"]);
    const reread = await plans.getPlan("u4", planId);
    assert.equal(reread?.concepts[0].tasks[0].node_id, "pythagoras-intro", "已完成槽位回填");
    assert.equal(reread?.concepts[0].tasks[1].node_id, "pythagoras-quiz");
    assert.equal(reread?.prebuild?.status, "completed");
  });

  it("无 sidecar → 空结果不崩", async () => {
    const out = await reconcilePrebuildBatches("nobody", TEST_DIR);
    assert.deepEqual(out, []);
  });
});
