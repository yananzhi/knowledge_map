import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "./map-service.js";
import { LearningPlanService } from "./learning-plan-service.js";
import { LearningConceptEntrySchema } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), "data-test-learning-plan-relink");
const DATA_DIR = path.join(TEST_DIR, "data");
const USER_ID = "default";
const NOW = "2026-09-05T12:00:00.000Z";

function makeService(): LearningPlanService {
  return new LearningPlanService(new MapService(DATA_DIR), {
    nowFn: () => NOW,
    idGen: () => `plan-${Date.now().toString(36)}`,
  });
}

describe("learning-plan relink: 结构变更后 plan 引用是否存活", () => {
  let service: LearningPlanService;
  let map: MapService;

  beforeEach(async () => {
    await fse.ensureDir(path.join(DATA_DIR, USER_ID));
    map = new MapService(DATA_DIR);
    await map.initUser(USER_ID, [
      { id: "math", label: "数学" },
      { id: "chinese", label: "语文" },
    ]);
    await map.addNode(USER_ID, "math", { id: "math-gougu", label: "勾股定理" });
    await fse.writeFile(
      path.join(DATA_DIR, USER_ID, "nodes", "math-gougu", "gougu.html"),
      "<h1>gougu</h1>",
      "utf-8",
    );
    service = makeService();
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  async function planWithGouguLink() {
    return service.createPlan(USER_ID, {
      goal: "学习勾股定理",
      goal_concept: "勾股定理",
      overview: { purpose: "测旗杆", status: "pending" },
      prerequisites: [],
      concepts: [
        LearningConceptEntrySchema.parse({
          id: "c-gougu",
          parent_id: null,
          concept: "勾股定理",
          node_id: "math-gougu",
          tasks: [{ task_type: "intro", target_concept: "勾股定理", node_id: "math-gougu" }],
        }),
      ],
      applications: [],
    });
  }

  it("move 不断链：换父节点后存储直链与读时解析都保留", async () => {
    const plan = await planWithGouguLink();
    await map.moveNode(USER_ID, "math-gougu", "chinese");

    const raw = await service.getPlan(USER_ID, plan.id);
    assert.equal(raw!.concepts[0].node_id, "math-gougu");

    const resolved = await service.resolvePlanLinks(USER_ID, raw!);
    assert.equal(resolved.concepts[0].node_id, "math-gougu");
    assert.equal(resolved.concepts[0].tasks[0].node_id, "math-gougu");
  });

  it("remapNodeIds：rename-id 后旧引用被重写为新 id", async () => {
    const plan = await planWithGouguLink();
    const result = await service.remapNodeIds(USER_ID, { "math-gougu": "math-gougu-new" });

    assert.equal(result.remappedCount, 2);
    assert.deepEqual(result.affectedPlans, [plan.id]);

    const raw = await service.getPlan(USER_ID, plan.id);
    assert.equal(raw!.concepts[0].node_id, "math-gougu-new");
    assert.equal(raw!.concepts[0].tasks[0].node_id, "math-gougu-new");
  });

  it("remapNodeIds：merge 场景多源 id 收敛到合并节点", async () => {
    const plan = await planWithGouguLink();
    const result = await service.remapNodeIds(USER_ID, {
      "math-gougu": "math-geometry-merged",
      "math-other": "math-geometry-merged",
    });

    assert.equal(result.remappedCount, 2);
    const raw = await service.getPlan(USER_ID, plan.id);
    assert.equal(raw!.concepts[0].node_id, "math-geometry-merged");
  });

  it("rename 改 id 又改 label：remap 后读时链接保留（读时按名救不回）", async () => {
    const plan = await planWithGouguLink();
    // 新 label 与概念名不同，读时按名重解析救不回来
    await map.renameNodeId(USER_ID, "math-gougu", "math-gougu-v2", "直角三角形边长关系");
    // remap 前：存储的是已消失的旧 id，读时也解析不到
    const before = await service.getPlan(USER_ID, plan.id);
    const resolvedBefore = await service.resolvePlanLinks(USER_ID, before!);
    assert.equal(resolvedBefore.concepts[0].node_id, undefined);

    await service.remapNodeIds(USER_ID, { "math-gougu": "math-gougu-v2" });
    const after = await service.getPlan(USER_ID, plan.id);
    const resolvedAfter = await service.resolvePlanLinks(USER_ID, after!);
    assert.equal(resolvedAfter.concepts[0].node_id, "math-gougu-v2");
  });

  it("remapNodeIds：空映射与无 plan 时 no-op 不抛错", async () => {
    const r1 = await service.remapNodeIds(USER_ID, {});
    assert.equal(r1.remappedCount, 0);
    const r2 = await service.remapNodeIds(USER_ID, { "math-x": "math-y" });
    assert.equal(r2.remappedCount, 0);
  });
});
