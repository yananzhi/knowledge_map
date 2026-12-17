/**
 * learning-prebuild-placement.test.ts — 放置阶段单测（纯函数 + MapService 交互）。
 *
 * 覆盖：
 *  · mergeSiblingOrder：位置保持归并（非本批次节点不动位、缺员跳过、空输入）
 *  · MapService.reorderChildren：置换校验（fail-fast）、幂等 no-op、非法输入
 *  · placePrebuildSlot：搬到期望父（练习→讲解页）、讲解页缺失回落母节点、
 *    非本批次槽位跳过、无放置信息的老 sidecar 跳过、节点没建出来时跳过
 *  · normalizePrebuildPlacement：按 sidecar 顺序收敛母节点 children
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "./map-service.js";
import { mergeSiblingOrder, normalizePrebuildPlacement, placePrebuildSlot } from "./learning-prebuild-placement.js";
import type { PrebuildSidecar } from "./learning-prebuild-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-prebuild-placement");
const USER = "u1";

/** 三概念计划：c1(intro+exercise) / c2(intro+exercise+quiz) / c3(intro) */
function makeSidecar(overrides: Partial<PrebuildSidecar> = {}): PrebuildSidecar {
  return {
    plan_id: "plan-1",
    scope: "full",
    plan_parent_node_id: "plan-parent",
    concept_order: ["c1", "c2", "c3"],
    slots: [
      { node_id: "intro", kind: "concept-task", task_type: "intro", parent_node_id: "plan-parent", concept_id: "c1", task_index: 0, label: "c1 讲解" },
      { node_id: "exercise", kind: "concept-task", task_type: "exercise", parent_node_id: "intro", concept_id: "c1", task_index: 1, label: "c1 练习" },
      { node_id: "intro2", kind: "concept-task", task_type: "intro", parent_node_id: "plan-parent", concept_id: "c2", task_index: 0, label: "c2 讲解" },
      { node_id: "exercise2", kind: "concept-task", task_type: "exercise", parent_node_id: "intro2", concept_id: "c2", task_index: 1, label: "c2 练习" },
      { node_id: "quiz", kind: "concept-task", task_type: "quiz", parent_node_id: "intro2", concept_id: "c2", task_index: 2, label: "c2 测验" },
      { node_id: "intro3", kind: "concept-task", task_type: "intro", parent_node_id: "plan-parent", concept_id: "c3", task_index: 0, label: "c3 讲解" },
      { node_id: "flagpole-application", kind: "application", task_type: "application", parent_node_id: "plan-parent", application_id: "a1", label: "应用页" },
    ],
    ...overrides,
  };
}

describe("mergeSiblingOrder（位置保持归并）", () => {
  it("非本批次节点留在原位，本批次节点按期望序填入原槽位", () => {
    // 母节点下原住民 note 在首位；批次节点乱序到达
    const base = ["note", "intro3", "intro", "intro2"];
    const ordered = ["intro", "intro2", "intro3"];
    assert.deepEqual(mergeSiblingOrder(base, ordered), ["note", "intro", "intro2", "intro3"]);
  });

  it("缺失成员跳过（只排已到达的）", () => {
    const base = ["intro3", "intro"];
    assert.deepEqual(mergeSiblingOrder(base, ["intro", "intro2", "intro3"]), ["intro", "intro3"]);
  });

  it("本批次节点一个都不在 base 时原样返回", () => {
    const base = ["note"];
    assert.deepEqual(mergeSiblingOrder(base, ["intro"]), ["note"]);
  });

  it("ordered 为空时原样返回", () => {
    assert.deepEqual(mergeSiblingOrder(["a", "b"], []), ["a", "b"]);
  });

  it("不改写入参（返回新数组）", () => {
    const base = ["intro2", "intro"];
    const out = mergeSiblingOrder(base, ["intro", "intro2"]);
    assert.deepEqual(base, ["intro2", "intro"]);
    assert.notEqual(out, base);
  });
});

describe("MapService.reorderChildren（置换校验 + 幂等）", () => {
  let mapService: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    mapService = new MapService(TEST_DIR);
    await mapService.initUser(USER, [{ id: "science", label: "科学" }]);
    await mapService.addNode(USER, "science", { id: "p", label: "母节点" });
    await mapService.addNode(USER, "p", { id: "a", label: "A" });
    await mapService.addNode(USER, "p", { id: "b", label: "B" });
    await mapService.addNode(USER, "p", { id: "c", label: "C" });
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("顺序不同则重排并写盘", async () => {
    assert.equal(await mapService.reorderChildren(USER, "p", ["c", "a", "b"]), true);
    assert.deepEqual((await mapService.readNode(USER, "p")).children, ["c", "a", "b"]);
  });

  it("顺序已一致时 no-op 不写盘", async () => {
    assert.equal(await mapService.reorderChildren(USER, "p", ["a", "b", "c"]), false);
  });

  it("desiredOrder 少成员 → fail-fast（不增删子节点）", async () => {
    await assert.rejects(
      () => mapService.reorderChildren(USER, "p", ["a", "b"]),
      /不是当前 children 的置换/,
    );
    assert.deepEqual((await mapService.readNode(USER, "p")).children, ["a", "b", "c"]);
  });

  it("desiredOrder 多未知成员 → fail-fast", async () => {
    await assert.rejects(
      () => mapService.reorderChildren(USER, "p", ["a", "b", "c", "ghost"]),
      /不是当前 children 的置换/,
    );
  });

  it("desiredOrder 含重复 id → fail-fast", async () => {
    await assert.rejects(
      () => mapService.reorderChildren(USER, "p", ["a", "a", "b"]),
      /含重复 id/,
    );
  });

  it("不支持地图根", async () => {
    await assert.rejects(() => mapService.reorderChildren(USER, "root", ["science"]), /不支持地图根/);
  });
});

describe("placePrebuildSlot / normalizePrebuildPlacement", () => {
  let mapService: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    mapService = new MapService(TEST_DIR);
    await mapService.initUser(USER, [{ id: "science", label: "科学" }]);
    await mapService.addNode(USER, "science", { id: "plan-parent", label: "力学" });
    // 乱序原子：先到 intro3，再到 intro2，再到 intro（复刻并发完成序）
    for (const id of ["intro3", "intro2", "intro"]) {
      await mapService.addNode(USER, "plan-parent", { id, label: id });
    }
    // 练习/测验也先落在母节点下（page-gen 只知母节点）
    for (const id of ["exercise2", "quiz", "exercise"]) {
      await mapService.addNode(USER, "plan-parent", { id, label: id });
    }
  });

  /** 只建母节点（讲解页/练习页都不存在）——用于"讲解页缺失"类用例 */
  async function resetToPlanParentOnly(): Promise<void> {
    await removeDirWithRetry(TEST_DIR);
    mapService = new MapService(TEST_DIR);
    await mapService.initUser(USER, [{ id: "science", label: "科学" }]);
    await mapService.addNode(USER, "science", { id: "plan-parent", label: "力学" });
  }

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("练习/测验搬到本概念讲解页下，顺序收敛为 讲解→练习→测验", async () => {
    const sidecar = makeSidecar();
    await placePrebuildSlot(mapService, USER, { sidecar, nodeId: "exercise" });
    await placePrebuildSlot(mapService, USER, { sidecar, nodeId: "exercise2" });
    await placePrebuildSlot(mapService, USER, { sidecar, nodeId: "quiz" });

    const full = await mapService.readFullMap(USER);
    assert.deepEqual(full.nodes["intro"].children, ["exercise"]);
    assert.deepEqual(full.nodes["intro2"].children, ["exercise2", "quiz"]);
    // 讲解页仍在母节点下（练习不该被留在母节点）
    assert.ok(!full.nodes["plan-parent"].children.includes("exercise"));
    assert.ok(!full.nodes["plan-parent"].children.includes("quiz"));
  });

  it("练习到达但讲解页还没建 → 回落母节点（不丢页、不挂错位置）", async () => {
    await resetToPlanParentOnly();
    const sidecar = makeSidecar();
    // 复刻 page-gen：只知母节点，先把 exercise2 建在母节点下
    await mapService.addNode(USER, "plan-parent", { id: "exercise2", label: "exercise2" });
    await placePrebuildSlot(mapService, USER, { sidecar, nodeId: "exercise2" });
    const full = await mapService.readFullMap(USER);
    assert.ok(full.nodes["plan-parent"].children.includes("exercise2"), "讲解页缺失时应留在母节点");
    assert.equal(full.nodes["intro2"], undefined, "讲解页此时不该存在");
  });

  it("精讲父节点缺失时不把子页误移到学习计划根节点", async () => {
    await resetToPlanParentOnly();
    await mapService.addNode(USER, "science", { id: "physics-child", label: "精讲子页" });
    const sidecar = makeSidecar({ slots: [{
      node_id: "physics-child", kind: "physics-child", task_type: "intro", parent_node_id: "missing-parent",
      concept_id: "c1", child_order: 0, label: "精讲子页",
    }] });
    await placePrebuildSlot(mapService, USER, { sidecar, nodeId: "physics-child" });
    assert.ok((await mapService.readFullMap(USER)).nodes.science.children.includes("physics-child"));
  });

  it("并发完成顺序不改变精讲子节点的学习顺序", async () => {
    const sidecar = makeSidecar({ slots: [
      { node_id: "exercise", kind: "physics-child", task_type: "intro", parent_node_id: "intro", concept_id: "c1", child_order: 0, label: "第一" },
      { node_id: "exercise2", kind: "physics-child", task_type: "intro", parent_node_id: "intro", concept_id: "c1", child_order: 1, label: "第二" },
    ] });
    await placePrebuildSlot(mapService, USER, { sidecar, nodeId: "exercise2" });
    await placePrebuildSlot(mapService, USER, { sidecar, nodeId: "exercise" });
    assert.deepEqual((await mapService.readFullMap(USER)).nodes.intro.children, ["exercise", "exercise2"]);
  });

  it("讲解页事后到达 → 该概念的练习/测验被收进去", async () => {
    await resetToPlanParentOnly();
    const sidecar = makeSidecar();
    await mapService.addNode(USER, "plan-parent", { id: "exercise2", label: "exercise2" });
    await placePrebuildSlot(mapService, USER, { sidecar, nodeId: "exercise2" }); // 先回落母节点
    await mapService.addNode(USER, "plan-parent", { id: "intro2", label: "intro2" });
    await placePrebuildSlot(mapService, USER, { sidecar, nodeId: "intro2" });
    await placePrebuildSlot(mapService, USER, { sidecar, nodeId: "exercise2" }); // 重试（收尾重排同语义）
    const full = await mapService.readFullMap(USER);
    assert.deepEqual(full.nodes["intro2"].children, ["exercise2"]);
    assert.ok(!full.nodes["plan-parent"].children.includes("exercise2"), "旧父（母节点）里不得残留");
  });

  it("节点被新建出来但未登记到侧车槽位 → 跳过（不抛错）", async () => {
    await mapService.addNode(USER, "plan-parent", { id: "ghost", label: "野节点" });
    await placePrebuildSlot(mapService, USER, { sidecar: makeSidecar(), nodeId: "ghost" });
    const full = await mapService.readFullMap(USER);
    assert.ok(full.nodes["plan-parent"].children.includes("ghost"));
  });

  it("老 sidecar（无 plan_parent_node_id）→ 整体跳过", async () => {
    const sidecar = makeSidecar({ plan_parent_node_id: undefined });
    await placePrebuildSlot(mapService, USER, { sidecar, nodeId: "exercise" });
    const full = await mapService.readFullMap(USER);
    assert.deepEqual(full.nodes["intro"].children, [], "老 sidecar 不做放置（行为退回旧版）");
  });

  it("normalizePrebuildPlacement 按概念计划序收敛母节点 children", async () => {
    const sidecar = makeSidecar();
    await normalizePrebuildPlacement(mapService, USER, sidecar);
    const full = await mapService.readFullMap(USER);
    // 收尾是「先搬位置再排顺序」：练习/测验被收进各自讲解页，母节点只剩讲解页 + 应用页
    assert.deepEqual(full.nodes["plan-parent"].children, ["intro", "intro2", "intro3"]);
    assert.deepEqual(full.nodes["intro"].children, ["exercise"]);
    assert.deepEqual(full.nodes["intro2"].children, ["exercise2", "quiz"]);
  });

  it("normalizePrebuildPlacement 幂等（第二次不再改动）", async () => {
    const sidecar = makeSidecar();
    await normalizePrebuildPlacement(mapService, USER, sidecar);
    const first = (await mapService.readNode(USER, "plan-parent")).children;
    await normalizePrebuildPlacement(mapService, USER, sidecar);
    assert.deepEqual((await mapService.readNode(USER, "plan-parent")).children, first);
  });

  it("应用页排在所有概念之后", async () => {
    const sidecar = makeSidecar();
    await mapService.addNode(USER, "plan-parent", { id: "flagpole-application", label: "应用" });
    await normalizePrebuildPlacement(mapService, USER, sidecar);
    const children = (await mapService.readNode(USER, "plan-parent")).children;
    assert.equal(children[children.length - 1], "flagpole-application");
  });
});
