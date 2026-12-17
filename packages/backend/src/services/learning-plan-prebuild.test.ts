import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "./map-service.js";
import { LearningPlanService } from "./learning-plan-service.js";
import { LearningPlanSchema } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), "data-test-learning-prebuild");
const DATA_DIR = path.join(TEST_DIR, "data");
const USER_ID = "default";
const NOW = "2026-09-08T12:00:00.000Z";

function makeService(): LearningPlanService {
  return new LearningPlanService(new MapService(DATA_DIR), {
    nowFn: () => NOW,
    idGen: () => "plan-1",
  });
}

async function makePlan(service: LearningPlanService) {
  return service.createPlan(USER_ID, {
    goal: "学习直角三角形",
    goal_concept: "直角三角形",
    overview: { purpose: "入门", status: "pending" },
    prerequisites: [],
    concepts: [],
    applications: [],
  });
}

describe("learning-prebuild S1 计划预构建记录字段", () => {
  let service: LearningPlanService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = makeService();
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("旧数据无 prebuild 字段可解析（向后兼容）", () => {
    const plan = LearningPlanSchema.parse({
      _version: 1,
      id: "plan-1",
      goal: "学习直角三角形",
      goal_concept: "直角三角形",
      status: "active",
      created_at: NOW,
      updated_at: NOW,
      overview: { purpose: "入门", status: "pending" },
    });
    assert.equal(plan.prebuild, undefined);
  });

  it("setPrebuild 写入全量批次记录并可读回", async () => {
    const plan = await makePlan(service);
    const updated = await service.setPrebuild(USER_ID, plan.id, {
      batch_id: "batch-abc",
      scope: "full",
      status: "running",
    });
    assert.equal(updated.prebuild?.batch_id, "batch-abc");
    assert.equal(updated.prebuild?.scope, "full");
    assert.equal(updated.prebuild?.status, "running");
    const reread = await service.getPlan(USER_ID, plan.id);
    assert.equal(reread?.prebuild?.batch_id, "batch-abc");
  });

  it("setPrebuild 非法 scope 被拒绝", async () => {
    const plan = await makePlan(service);
    await assert.rejects(
      () =>
        service.setPrebuild(USER_ID, plan.id, {
          // @ts-expect-error 故意传非法值验证拒绝
          batch_id: "batch-abc",
          scope: "half",
          status: "running",
        }),
    );
  });

  it("setPrebuild 不存在的计划抛错", async () => {
    await assert.rejects(service.setPrebuild(USER_ID, "plan-missing", {
      batch_id: "batch-abc",
      scope: "full",
      status: "running",
    }));
  });

  it("setPrebuild 可覆盖更新状态（running→completed）", async () => {
    const plan = await makePlan(service);
    await service.setPrebuild(USER_ID, plan.id, {
      batch_id: "batch-abc",
      scope: "full",
      status: "running",
    });
    const updated = await service.setPrebuild(USER_ID, plan.id, {
      batch_id: "batch-abc",
      scope: "full",
      status: "completed",
    });
    assert.equal(updated.prebuild?.status, "completed");
  });
});
