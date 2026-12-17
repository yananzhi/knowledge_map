import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "./map-service.js";
import { LearningPlanService } from "./learning-plan-service.js";
import {
  LearningConceptEntrySchema,
  PlanPrerequisiteSchema,
} from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), "data-test-learning-plan-detach");
const DATA_DIR = path.join(TEST_DIR, "data");
const USER_ID = "default";
const NOW = "2026-09-03T12:00:00.000Z";

function makeService(): LearningPlanService {
  return new LearningPlanService(new MapService(DATA_DIR), {
    nowFn: () => NOW,
    idGen: () => `plan-${Date.now().toString(36)}`,
  });
}

describe("learning-plan detach: 删除节点联动清理 plan 链接", () => {
  let service: LearningPlanService;

  beforeEach(async () => {
    await fse.ensureDir(path.join(DATA_DIR, USER_ID));
    service = makeService();
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("concept/task/application/prerequisite 的 node_id 命中删除集时被清除，未命中保留", async () => {
    const plan = await service.createPlan(USER_ID, {
      goal: "学习勾股定理",
      goal_concept: "勾股定理",
      overview: { purpose: "测旗杆", status: "pending" },
      prerequisites: [
        PlanPrerequisiteSchema.parse({ id: "pre-1", concept: "角度", node_id: "math-angle" }),
      ],
      concepts: [
        LearningConceptEntrySchema.parse({
          id: "c-gougu",
          parent_id: null,
          concept: "勾股定理",
          node_id: "math-gougu",
          tasks: [
            { task_type: "intro", target_concept: "勾股定理", node_id: "math-gougu-intro" },
            { task_type: "quiz", target_concept: "勾股定理", node_id: "math-keep" },
          ],
        }),
      ],
      applications: [{ id: "app-1", title: "实际测量", involves: [], node_id: "math-app" }],
    });

    const result = await service.detachNodesFromPlans(USER_ID, ["math-gougu", "math-gougu-intro", "math-angle", "math-app"]);

    assert.equal(result.clearedCount, 4);
    assert.deepEqual(result.affectedPlans, [plan.id]);

    const fresh = await service.getPlan(USER_ID, plan.id);
    assert.ok(fresh);
    assert.equal(fresh!.concepts[0].node_id, undefined);
    assert.equal(fresh!.concepts[0].tasks[0].node_id, undefined);
    assert.equal(fresh!.concepts[0].tasks[1].node_id, "math-keep");
    assert.equal(fresh!.prerequisites[0].node_id, undefined);
    assert.equal(fresh!.applications[0].node_id, undefined);
  });

  it("空删除集与无 plan 时 no-op 不抛错", async () => {
    const r1 = await service.detachNodesFromPlans(USER_ID, []);
    assert.equal(r1.clearedCount, 0);
    const r2 = await service.detachNodesFromPlans(USER_ID, ["math-x"]);
    assert.equal(r2.clearedCount, 0);
  });
});
