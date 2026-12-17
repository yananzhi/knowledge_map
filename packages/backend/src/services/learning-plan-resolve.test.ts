import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "./map-service.js";
import { LearningPlanService } from "./learning-plan-service.js";
import type { LearningPlan } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), "data-test-learning-plan-resolve");
const DATA_DIR = path.join(TEST_DIR, "data");
const USER_ID = "default";
const NOW = "2026-09-04T12:00:00.000Z";

function makeService(): LearningPlanService {
  return new LearningPlanService(new MapService(DATA_DIR), {
    nowFn: () => NOW,
    idGen: () => `plan-${Date.now().toString(36)}`,
  });
}

function basePlan(): Parameters<LearningPlanService["createPlan"]>[1] {
  return {
    goal: "学习三角形",
    goal_concept: "三角形",
    overview: { purpose: "盖屋顶", status: "pending" },
    prerequisites: [{ id: "pre-seg", concept: "线段" } as never],
    concepts: [
      {
        id: "c-seg", parent_id: null, concept: "线段", depends_on: [],
        tasks: [{ task_type: "intro", target_concept: "线段" }],
      } as never,
      {
        id: "c-rel", parent_id: null, concept: "三角形的三边关系", depends_on: [],
        tasks: [],
      } as never,
      {
        id: "c-none", parent_id: null, concept: "不存在的概念XYZ", depends_on: [],
        tasks: [],
      } as never,
      {
        id: "c-bare", parent_id: null, concept: "裸概念", depends_on: [],
        tasks: [],
      } as never,
    ],
    applications: [{ id: "app-1", title: "围成三角形", involves: [] } as never],
  };
}

describe("learning-plan resolve: 读时语义解析节点链接", () => {
  let service: LearningPlanService;
  let map: MapService;

  beforeEach(async () => {
    await fse.ensureDir(path.join(DATA_DIR, USER_ID));
    map = new MapService(DATA_DIR);
    await map.initUser(USER_ID, [{ id: "math", label: "数学" }]);
    // math-seg 本身无页，页在 -intro 子节点（线上真实结构：概念节点 + 介绍子页）
    await map.addNode(USER_ID, "math", { id: "math-seg", label: "线段" });
    await map.addNode(USER_ID, "math-seg", { id: "math-seg-intro", label: "线段介绍" });
    await writePage("math-seg-intro", "seg.html");
    // math-tri-rel 自带页；math-angle 自带页；math-bare 无页无子（死按钮反例）
    await map.addNode(USER_ID, "math", { id: "math-tri-rel", label: "三角形三边关系" });
    await writePage("math-tri-rel", "rel.html");
    await map.addNode(USER_ID, "math", { id: "math-angle", label: "角" });
    await writePage("math-angle", "angle.html");
    await map.addNode(USER_ID, "math", { id: "math-bare", label: "裸概念" });
    service = makeService();
  });

  /** 往节点目录写一个 html 文件，使 readFullMap 判为 has_html */
  async function writePage(nodeId: string, filename: string): Promise<void> {
    await fse.writeFile(
      path.join(DATA_DIR, USER_ID, "nodes", nodeId, filename),
      "<h1>test</h1>",
      "utf-8",
    );
  }

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  async function freshPlan(): Promise<LearningPlan> {
    const created = await service.createPlan(USER_ID, basePlan());
    const plan = await service.getPlan(USER_ID, created.id);
    assert.ok(plan);
    return plan!;
  }

  it("精确同名（线段）唯一 → 链上；归一化去标点后相等（三角形的三边关系→三角形三边关系）→ 链上", async () => {
    const resolved = await service.resolvePlanLinks(USER_ID, await freshPlan());
    assert.equal(resolved.concepts.find((c) => c.id === "c-seg")!.node_id, "math-seg");
    assert.equal(resolved.concepts.find((c) => c.id === "c-rel")!.node_id, "math-tri-rel");
    // 任务按 target_concept 同规则解析
    assert.equal(resolved.concepts.find((c) => c.id === "c-seg")!.tasks[0].node_id, "math-seg");
  });

  it("无匹配概念 → 空着，不编造链接", async () => {
    const resolved = await service.resolvePlanLinks(USER_ID, await freshPlan());
    assert.equal(resolved.concepts.find((c) => c.id === "c-none")!.node_id, undefined);
  });

  it("已存有效 node_id 保留；已存失效 id（节点已删）→ 清除并尝试重解析", async () => {
    const plan = await freshPlan();
    plan.concepts.find((c) => c.id === "c-seg")!.node_id = "math-seg";
    plan.concepts.find((c) => c.id === "c-rel")!.node_id = "math-deleted";
    const resolved = await service.resolvePlanLinks(USER_ID, plan);
    assert.equal(resolved.concepts.find((c) => c.id === "c-seg")!.node_id, "math-seg");
    assert.equal(resolved.concepts.find((c) => c.id === "c-rel")!.node_id, "math-tri-rel");
  });

  it("歧义（两个高度相似 label）→ 宁缺毋滥，不链", async () => {
    await map.addNode(USER_ID, "math", { id: "math-seg-base", label: "线段基础" });
    await map.addNode(USER_ID, "math", { id: "math-seg-adv", label: "线段进阶" });
    const plan = await freshPlan();
    // "线段" 精确命中 math-seg，不受新增节点干扰
    const resolved = await service.resolvePlanLinks(USER_ID, plan);
    assert.equal(resolved.concepts.find((c) => c.id === "c-seg")!.node_id, "math-seg");
  });

  it("单字概念“角”不误链到“三角形三边关系”等含角长 label", async () => {
    const plan = await freshPlan();
    plan.concepts.push({
      id: "c-jiao", parent_id: null, concept: "角", depends_on: [],
      status: "pending", mastery: "unknown", is_prerequisite: false, tasks: [],
    });
    const resolved = await service.resolvePlanLinks(USER_ID, plan);
    assert.equal(resolved.concepts.find((c) => c.id === "c-jiao")!.node_id, "math-angle");
  });

  it("子话题不是同一知识：仅有父概览节点时不链（等专属页面建好再链）", async () => {
    await map.addNode(USER_ID, "math", { id: "math-tri", label: "三角形" });
    await writePage("math-tri", "tri.html");
    const plan = await freshPlan();
    plan.concepts.push(
      {
        id: "c-fenlei", parent_id: null, concept: "三角形的分类", depends_on: [],
        status: "pending", mastery: "unknown", is_prerequisite: false, tasks: [],
      } as never,
      {
        id: "c-tri", parent_id: null, concept: "三角形", depends_on: [],
        status: "pending", mastery: "unknown", is_prerequisite: false, tasks: [],
      } as never,
    );
    const resolved = await service.resolvePlanLinks(USER_ID, plan);
    // 父概览本身是同一知识 → 链上；子话题无专属页 → 空着
    assert.equal(resolved.concepts.find((c) => c.id === "c-tri")!.node_id, "math-tri");
    assert.equal(resolved.concepts.find((c) => c.id === "c-fenlei")!.node_id, undefined);
  });

  it("概念节点无可开页（无自带页、无带页后代）→ 不出按钮（删页后自动消失）", async () => {
    const resolved = await service.resolvePlanLinks(USER_ID, await freshPlan());
    assert.equal(resolved.concepts.find((c) => c.id === "c-bare")!.node_id, undefined);
  });

  it("存量 node_id 指向无页节点 → 清除并按名重解析", async () => {
    const plan = await freshPlan();
    plan.concepts.find((c) => c.id === "c-rel")!.node_id = "math-bare";
    const resolved = await service.resolvePlanLinks(USER_ID, plan);
    assert.equal(resolved.concepts.find((c) => c.id === "c-rel")!.node_id, "math-tri-rel");
  });

  it("不落盘：原文件仍无 node_id", async () => {
    const plan = await freshPlan();
    await service.resolvePlanLinks(USER_ID, plan);
    const reread = await service.getPlan(USER_ID, plan.id);
    assert.equal(reread!.concepts.find((c) => c.id === "c-seg")!.node_id, undefined);
  });
});
