import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "../services/map-service.js";
import { LearningPlanService } from "../services/learning-plan-service.js";
import { TaskBatchService } from "../services/task-batch-service.js";
import { ChatService } from "../services/chat-service.js";
import { startPrebuildBatch } from "../services/learning-prebuild-service.js";
import { handlePrebuildProgressEvent, handlePrebuildBatchDone, replayPrebuildBackfill } from "./prebuild-followup.js";
import { CANCEL_TASK_REPORT } from "./orchestrator/background-batch.js";

const TEST_DIR = path.join(process.cwd(), "data-test-prebuild-followup");
const DATA_DIR = path.join(TEST_DIR, "data");
const USER_ID = "user-followup";
const NOW = "2026-09-08T12:00:00.000Z";
const SLUGS = { "角度": "angle", "直角三角形": "right-triangle" };

describe("learning-prebuild S4 回填与失败上报", () => {
  let mapService: MapService;
  let plans: LearningPlanService;
  let tasks: TaskBatchService;
  let chat: ChatService;
  let planId: string;
  let sessionId: string;
  let batchId: string;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    mapService = new MapService(DATA_DIR);
    await mapService.initUser(USER_ID, [{ id: "math", label: "数学" }]);
    plans = new LearningPlanService(mapService, { nowFn: () => NOW });
    tasks = new TaskBatchService(DATA_DIR);
    chat = new ChatService(DATA_DIR);
    const session = await chat.createSession(USER_ID, { title: "test" });
    sessionId = session.id;
    const plan = await plans.createPlan(USER_ID, {
      goal: "学习直角三角形",
      goal_concept: "直角三角形",
      overview: { purpose: "入门", status: "pending" },
      prerequisites: [],
      concepts: [
        { id: "c-angle", parent_id: null, concept: "角度", depends_on: [], tasks: [{ task_type: "intro", target_concept: "角度" }, { task_type: "quiz", target_concept: "角度" }] },
        { id: "c-right", parent_id: null, concept: "直角三角形", depends_on: ["c-angle"], tasks: [{ task_type: "intro", target_concept: "直角三角形" }] },
      ] as never,
      applications: [],
    });
    planId = plan.id;
    const out = await startPrebuildBatch(
      {
        dataDir: DATA_DIR,
        userId: USER_ID,
        plans,
        mapService,
        taskService: tasks,
        sessionId,
        selectedNodeId: "math",
        idGen: () => "batch-followup-1",
        runner: () => {},
      },
      { planId, scope: "full", slugs: SLUGS },
    );
    batchId = out.batch_id;
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  function deps() {
    return { dataDir: DATA_DIR, userId: USER_ID, plans, taskService: tasks, chatService: chat, sessionId };
  }

  it("单页完成事件回填对应槽位node_id", async () => {
    await handlePrebuildProgressEvent(deps(), batchId, {
      type: "subtask_end",
      taskId: "angle-intro",
      status: "completed",
      reportSummary: "ok",
    });
    const reread = await plans.getPlan(USER_ID, planId);
    const angle = reread?.concepts.find((c) => c.id === "c-angle");
    assert.equal(angle?.tasks[0].node_id, "angle-intro");
  });

  it("单页失败事件不回填", async () => {
    await handlePrebuildProgressEvent(deps(), batchId, {
      type: "subtask_end",
      taskId: "angle-quiz",
      status: "failed",
      reportSummary: "bad",
    });
    const reread = await plans.getPlan(USER_ID, planId);
    const angle = reread?.concepts.find((c) => c.id === "c-angle");
    assert.equal(angle?.tasks[1].node_id, undefined);
  });

  it("完成事件带上 mapService 时：页面被搬到期望父并回填（放置+回填同源）", async () => {
    // 复刻生产：page-gen 只知母节点，把「练习」建在母节点下
    const parentNodeId = (await fse.readJson(path.join(DATA_DIR, USER_ID, "tasks", `${batchId}.prebuild.json`))).plan_parent_node_id;
    await mapService.addNode(USER_ID, parentNodeId, { id: "angle-intro", label: "角度" });
    await mapService.addNode(USER_ID, parentNodeId, { id: "angle-quiz", label: "角度测验" });

    await handlePrebuildProgressEvent({ ...deps(), mapService }, batchId, {
      type: "subtask_end",
      taskId: "angle-quiz",
      status: "completed",
      reportSummary: "ok",
    });

    const full = await mapService.readFullMap(USER_ID);
    assert.deepEqual(full.nodes["angle-intro"].children, ["angle-quiz"], "测验页应挂到本概念讲解页下");
    assert.ok(!full.nodes[parentNodeId].children.includes("angle-quiz"), "母节点里不得残留");
    const reread = await plans.getPlan(USER_ID, planId);
    assert.equal(reread?.concepts.find((c) => c.id === "c-angle")?.tasks[1].node_id, "angle-quiz");
  });

  it("收尾重排：概念按计划序、练习/测验收进讲解页，并标记 placement_normalized", async () => {
    const sidecarPath = path.join(DATA_DIR, USER_ID, "tasks", `${batchId}.prebuild.json`);
    const sidecar = await fse.readJson(sidecarPath);
    const parentNodeId = sidecar.plan_parent_node_id;
    // 复刻并发完成序：c-right 先到、c-angle 后到；练习/测验都落在母节点
    for (const id of ["right-triangle-intro", "angle-intro", "angle-quiz"]) {
      await mapService.addNode(USER_ID, parentNodeId, { id, label: id });
    }
    await handlePrebuildBatchDone({ ...deps(), mapService }, batchId);

    const full = await mapService.readFullMap(USER_ID);
    // normalize 会重排「所有本批次父节点」：母节点（概念序）+ 各讲解页（练习/测验序）
    assert.deepEqual(full.nodes[parentNodeId].children, ["angle-intro", "right-triangle-intro"], "按计划序（c-angle 在 c-right 前）");
    assert.deepEqual(full.nodes["angle-intro"].children, ["angle-quiz"]);
    const after = await fse.readJson(sidecarPath);
    assert.equal(after.placement_normalized, true, "收尾应打标记（此后不再重排）");
  });

  it("老 sidecar（无放置信息）走过收尾也不动地图", async () => {
    const sidecarPath = path.join(DATA_DIR, USER_ID, "tasks", `${batchId}.prebuild.json`);
    const sidecar = await fse.readJson(sidecarPath);
    await fse.writeJson(sidecarPath, { plan_id: sidecar.plan_id, scope: sidecar.scope, slots: sidecar.slots });
    await mapService.addNode(USER_ID, "math", { id: "loose", label: "游离页" });
    await handlePrebuildBatchDone({ ...deps(), mapService }, batchId);
    const full = await mapService.readFullMap(USER_ID);
    assert.ok(full.nodes["math"].children.includes("loose"), "老批次位置不动（退回旧行为）");
  });

  it("收尾有失败任务时向会话追加失败清单（含失败页编号）", async () => {
    await tasks.updateTaskStatus(USER_ID, batchId, "angle-quiz", "failed");
    await tasks.updateTaskStatus(USER_ID, batchId, "angle-intro", "completed");
    await handlePrebuildBatchDone(deps(), batchId);
    const session = await chat.readSession(USER_ID, sessionId);
    const text = (session?.messages ?? []).map((m) => m.content).join("\n");
    assert.ok(text.includes("angle-quiz"), `失败清单应含失败页编号，实际：${text.slice(-300)}`);
    assert.ok(text.includes("修复"), "失败清单应提示修复");
  });

  it("收尾全成功时不追加消息", async () => {
    await tasks.updateTaskStatus(USER_ID, batchId, "angle-quiz", "completed");
    await tasks.updateTaskStatus(USER_ID, batchId, "angle-intro", "completed");
    await tasks.updateTaskStatus(USER_ID, batchId, "right-triangle-intro", "completed");
    const before = (await chat.readSession(USER_ID, sessionId))?.messages.length ?? 0;
    await handlePrebuildBatchDone(deps(), batchId);
    const after = (await chat.readSession(USER_ID, sessionId))?.messages.length ?? 0;
    assert.equal(after, before);
  });

  it("C4-G2: 全 cancel 的批次收尾不上报（用户已收到取消确认，不当失败骚扰）", async () => {
    await tasks.updateTaskStatus(USER_ID, batchId, "angle-quiz", "failed", {
      result: { status: "failed", report: CANCEL_TASK_REPORT, artifacts: { updatedNodeIds: [], files: [] }, metrics: { steps: 0, durationMs: 0 } },
    });
    await tasks.updateTaskStatus(USER_ID, batchId, "angle-intro", "failed", {
      result: { status: "failed", report: CANCEL_TASK_REPORT, artifacts: { updatedNodeIds: [], files: [] }, metrics: { steps: 0, durationMs: 0 } },
    });
    const before = (await chat.readSession(USER_ID, sessionId))?.messages.length ?? 0;
    await handlePrebuildBatchDone(deps(), batchId);
    const after = (await chat.readSession(USER_ID, sessionId))?.messages.length ?? 0;
    assert.equal(after, before, "纯取消不得追加失败清单");
  });

  it("C4-G2: 混合失败只列非取消页", async () => {
    await tasks.updateTaskStatus(USER_ID, batchId, "angle-quiz", "failed", {
      result: { status: "failed", report: CANCEL_TASK_REPORT, artifacts: { updatedNodeIds: [], files: [] }, metrics: { steps: 0, durationMs: 0 } },
    });
    await tasks.updateTaskStatus(USER_ID, batchId, "angle-intro", "failed", {
      result: { status: "failed", report: "页面生成失败：超时", artifacts: { updatedNodeIds: [], files: [] }, metrics: { steps: 1, durationMs: 10 } },
    });
    await handlePrebuildBatchDone(deps(), batchId);
    const session = await chat.readSession(USER_ID, sessionId);
    const text = (session?.messages ?? []).map((m) => m.content).join("\n");
    assert.ok(text.includes("angle-intro"), "真失败页须列出");
    assert.ok(!text.includes("angle-quiz"), "取消页不得列入失败清单");
  });

  it("C4-G2: replayPrebuildBackfill headless 重放已完成槽位（幂等）", async () => {
    await tasks.updateTaskStatus(USER_ID, batchId, "angle-intro", "completed");
    await replayPrebuildBackfill(deps(), batchId);
    const reread = await plans.getPlan(USER_ID, planId);
    assert.equal(reread?.concepts.find((c) => c.id === "c-angle")?.tasks[0].node_id, "angle-intro");
    // 幂等重放不报错不窜改
    await replayPrebuildBackfill(deps(), batchId);
    const reread2 = await plans.getPlan(USER_ID, planId);
    assert.equal(reread2?.concepts.find((c) => c.id === "c-angle")?.tasks[0].node_id, "angle-intro");
    // 失败槽位不回填
    assert.equal(reread2?.concepts.find((c) => c.id === "c-angle")?.tasks[1].node_id, undefined);
  });
});
