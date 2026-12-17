/**
 * prebuild-trace-review.test.ts — 隔离评审 TDD 确认（services 侧）。
 *
 * 覆盖：fallback plan-pageN 格式 / resolvePlanParentId 原型链 in /
 *       services→agents/trace 循环依赖实证 / batch.traceId 建档。
 * 只用公开 API，不改既有断言。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { NODE_ID_RE } from "@knowledge-world/shared";
import type { LearningPlan } from "@knowledge-world/shared";
import { planToSpecsWithSlots, startPrebuildBatch } from "./learning-prebuild-service.js";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "./map-service.js";
import { LearningPlanService } from "./learning-plan-service.js";
import { TaskBatchService } from "./task-batch-service.js";

const NOW = "2026-09-08T12:00:00.000Z";
const TEST_DIR = path.join(process.cwd(), `data-test-prebuild-review-${process.pid}-${Date.now()}`);
const DATA_DIR = path.join(TEST_DIR, "data");
const USER_ID = "default";

function concept(id: string, name: string) {
  return {
    id, parent_id: null, concept: name, mastery: "unknown" as const,
    is_prerequisite: false, depends_on: [], status: "pending" as const,
    tasks: [{ task_type: "intro" as const, target_concept: name, status: "pending" as const }],
  };
}

function planWith(overrides: Partial<LearningPlan> = {}): LearningPlan {
  return {
    _version: 1, id: "plan-1", goal: "g", goal_concept: "勾股定理",
    status: "active", created_at: NOW, updated_at: NOW,
    overview: { purpose: "p", status: "pending" },
    prerequisites: [], concepts: [], applications: [], extensions: [],
    ...overrides,
  } as LearningPlan;
}

describe("review: prebuild nodeId/trace（隔离评审）", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("S1: 非法 slug 回退不用旧 plan-page-N（连字符+纯数字段非法）", () => {
    const plan = planWith({ concepts: [concept("c1", "123!!!")] as never });
    const { specs } = planToSpecsWithSlots(plan, {
      scope: "full",
      resolvers: { slugOf: () => "123!!!", parentIdOf: () => "parent-plan" },
    });
    assert.ok(specs.length > 0);
    for (const s of specs) {
      const id = s.inputs.nodeId ?? "";
      assert.ok(NODE_ID_RE.test(id), `回退 nodeId 须合法，实际：${id}`);
      assert.ok(!/^plan-page-\d+$/.test(id), `禁用旧 plan-page-N 格式，实际：${id}`);
    }
  });

  it("S2: slug=constructor 不应被原型链误判为已存在（want constructor, not constructor2）", async () => {
    const mapService = new MapService(DATA_DIR);
    await mapService.initUser(USER_ID, [{ id: "math", label: "数学" }]);
    const plans = new LearningPlanService(mapService);
    const tasks = new TaskBatchService(DATA_DIR);
    const plan = await plans.createPlan(USER_ID, {
      goal: "学构造", goal_concept: "constructor",
      overview: { purpose: "p", status: "pending" },
      prerequisites: [],
      concepts: [{ id: "c1", parent_id: null, concept: "constructor", depends_on: [], tasks: [{ task_type: "intro", target_concept: "constructor" }] }],
      applications: [],
    } as never);
    const ret = await startPrebuildBatch({
      dataDir: DATA_DIR, userId: USER_ID, plans, mapService, taskService: tasks,
      sessionId: "s-1", idGen: () => "batch-review-s2",
    }, { planId: plan.id, scope: "full", slugs: { constructor: "constructor" } });
    assert.equal(ret.parent_node_id, "constructor");
  });

  it("S3: services→agents/trace 无运行时环（实证：双导入可用 + trace.ts 不反向导入 services）", async () => {
    const svc = await import("./learning-prebuild-service.js");
    const trace = await import("../agents/trace.js");
    assert.equal(typeof svc.startPrebuildBatch, "function");
    assert.match(trace.generateTraceId(), /^t_\d+_[a-z0-9]+$/);
    const src = await fse.readFile(path.join(process.cwd(), "src", "agents", "trace.ts"), "utf-8");
    assert.ok(!src.includes("services/"), "agents/trace.ts 不得反向导入 services（否则与本次新增的 services→agents 静态导入成环）");
  });

  it("S4: 启动落盘 batch.traceId 合法非空且 trace 文件有建档事件", async () => {
    const mapService = new MapService(DATA_DIR);
    await mapService.initUser(USER_ID, [{ id: "math", label: "数学" }]);
    const plans = new LearningPlanService(mapService);
    const tasks = new TaskBatchService(DATA_DIR);
    const plan = await plans.createPlan(USER_ID, {
      goal: "学习勾股定理", goal_concept: "勾股定理",
      overview: { purpose: "入门", status: "pending" },
      prerequisites: [],
      concepts: [{ id: "c1", parent_id: null, concept: "勾股定理", depends_on: [], tasks: [{ task_type: "intro", target_concept: "勾股定理" }] }],
      applications: [],
    } as never);
    await startPrebuildBatch({
      dataDir: DATA_DIR, userId: USER_ID, plans, mapService, taskService: tasks,
      sessionId: "s-1", idGen: () => "batch-review-s4",
    }, { planId: plan.id, scope: "full", slugs: { "勾股定理": "pythagoras" } });
    const batch = await tasks.readBatch(USER_ID, "batch-review-s4");
    assert.match(batch.traceId, /^t_\d+_[a-z0-9]+$/);
    const { readTraceLog } = await import("../agents/trace.js");
    const records = await readTraceLog(DATA_DIR, USER_ID, batch.traceId);
    assert.ok(records.some((r) => r.event === "prebuild_batch_created"), "trace 应有建档事件");
  });
});
