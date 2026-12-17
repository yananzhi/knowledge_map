/**
 * learning-to-batch.test.ts — C5 Bridge（冻结快照 + Decision 持久化，TDD 先行）。
 *
 * 覆盖 plan/tmp/C5-执行计划.md D2：freeze 哈希稳定/改计划变哈希、Decision 幂等、
 * stale 拒绝、batch-mismatch 不覆盖、confirm 起批量。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "../services/map-service.js";
import { LearningPlanService } from "../services/learning-plan-service.js";
import { TaskBatchService } from "../services/task-batch-service.js";
import {
  freezePlanSnapshot,
  createBuildDecision,
  listPendingDecisions,
  confirmBuildDecision,
  discardPendingDecisionsForPlan,
} from "./learning-to-batch.js";

const TEST_DIR = path.join(process.cwd(), "data-test-bridge");
const USER_ID = "u-bridge";

async function setup() {
  const mapService = new MapService(TEST_DIR);
  await mapService.initUser(USER_ID, [{ id: "math", label: "数学" }]);
  const plans = new LearningPlanService(mapService);
  const plan = await plans.createPlan(USER_ID, {
    goal: "学习勾股定理",
    goal_concept: "勾股定理",
    overview: { purpose: "入门", status: "pending" },
    prerequisites: [],
    concepts: [
      { id: "c1", parent_id: null, concept: "勾股定理", depends_on: [], tasks: [{ task_type: "intro", target_concept: "勾股定理" }] },
    ],
  } as never);
  return { mapService, plans, planId: plan.id };
}

function starter(plans: LearningPlanService, mapService: MapService) {
  return {
    dataDir: TEST_DIR,
    userId: USER_ID,
    plans,
    mapService,
    taskService: new TaskBatchService(TEST_DIR),
    sessionId: "sess-bridge",
    runner: () => {},
    idGen: () => "batch-bridge-1",
  };
}

describe("C5 freeze 快照", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("同内容哈希稳定；改计划后哈希变", async () => {
    const { plans, planId } = await setup();
    const s1 = await freezePlanSnapshot(plans, USER_ID, planId);
    const s2 = await freezePlanSnapshot(plans, USER_ID, planId);
    assert.equal(s1.concepts_hash, s2.concepts_hash);
    assert.equal(s1.plan_id, planId);
    await plans.updatePlan(USER_ID, planId, { goal: "学习勾股定理进阶" });
    const s3 = await freezePlanSnapshot(plans, USER_ID, planId);
    assert.notEqual(s3.concepts_hash, s1.concepts_hash, "改实质内容，哈希须变");
  });

  it("plan 不存在抛错", async () => {
    const { plans } = await setup();
    await assert.rejects(() => freezePlanSnapshot(plans, USER_ID, "plan-nope"), /not found/);
  });
});

describe("C5 Decision 持久化", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("冻结并确认精讲纲要后，批次保留知识点子节点结构", async () => {
    const { plans, mapService, planId } = await setup();
    const outlines = { c1: { concept: "勾股定理", children: [
      { id: "pythagoras-origin", title: "定理的发现", objective: "理解直角三角形", scope: "观察边长" },
      { id: "pythagoras-rule", title: "定理的内容", objective: "运用关系式", scope: "三边关系" },
    ] } };
    const d = await createBuildDecision(TEST_DIR, USER_ID, plans, planId, "first", { "勾股定理": "pythagoras" }, outlines);
    assert.deepEqual((await listPendingDecisions(TEST_DIR, USER_ID))[0].physics_outlines, outlines);
    await confirmBuildDecision(starter(plans, mapService), d.id);
    const batch = await new TaskBatchService(TEST_DIR).readBatch(USER_ID, "batch-bridge-1");
    assert.equal(batch.tasks["pythagoras-origin"]?.spec.inputs.parentId, "pythagoras-intro");
    assert.equal(batch.tasks["pythagoras-rule"]?.spec.inputs.parentId, "pythagoras-intro");
  });

  it("create→WAITING_FOR_USER 落盘；跨实例可读（重启不丢）", async () => {
    const { plans, planId } = await setup();
    const d = await createBuildDecision(TEST_DIR, USER_ID, plans, planId, "full");
    assert.equal(d.status, "WAITING_FOR_USER");
    assert.equal(d.scope, "full");
    assert.ok(d.snapshot.concepts_hash.length >= 8);
    const pending = await listPendingDecisions(TEST_DIR, USER_ID);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].id, d.id);
  });

  it("同 plan+scope+快照重复 create → 幂等返回既有（不叠单）", async () => {
    const { plans, planId } = await setup();
    const d1 = await createBuildDecision(TEST_DIR, USER_ID, plans, planId, "full");
    const d2 = await createBuildDecision(TEST_DIR, USER_ID, plans, planId, "full");
    assert.equal(d2.id, d1.id);
    assert.equal((await listPendingDecisions(TEST_DIR, USER_ID)).length, 1);
  });

  it("改计划后 create → 新 Decision（旧快照作废不复用）", async () => {
    const { plans, planId } = await setup();
    const d1 = await createBuildDecision(TEST_DIR, USER_ID, plans, planId, "full");
    await plans.updatePlan(USER_ID, planId, { goal: "学习勾股定理进阶" });
    const d2 = await createBuildDecision(TEST_DIR, USER_ID, plans, planId, "full");
    assert.notEqual(d2.id, d1.id);
    assert.equal((await listPendingDecisions(TEST_DIR, USER_ID)).length, 2);
  });

  it("confirm 放行未过期快照 → 起批量 + decided", async () => {
    const { plans, mapService, planId } = await setup();
    const d = await createBuildDecision(TEST_DIR, USER_ID, plans, planId, "full");
    const out = await confirmBuildDecision(starter(plans, mapService), d.id);
    assert.equal(out.batch_id, "batch-bridge-1");
    assert.ok(out.task_count >= 1);
    assert.equal((await listPendingDecisions(TEST_DIR, USER_ID)).length, 0, "decided 后退出 pending");
    const reread = await plans.getPlan(USER_ID, planId);
    assert.equal(reread?.prebuild?.batch_id, "batch-bridge-1");
  });

  it("confirm 时计划被改过 → stale 拒绝不起批量", async () => {
    const { plans, mapService, planId } = await setup();
    const d = await createBuildDecision(TEST_DIR, USER_ID, plans, planId, "full");
    await plans.updatePlan(USER_ID, planId, { goal: "学习勾股定理进阶" });
    await assert.rejects(() => confirmBuildDecision(starter(plans, mapService), d.id), /stale/i);
    assert.equal((await listPendingDecisions(TEST_DIR, USER_ID)).length, 1, "stale 不消费 Decision");
  });

  it("confirm 未知 Decision 抛错", async () => {
    const { plans, mapService } = await setup();
    await assert.rejects(() => confirmBuildDecision(starter(plans, mapService), "dec-nope"), /not found/i);
  });
});

describe("I-3 悬空确认单丢弃（prebuild 快车道收尾）", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("快车道直跑后同 plan 的 WAITING_FOR_USER 单被丢弃，退出 pending", async () => {
    const { plans, planId } = await setup();
    await createBuildDecision(TEST_DIR, USER_ID, plans, planId, "full");
    assert.equal((await listPendingDecisions(TEST_DIR, USER_ID)).length, 1, "前置：有悬空单");
    const n = await discardPendingDecisionsForPlan(TEST_DIR, USER_ID, planId);
    assert.equal(n, 1);
    assert.equal((await listPendingDecisions(TEST_DIR, USER_ID)).length, 0, "悬空单须退出 pending（不再误导后续 turn）");
  });

  it("只清同 plan；别 plan 的悬空单不动", async () => {
    const { plans, planId } = await setup();
    const other = await plans.createPlan(USER_ID, {
      goal: "学习分数", goal_concept: "分数",
      overview: { purpose: "入门", status: "pending" }, prerequisites: [],
      concepts: [{ id: "c1", parent_id: null, concept: "分数", depends_on: [], tasks: [{ task_type: "intro", target_concept: "分数" }] }],
    } as never);
    await createBuildDecision(TEST_DIR, USER_ID, plans, planId, "full");
    await createBuildDecision(TEST_DIR, USER_ID, plans, other.id, "full");
    const n = await discardPendingDecisionsForPlan(TEST_DIR, USER_ID, planId);
    assert.equal(n, 1);
    const pending = await listPendingDecisions(TEST_DIR, USER_ID);
    assert.equal(pending.length, 1, "别 plan 的单保留");
    assert.equal(pending[0].plan_id, other.id);
  });

  it("confirm 后同 plan 的其他悬空单也清（不误伤 decided 本单）", async () => {
    const { plans, mapService, planId } = await setup();
    // 先造一个旧快照单（改计划后再 freeze 一张新单，形成两张同 plan pending）
    await createBuildDecision(TEST_DIR, USER_ID, plans, planId, "full");
    await plans.updatePlan(USER_ID, planId, { goal: "学习勾股定理进阶" });
    const d2 = await createBuildDecision(TEST_DIR, USER_ID, plans, planId, "full");
    assert.equal((await listPendingDecisions(TEST_DIR, USER_ID)).length, 2);
    await confirmBuildDecision(starter(plans, mapService), d2.id);
    assert.equal((await listPendingDecisions(TEST_DIR, USER_ID)).length, 0, "confirm 后同 plan 残单须清");
  });
});
