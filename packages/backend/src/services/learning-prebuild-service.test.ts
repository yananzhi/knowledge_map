import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { NODE_ID_RE } from "@knowledge-world/shared";
import type { LearningPlan } from "@knowledge-world/shared";
import { planToSubTaskSpecs, planToSpecsWithSlots, startPrebuildBatch, reconcilePrebuildOnBatchTerminal, buildPrebuildTasks } from "./learning-prebuild-service.js";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "./map-service.js";
import { LearningPlanService } from "./learning-plan-service.js";
import { TaskBatchService } from "./task-batch-service.js";

const NOW = "2026-09-08T12:00:00.000Z";

function concept(id: string, conceptName: string, deps: string[] = [], taskTypes = ["intro", "exercise", "quiz"] as const) {
  return {
    id,
    parent_id: null,
    concept: conceptName,
    mastery: "unknown" as const,
    is_prerequisite: false,
    depends_on: deps,
    status: "pending" as const,
    tasks: taskTypes.map((task_type) => ({
      task_type,
      target_concept: conceptName,
      status: "pending" as const,
    })),
  };
}

function planWith(overrides: Partial<LearningPlan> = {}): LearningPlan {
  return {
    _version: 1,
    id: "plan-1",
    goal: "学习直角三角形",
    goal_concept: "直角三角形",
    status: "active",
    created_at: NOW,
    updated_at: NOW,
    overview: { purpose: "入门", status: "pending" },
    prerequisites: [],
    concepts: [
      concept("c-angle", "角度"),
      concept("c-right", "直角三角形", ["c-angle"]),
      concept("c-pyth", "勾股定理", ["c-right"]),
    ],
    applications: [],
    extensions: [],
    ...overrides,
  };
}

const resolvers = {
  slugOf: (name: string): string =>
    ({ "角度": "angle", "直角三角形": "right-triangle", "勾股定理": "pythagoras" })[name] ?? "misc",
  parentIdOf: (): string => "parent-plan",
};

function assertValidSpecShape(specs: ReturnType<typeof planToSubTaskSpecs>): void {
  for (const spec of specs) {
    assert.equal(spec.type, "page-gen");
    const nodeId = spec.inputs.nodeId ?? "";
    assert.ok(NODE_ID_RE.test(nodeId), `nodeId 须合法，实际：${nodeId}`);
    assert.equal(spec.inputs.htmlFilename, `${nodeId}.html`);
    assert.ok(!/摸底|诊断|probe/i.test(spec.description ?? ""), `描述不得含诊断字样：${spec.description}`);
  }
  const ids = specs.map((s) => s.inputs.nodeId);
  assert.equal(new Set(ids).size, ids.length, "nodeId 不得重名");
}

describe("learning-prebuild S2 计划转批量任务", () => {
  it("首批精讲建立知识点下有序的多个子页面", () => {
    const plan = planWith();
    const result = planToSpecsWithSlots(plan, {
      scope: "first",
      resolvers,
      physicsOutlines: {
        "c-angle": { concept: "角度", children: [
          { id: "angle-origin", title: "角的产生", objective: "认识角", scope: "从旋转引入角" },
          { id: "angle-measure", title: "角的度量", objective: "测量角度", scope: "量角器的读数" },
        ] },
      },
    });
    const parent = result.specs.find((spec) => spec.inputs.nodeId === "angle-intro");
    const origin = result.specs.find((spec) => spec.inputs.nodeId === "angle-origin");
    const measure = result.specs.find((spec) => spec.inputs.nodeId === "angle-measure");
    assert.ok(parent && origin && measure);
    assert.equal(origin.inputs.parentId, "angle-intro");
    assert.equal(measure.inputs.parentId, "angle-intro");
    assert.ok(origin.dependsOn?.includes("angle-intro"));
    assert.ok(measure.dependsOn?.includes("angle-intro"));
    assert.deepEqual(result.slots.filter((slot) => slot.parent_node_id === "angle-intro").map((slot) => slot.node_id).slice(0, 2), ["angle-origin", "angle-measure"]);
    assert.match(origin.description, /从旋转引入角/);
    assert.match(measure.description, /量角器的读数/);
  });
  it("已有知识点父节点仍可补建精讲子页面", () => {
    const plan = planWith();
    plan.concepts[0].node_id = "angle-existing";
    const { specs } = planToSpecsWithSlots(plan, {
      scope: "first", resolvers,
      physicsOutlines: { "c-angle": { concept: "角度", children: [
        { id: "angle-origin", title: "角的产生", objective: "认识角", scope: "旋转" },
        { id: "angle-measure", title: "角的度量", objective: "测量角度", scope: "量角器" },
      ] } },
    });
    assert.ok(!specs.some((spec) => spec.inputs.nodeId === "angle-intro"));
    assert.equal(specs.find((spec) => spec.inputs.nodeId === "angle-origin")?.inputs.parentId, "angle-existing");
    assert.equal(specs.find((spec) => spec.inputs.nodeId === "angle-measure")?.inputs.parentId, "angle-existing");
  });
  it("重试复用已在目标父节点下的子页，并拒绝占用其他节点的 ID", () => {
    const plan = planWith();
    plan.concepts[0].node_id = "angle-existing";
    const options = {
      scope: "first" as const, resolvers,
      physicsOutlines: { "c-angle": { concept: "角度", children: [
        { id: "angle-origin", title: "角的产生", objective: "认识角", scope: "旋转" },
        { id: "angle-measure", title: "角的度量", objective: "测量角度", scope: "量角器" },
      ] } },
    };
    const existingNodes = {
      "angle-existing": { label: "角度", html_files: [], children: ["angle-origin"] },
      "angle-origin": { label: "角的产生", html_files: ["origin.html"], children: [] },
    };
    const out = planToSpecsWithSlots(plan, { ...options, existingNodes });
    assert.ok(!out.specs.some((spec) => spec.inputs.nodeId === "angle-origin"));
    assert.ok(out.slots.some((slot) => slot.node_id === "angle-origin"));
    assert.throws(() => planToSpecsWithSlots(plan, { ...options, existingNodes: { "angle-origin": { label: "角的产生", html_files: ["origin.html"], children: [] } } }), /冲突/);
  });
  it("全量精讲时每个知识点拥有自己的子节点，缺少纲要时拒绝降级为单页", () => {
    const plan = planWith({ concepts: [concept("c-angle", "角度", [], ["intro"]), concept("c-right", "直角三角形", [], ["intro"])] });
    const outlines = {
      "c-angle": { concept: "角度", children: [
        { id: "angle-origin", title: "角的产生", objective: "认识角", scope: "旋转" },
        { id: "angle-measure", title: "角的度量", objective: "测量角度", scope: "量角器" },
      ] },
      "c-right": { concept: "直角三角形", children: [
        { id: "right-shape", title: "直角三角形形状", objective: "识别图形", scope: "直角" },
        { id: "right-sides", title: "直角三角形边", objective: "辨别边", scope: "直角边与斜边" },
      ] },
    };
    const { specs } = planToSpecsWithSlots(plan, { scope: "full", resolvers, physicsOutlines: outlines });
    assert.equal(specs.find((s) => s.inputs.nodeId === "angle-origin")?.inputs.parentId, "angle-intro");
    assert.equal(specs.find((s) => s.inputs.nodeId === "right-shape")?.inputs.parentId, "right-triangle-intro");
    assert.throws(() => planToSpecsWithSlots(plan, { scope: "full", resolvers, physicsOutlines: { "c-angle": outlines["c-angle"] } }), /缺少知识点/);
    assert.throws(() => planToSpecsWithSlots(plan, { scope: "full", resolvers: { ...resolvers, slugOf: () => "same" }, physicsOutlines: outlines }), /ID 不符合项目约束/);
  });
  it("3概念×(讲解+测验)全量展开6个一页一任务（exercise 不再建页）", () => {
    const specs = planToSubTaskSpecs(planWith(), { scope: "full", resolvers });
    assert.equal(specs.length, 6);
    assertValidSpecShape(specs);
    const flavors = new Set(
      specs.map((s) => (s.inputs.constraints as { node_type?: string } | undefined)?.node_type),
    );
    assert.ok(flavors.has("page:intro"), "应含讲解页");
    assert.ok(flavors.has("page:quiz"), "应含测验页");
    assert.ok(!flavors.has("page:exercise"), "预构建不再建练习页（2026-10-05 产品决策）");
    assert.ok(
      !specs.some((s) => (s.inputs.nodeId ?? "").includes("-exercise")),
      "不应产出任何 exercise 节点",
    );
  });

  it("依赖拓扑转dependsOn：后概念讲解依赖前概念讲解，练习测验依赖同概念讲解", () => {
    const specs = planToSubTaskSpecs(planWith(), { scope: "full", resolvers });
    const byId = new Map(specs.map((s) => [s.inputs.nodeId, s]));
    const rightIntro = byId.get("right-triangle-intro");
    assert.ok(rightIntro?.dependsOn?.includes("angle-intro"), "直角三角形讲解应依赖角度讲解");
    const rightQuiz = byId.get("right-triangle-quiz");
    assert.ok(rightQuiz?.dependsOn?.includes("right-triangle-intro"), "测验应依赖同概念讲解");
    assert.ok(!(byId.get("angle-intro")?.dependsOn?.length), "首概念讲解无依赖");
  });

  it("scope=first 只展开首概念全部页", () => {
    const specs = planToSubTaskSpecs(planWith(), { scope: "first", resolvers });
    assert.equal(specs.length, 2);
    assert.ok(specs.every((s) => (s.inputs.nodeId ?? "").startsWith("angle-")), "应全是首概念的页");
  });

  it("应用与扩展进全量、不进首批", () => {
    const plan = planWith({
      applications: [{ id: "app-1", title: "实际测量", involves: ["勾股定理"], status: "pending" }],
      extensions: [{
        id: "ext-1",
        title: "外接圆",
        kind: "generalize",
        relates_to: ["c-pyth"],
        outside: ["圆"],
        why: "相关",
        status: "pending",
      }],
    });
    const full = planToSubTaskSpecs(plan, { scope: "full", resolvers });
    assert.equal(full.length, 8);
    assertValidSpecShape(full);
    const first = planToSubTaskSpecs(plan, { scope: "first", resolvers });
    assert.equal(first.length, 2);
  });

  it("已回填node_id的槽位默认跳过", () => {
    const plan = planWith();
    plan.concepts[0].tasks[0].node_id = "angle-intro";
    const specs = planToSubTaskSpecs(plan, { scope: "full", resolvers });
    assert.equal(specs.length, 5);
    assert.ok(!specs.some((s) => s.inputs.nodeId === "angle-intro"));
  });

  it("review任务不建页、空骨架返回空数组", () => {
    const plan = planWith({
      concepts: [concept("c-only", "角度", [], ["intro", "review"])],
    });
    const specs = planToSubTaskSpecs(plan, { scope: "full", resolvers });
    assert.equal(specs.length, 1);
    assert.equal(specs[0].inputs.nodeId, "angle-intro");
    assert.equal(planToSubTaskSpecs(planWith({ concepts: [], applications: [], extensions: [] }), { scope: "full", resolvers }).length, 0);
  });
});

describe("learning-prebuild S3 启动批量（落盘+防重入）", () => {
  const TEST_DIR = path.join(process.cwd(), "data-test-prebuild-start");
  const DATA_DIR = path.join(TEST_DIR, "data");
  const USER_ID = "default";
  const NOW = "2026-09-08T12:00:00.000Z";
  const SLUGS = { "角度": "angle", "直角三角形": "right-triangle" };

  let mapService: MapService;
  let plans: LearningPlanService;
  let tasks: TaskBatchService;
  let planId: string;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    mapService = new MapService(DATA_DIR);
    await mapService.initUser(USER_ID, [{ id: "math", label: "数学" }]);
    plans = new LearningPlanService(mapService, { nowFn: () => NOW, idGen: () => "plan-1" });
    tasks = new TaskBatchService(DATA_DIR);
    const plan = await plans.createPlan(USER_ID, {
      goal: "学习直角三角形",
      goal_concept: "直角三角形",
      overview: { purpose: "入门", status: "pending" },
      prerequisites: [],
      concepts: [
        { id: "c-angle", parent_id: null, concept: "角度", depends_on: [], tasks: [{ task_type: "intro", target_concept: "角度" }, { task_type: "quiz", target_concept: "角度" }] },
        { id: "c-right", parent_id: null, concept: "直角三角形", depends_on: ["c-angle"], tasks: [{ task_type: "intro", target_concept: "直角三角形" }, { task_type: "quiz", target_concept: "直角三角形" }] },
      ] as never,
      applications: [],
    });
    planId = plan.id;
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  function deps(runner?: (input: { batchId: string }) => void) {
    return {
      dataDir: DATA_DIR,
      userId: USER_ID,
      plans,
      mapService,
      taskService: tasks,
      sessionId: "s-1",
      selectedNodeId: "math",
      idGen: () => "batch-test-1",
      ...(runner ? { runner } : {}),
    };
  }

  it("全量启动：任务落盘+计划挂批次+后台执行被触发+母节点新建", async () => {
    let ranBatchId = "";
    const out = await startPrebuildBatch(deps((input) => { ranBatchId = input.batchId; }), {
      planId,
      scope: "full",
      slugs: SLUGS,
    });
    assert.equal(out.batch_id, "batch-test-1");
    assert.equal(out.task_count, 4);
    assert.equal(ranBatchId, "batch-test-1");
    const batch = await tasks.readBatch(USER_ID, "batch-test-1");
    assert.equal(batch.status, "running");
    assert.equal(Object.keys(batch.tasks).length, 5);
    const reread = await plans.getPlan(USER_ID, planId);
    assert.equal(reread?.prebuild?.batch_id, "batch-test-1");
    assert.equal(reread?.prebuild?.scope, "full");
    assert.equal(reread?.prebuild?.status, "running");
    const parent = await mapService.readNode(USER_ID, out.parent_node_id);
    assert.equal(parent.label, "直角三角形");
    assert.ok(await fse.pathExists(path.join(DATA_DIR, USER_ID, "tasks", "batch-test-1.json")));
  });

  it("重复启动被拒绝（幂等防重入）", async () => {
    await startPrebuildBatch(deps(() => {}), { planId, scope: "full", slugs: SLUGS });
    await assert.rejects(
      startPrebuildBatch(deps(() => {}), { planId, scope: "full", slugs: SLUGS }),
      /已在进行中/,
    );
  });

  it("计划不存在抛错", async () => {
    await assert.rejects(
      startPrebuildBatch(deps(() => {}), { planId: "plan-missing", scope: "full", slugs: SLUGS }),
      /not found/,
    );
  });

  it("scope=first 只建首概念两页", async () => {
    const out = await startPrebuildBatch(deps(() => {}), { planId, scope: "first", slugs: SLUGS });
    assert.equal(out.task_count, 2);
    const reread = await plans.getPlan(USER_ID, planId);
    assert.equal(reread?.prebuild?.scope, "first");
  });

  it("落盘任务对照表（S4 回填用）", async () => {
    await startPrebuildBatch(deps(() => {}), { planId, scope: "full", slugs: SLUGS });
    const sidecar = await fse.readJson(path.join(DATA_DIR, USER_ID, "tasks", "batch-test-1.prebuild.json"));
    assert.equal(sidecar.plan_id, planId);
    assert.equal(sidecar.slots.length, 4);
    for (const slot of sidecar.slots) {
      assert.ok(slot.node_id, "槽位须有 node_id");
      assert.ok(["concept-task", "application", "extension"].includes(slot.kind), `未知槽位类型：${slot.kind}`);
    }
  });
});

describe("learning-prebuild nodeId 合法性（DEV extension-2 事故）", () => {
  it("同名扩展去重 nodeId 合法且唯一（不用数字段头后缀）", () => {
    const plan = planWith({
      concepts: [],
      extensions: [
        { id: "e1", title: "等腰扩展", kind: "variant", relates_to: [], outside: [], why: "w", status: "pending" },
        { id: "e2", title: "等腰扩展", kind: "variant", relates_to: [], outside: [], why: "w", status: "pending" },
      ] as never,
    });
    const { specs } = planToSpecsWithSlots(plan, {
      scope: "full",
      resolvers: {
        slugOf: () => "extension",
        parentIdOf: () => "parent-plan",
      },
    });
    assert.equal(specs.length, 2);
    for (const s of specs) {
      assert.ok(NODE_ID_RE.test(s.inputs.nodeId ?? ""), `去重 nodeId 须合法，实际：${s.inputs.nodeId}`);
    }
    assert.notEqual(specs[0].inputs.nodeId, specs[1].inputs.nodeId);
  });

  it("非法 slug 回退 nodeId 合法", () => {
    const plan = planWith({ concepts: [concept("c1", "123!!!")] });
    const { specs } = planToSpecsWithSlots(plan, {
      scope: "full",
      resolvers: { slugOf: () => "123!!!", parentIdOf: () => "parent-plan" },
    });
    assert.ok(specs.length > 0);
    for (const s of specs) {
      assert.ok(NODE_ID_RE.test(s.inputs.nodeId ?? ""), `回退 nodeId 须合法，实际：${s.inputs.nodeId}`);
    }
  });
});

describe("learning-prebuild traceId（DEV 查看 Invalid traceId 事故）", () => {
  const TEST_DIR = path.join(process.cwd(), "data-test-prebuild-trace");
  const DATA_DIR = path.join(TEST_DIR, "data");
  const USER_ID = "default";

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("启动落盘的 batch.traceId 合法非空", async () => {
    const mapService = new MapService(DATA_DIR);
    await mapService.initUser(USER_ID, [{ id: "math", label: "数学" }]);
    const plans = new LearningPlanService(mapService);
    const tasks = new TaskBatchService(DATA_DIR);
    const plan = await plans.createPlan(USER_ID, {
      goal: "学习勾股定理",
      goal_concept: "勾股定理",
      overview: { purpose: "入门", status: "pending" },
      prerequisites: [],
      concepts: [
        { id: "c1", parent_id: null, concept: "勾股定理", depends_on: [], tasks: [{ task_type: "intro", target_concept: "勾股定理" }] },
      ] as never,
      applications: [],
    } as never);
    await startPrebuildBatch({
      dataDir: DATA_DIR, userId: USER_ID, plans, mapService, taskService: tasks,
      sessionId: "s-1", idGen: () => "batch-trace-1",
    }, { planId: plan.id, scope: "full", slugs: { "勾股定理": "pythagoras" } });
    const batch = await tasks.readBatch(USER_ID, "batch-trace-1");
    assert.ok(/^t_\d+_[a-z0-9]+$/.test(batch.traceId), `traceId 须合法非空，实际：${JSON.stringify(batch.traceId)}`);
  });
});

describe("learning-prebuild C4-G1/G2 终态 reconciler（cancel/重启同步 plan.prebuild）", () => {
  const TEST_DIR = path.join(process.cwd(), "data-test-prebuild-reconcile");
  const DATA_DIR = path.join(TEST_DIR, "data");
  const USER_ID = "default";

  let mapService: MapService;
  let plans: LearningPlanService;
  let tasks: TaskBatchService;
  let planId: string;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    mapService = new MapService(DATA_DIR);
    await mapService.initUser(USER_ID, [{ id: "math", label: "数学" }]);
    plans = new LearningPlanService(mapService);
    tasks = new TaskBatchService(DATA_DIR);
    const plan = await plans.createPlan(USER_ID, {
      goal: "学习勾股定理",
      goal_concept: "勾股定理",
      overview: { purpose: "入门", status: "pending" },
      prerequisites: [],
      concepts: [
        { id: "c1", parent_id: null, concept: "勾股定理", depends_on: [], tasks: [{ task_type: "intro", target_concept: "勾股定理" }] },
      ],
    } as never);
    planId = plan.id;
    await startPrebuildBatch({
      dataDir: DATA_DIR, userId: USER_ID, plans, mapService, taskService: tasks,
      sessionId: "s-1", runner: () => {}, idGen: () => "batch-rec-1",
    }, { planId, scope: "full", slugs: { "勾股定理": "pythagoras" } });
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  function rdeps() {
    return { dataDir: DATA_DIR, userId: USER_ID, plans, taskService: tasks };
  }

  async function flipBatch(status: "completed" | "failed"): Promise<void> {
    const batch = await tasks.readBatch(USER_ID, "batch-rec-1");
    await tasks.writeBatch(USER_ID, { ...batch, status });
  }

  it("无 sidecar → no-sidecar（通用批次不受影响）", async () => {
    const r = await reconcilePrebuildOnBatchTerminal(rdeps(), "batch-nope");
    assert.equal(r, "no-sidecar");
  });

  it("批次仍 running → batch-running（runner 拥有同步权，不抢）", async () => {
    const r = await reconcilePrebuildOnBatchTerminal(rdeps(), "batch-rec-1");
    assert.equal(r, "batch-running");
    assert.equal((await plans.getPlan(USER_ID, planId))?.prebuild?.status, "running");
  });

  it("批次 failed → synced-failed（G1：cancel 无 runner 也能同步）", async () => {
    await flipBatch("failed");
    const r = await reconcilePrebuildOnBatchTerminal(rdeps(), "batch-rec-1");
    assert.equal(r, "synced-failed");
    const reread = await plans.getPlan(USER_ID, planId);
    assert.equal(reread?.prebuild?.status, "failed");
    assert.equal(reread?.prebuild?.batch_id, "batch-rec-1");
  });

  it("批次 completed → synced-completed", async () => {
    await flipBatch("completed");
    const r = await reconcilePrebuildOnBatchTerminal(rdeps(), "batch-rec-1");
    assert.equal(r, "synced-completed");
    assert.equal((await plans.getPlan(USER_ID, planId))?.prebuild?.status, "completed");
  });

  it("已同步 → already-synced（幂等，可重入）", async () => {
    await flipBatch("failed");
    assert.equal(await reconcilePrebuildOnBatchTerminal(rdeps(), "batch-rec-1"), "synced-failed");
    assert.equal(await reconcilePrebuildOnBatchTerminal(rdeps(), "batch-rec-1"), "already-synced");
  });

  it("plan 已挂更新批次 → batch-mismatch（不覆盖新运行）", async () => {
    await flipBatch("failed");
    await plans.setPrebuild(USER_ID, planId, { batch_id: "batch-newer", scope: "full", status: "running" });
    const r = await reconcilePrebuildOnBatchTerminal(rdeps(), "batch-rec-1");
    assert.equal(r, "batch-mismatch");
    assert.equal((await plans.getPlan(USER_ID, planId))?.prebuild?.batch_id, "batch-newer");
  });
});

describe("buildPrebuildTasks 自依赖边", () => {
  it("spec.dependsOn 含自身 nodeId → 组装即剥离（防 dispatch 拓扑死锁）", () => {
    // 线上事故 batch-36536_674rjy：intro 任务 dependsOn ["intro"] 落盘，
    // dispatch 谓词永远判未就绪，批次 planning 假死且重启空转。
    const tasks = buildPrebuildTasks(
      [
        {
          type: "page-gen",
          description: "自依赖页",
          acceptanceCriteria: [],
          inputs: { nodeId: "self-page", parentId: "plan-parent", htmlFilename: "self-page.html" },
          dependsOn: ["self-page", "other-page"],
        },
        {
          type: "page-gen",
          description: "正常页",
          acceptanceCriteria: [],
          inputs: { nodeId: "other-page", parentId: "plan-parent", htmlFilename: "other-page.html" },
          dependsOn: [],
        },
      ],
      "自依赖组装",
      NOW,
    );
    assert.deepEqual(tasks["self-page"].spec.dependsOn, ["other-page"]);
    assert.deepEqual(tasks["other-page"].spec.dependsOn, []);
  });
});
