/**
 * bridge-tools.test.ts — C5 bridge 三工具 + run2-learning 装载（TDD 先行）。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { removeDirWithRetry } from "../../_test-utils.js";
import { MapService } from "../../services/map-service.js";
import { LearningPlanService } from "../../services/learning-plan-service.js";
import { createBuildDecision } from "../learning-to-batch.js";
import {
  makeBridgeTools,
  FREEZE_PLAN_TOOL_NAME,
  LIST_DECISIONS_TOOL_NAME,
  CONFIRM_BUILD_TOOL_NAME,
} from "./bridge-tools.js";

const TEST_DIR = path.join(process.cwd(), "data-test-bridge-tools");
const USER_ID = "u-btools";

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
  const ctx = {
    userId: USER_ID,
    dataDir: TEST_DIR,
    mapService,
    learningPlanService: plans,
    // confirm 默认 runner 会真跑后台（生产靠它；mock 必须显式注 noop，见 learning-tools.test.ts 先例）
    prebuildRunner: () => {},
  } as never;
  return { plans, planId: plan.id, tools: makeBridgeTools(ctx) };
}

describe("C5 bridge 三工具", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("精讲确认单保留板块并在确认后启动后台纲要规划", async () => {
    const { plans, planId } = await setup();
    const snapshot = { version: 1 as const, always: "", inherited: [{ name: "physics-station-teaching", instructions: "精讲" }],
      manifest: [{ name: "physics-station-teaching", description: "精讲" }], manifestVersion: "test" };
    const tools = makeBridgeTools({ userId: USER_ID, dataDir: TEST_DIR, mapService: new MapService(TEST_DIR), learningPlanService: plans,
      prebuildRunner: () => {}, getSkillSnapshot: () => snapshot });
    const frozen = await tools[FREEZE_PLAN_TOOL_NAME].execute({ plan_id: planId, scope: "full",
      physics_groups: { c1: { id: "geometry", label: "几何" } } });
    assert.equal(frozen.success, true);
    const confirmed = await tools[CONFIRM_BUILD_TOOL_NAME].execute({ decision_id: (frozen.data as { decision_id: string }).decision_id });
    assert.equal(confirmed.success, true);
    const batchId = (confirmed.data as { batch_id: string }).batch_id;
    const sidecar = await fse.readJson(path.join(TEST_DIR, USER_ID, "tasks", `${batchId}.prebuild.json`));
    assert.equal(sidecar.physics_deep_teaching, true);
    assert.deepEqual(sidecar.physics_groups.c1, { id: "geometry", label: "几何" });
  });

  it("精讲确认单冻结后停用 Skill，不能在下一轮绕过停用继续建页", async () => {
    const { plans, planId } = await setup();
    const outline = { c1: { concept: "勾股定理", children: [
      { id: "pythagoras-shape", title: "直角三角形", objective: "认识直角", scope: "边与角" },
      { id: "pythagoras-rule", title: "定理", objective: "理解关系", scope: "三边关系" },
    ] } };
    const decision = await createBuildDecision(TEST_DIR, USER_ID, plans, planId, "first", undefined, outline);
    const tools = makeBridgeTools({ userId: USER_ID, dataDir: TEST_DIR, mapService: new MapService(TEST_DIR), learningPlanService: plans,
      prebuildRunner: () => {}, getSkillSnapshot: () => ({ version: 1, always: "", inherited: [], manifest: [], manifestVersion: "test" }) });
    const result = await tools[CONFIRM_BUILD_TOOL_NAME].execute({ decision_id: decision.id });
    assert.equal(result.success, false);
    assert.match(result.display ?? "", /停用/);
    assert.equal((await plans.getPlan(USER_ID, planId))?.prebuild, undefined);
  });

  it("freeze→list 有单→confirm 起批量→list 空（全链路）", async () => {
    const { planId, tools } = await setup();
    const frozen = await tools[FREEZE_PLAN_TOOL_NAME].execute({ plan_id: planId, scope: "full" });
    assert.equal(frozen.success, true);
    const decisionId = (frozen.data as { decision_id: string }).decision_id;
    assert.ok(decisionId.startsWith("dec-"));

    const listed = await tools[LIST_DECISIONS_TOOL_NAME].execute({});
    assert.equal(listed.success, true);
    assert.ok((listed.display ?? "").includes(decisionId));

    const confirmed = await tools[CONFIRM_BUILD_TOOL_NAME].execute({ decision_id: decisionId });
    assert.equal(confirmed.success, true);
    assert.ok(((confirmed.data as { batch_id: string }).batch_id ?? "").length > 0);

    const empty = await tools[LIST_DECISIONS_TOOL_NAME].execute({});
    assert.ok((empty.display ?? "").includes("没有待确认"));
  });

  it("freeze 缺 scope/非法 scope → error 自纠", async () => {
    const { planId, tools } = await setup();
    const missing = await tools[FREEZE_PLAN_TOOL_NAME].execute({ plan_id: planId });
    assert.equal(missing.success, false);
    const bad = await tools[FREEZE_PLAN_TOOL_NAME].execute({ plan_id: planId, scope: "half" });
    assert.equal(bad.success, false);
    assert.ok((bad.display ?? "").includes("full"));
  });

  it("confirm 未知单 → error；confirm 缺参 → error", async () => {
    const { tools } = await setup();
    const unknown = await tools[CONFIRM_BUILD_TOOL_NAME].execute({ decision_id: "dec-nope" });
    assert.equal(unknown.success, false);
    const missing = await tools[CONFIRM_BUILD_TOOL_NAME].execute({});
    assert.equal(missing.success, false);
  });

  it("BUG: confirm 起批量必须触发 runner（否则 batch 烂在 running 无人跑）", async () => {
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
    const ran: Array<{ batchId: string; userRequest: string }> = [];
    const ctx = {
      userId: USER_ID,
      dataDir: TEST_DIR,
      mapService,
      learningPlanService: plans,
      prebuildRunner: (input: { batchId: string; userRequest: string }) => { ran.push(input); },
    } as never;
    const tools = makeBridgeTools(ctx);
    const frozen = await tools[FREEZE_PLAN_TOOL_NAME].execute({ plan_id: plan.id, scope: "full" });
    assert.equal(frozen.success, true);
    const decisionId = (frozen.data as { decision_id: string }).decision_id;
    const confirmed = await tools[CONFIRM_BUILD_TOOL_NAME].execute({ decision_id: decisionId });
    assert.equal(confirmed.success, true);
    const batchId = (confirmed.data as { batch_id: string }).batch_id;
    assert.equal(ran.length, 1, "confirm 后 runner 应被触发一次（带 batch 跑起来）");
    assert.equal(ran[0].batchId, batchId);
  });
});
