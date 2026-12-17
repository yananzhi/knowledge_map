import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "./map-service.js";
import { GitStateService } from "./git-state-service.js";
import { LearningPlanService } from "./learning-plan-service.js";
import type { CreatePlanOptions } from "./learning-plan-service.js";
import {
  LearningConceptEntrySchema,
  PlanPrerequisiteSchema,
  PlanApplicationSchema,
  PlanExtensionSchema,
} from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), "data-test-learning-plan");
const DATA_DIR = path.join(TEST_DIR, "data");
const USER_ID = "default";
const NOW = "2026-08-23T12:00:00.000Z";

// ---------------------------------------------------------------------------
// 数据构造 helper：标准勾股定理 plan 骨架
// ---------------------------------------------------------------------------

function concept(id: string, deps: string[], isPrerequisite: boolean): ReturnType<typeof LearningConceptEntrySchema.parse> {
  return LearningConceptEntrySchema.parse({
    id,
    parent_id: null,
    concept: id,
    depends_on: deps,
    is_prerequisite: isPrerequisite,
    tasks: [
      { task_type: "intro", target_concept: id },
      { task_type: "quiz", target_concept: id },
    ],
  });
}

function standardSkeleton(): Pick<CreatePlanOptions, "goal" | "goal_concept" | "overview" | "prerequisites" | "concepts" | "applications"> {
  return {
    goal: "学习勾股定理",
    goal_concept: "勾股定理",
    overview: { purpose: "测旗杆高度", status: "pending" },
    prerequisites: [
      PlanPrerequisiteSchema.parse({ id: "角度", concept: "角度" }),
      PlanPrerequisiteSchema.parse({ id: "直角三角形", concept: "直角三角形" }),
    ],
    // 故意把目标排在数组前面——验证 next 的拓扑排序不依赖数组顺序
    concepts: [
      concept("勾股定理", ["直角三角形"], false),
      concept("角度", [], true),
      concept("直角三角形", ["角度"], true),
    ],
    applications: [
      PlanApplicationSchema.parse({ id: "app-1", title: "实际测量", involves: ["勾股定理"] }),
    ],
  };
}

/**
 * 建计划的默认选项：**关闭内置依赖图回填**。
 *
 * 本文件验的是**计划状态机**（进度/驱动/复用/损坏恢复），前置必须是精确构造的固定集合；
 * 而 `createPlan` 默认会用内置图补全前置（并集语义，见 plan-prereq-resolver），
 * 会把"勾股定理"图里登记的前置也并进来，让这些断言失去意义。
 * 依赖图回填本身由 `plan-prereq-resolver.test.ts` 覆盖。
 */
const NO_GRAPH: Pick<CreatePlanOptions, "resolvePrerequisitesFromGraph"> = {
  resolvePrerequisitesFromGraph: false,
};

function makeService(idCounter = { n: 0 }): LearningPlanService {
  return new LearningPlanService(new MapService(DATA_DIR), {
    nowFn: () => NOW,
    idGen: () => `plan-${++idCounter.n}`,
  });
}

describe("learning-plan-service A 创建/复用", () => {
  let service: LearningPlanService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = makeService();
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("A1 默认 status=probing、goal trim、落盘 learning-plan.json", async () => {
    const plan = await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, goal: "  学习勾股定理  " });
    assert.equal(plan.status, "probing");
    assert.equal(plan.goal, "学习勾股定理");
    assert.ok(await fse.pathExists(path.join(DATA_DIR, USER_ID, "learning-plan.json")));
  });

  it("A2 同 goal 进行中（probing）复用同 id 更新内容，created_at 不变", async () => {
    const p1 = await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, ...NO_GRAPH });
    const p2 = await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, overview: { purpose: "新用途", status: "pending" } });
    assert.equal(p2.id, p1.id);
    assert.equal(p2.created_at, p1.created_at);
    assert.equal(p2.overview.purpose, "新用途");
  });

  it("A3 同 goal paused 也复用", async () => {
    const p1 = await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, ...NO_GRAPH });
    await service.advancePlan(USER_ID, p1.id, { type: "start" });
    await service.advancePlan(USER_ID, p1.id, { type: "pause" });
    const p2 = await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, ...NO_GRAPH });
    assert.equal(p2.id, p1.id);
    assert.equal(p2.status, "paused");
  });

  it("A4 同 goal 已 completed → 新建新 id，历史 plan 保留", async () => {
    const p1 = await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, ...NO_GRAPH });
    await service.advancePlan(USER_ID, p1.id, { type: "start" });
    await service.advancePlan(USER_ID, p1.id, { type: "abandon" });
    const p2 = await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, ...NO_GRAPH });
    assert.notEqual(p2.id, p1.id);
    const all = await service.listPlans(USER_ID, { status: [] });
    assert.equal(all.length, 2, "两份 plan 并存");
  });

  it("A5 reuse=false 强制新建", async () => {
    const p1 = await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, ...NO_GRAPH });
    const p2 = await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, reuse: false });
    assert.notEqual(p2.id, p1.id);
  });

  it("A6 空 goal → throw", async () => {
    await assert.rejects(() => service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, goal: "  " }), /goal/);
  });

  it("A7 悬空/自引用/成环 depends_on → 边剔除不 throw，计划可用", async () => {
    const sk = standardSkeleton();
    // 悬空：勾股定理依赖不存在的"方程"；自引用：角度依赖自己；成环：角度⇄直角三角形
    sk.concepts = [
      concept("勾股定理", ["直角三角形", "方程"], false),
      concept("角度", ["角度", "直角三角形"], true),
      concept("直角三角形", ["角度"], true),
    ];
    const plan = await service.createPlan(USER_ID, { ...sk, ...NO_GRAPH });
    const byId = new Map(plan.concepts.map((c) => [c.id, c]));
    assert.deepEqual(byId.get("勾股定理")!.depends_on, ["直角三角形"], "悬空边剔除");
    assert.deepEqual(byId.get("角度")!.depends_on, ["直角三角形"], "自引用剔除；数组序在前的边保留");
    assert.deepEqual(byId.get("直角三角形")!.depends_on, [], "与已接受边成环的后到边剔除");
  });
});

describe("learning-plan-service B 读取/摘要", () => {
  let service: LearningPlanService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = makeService();
    await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, ...NO_GRAPH });
    await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, goal: "学习光合作用", goal_concept: "光合作用" });
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("B1 getPlan 未命中 → null", async () => {
    assert.equal(await service.getPlan(USER_ID, "plan-999"), null);
  });

  it("B2 listPlans 缺省只回进行中（probing/active/paused）；completed 后不再出现", async () => {
    let list = await service.listPlans(USER_ID);
    assert.equal(list.length, 2);
    await service.advancePlan(USER_ID, list[0].id, { type: "abandon" });
    list = await service.listPlans(USER_ID);
    assert.equal(list.length, 1, "abandoned 不在进行中");
  });

  it("B3 listPlans status 过滤：completed 列表", async () => {
    const all = await service.listPlans(USER_ID);
    await service.advancePlan(USER_ID, all[0].id, { type: "abandon" });
    const completed = await service.listPlans(USER_ID, { status: ["abandoned"] });
    assert.equal(completed.length, 1);
    assert.equal(completed[0].status, "abandoned");
  });

  it("B4 summary：progress.done_concepts 含 skipped；next 依阶段序", async () => {
    const plan = await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, goal: "第三主题", goal_concept: "X" });
    const summary = (await service.listPlans(USER_ID)).find((s) => s.id === plan.id)!;
    assert.deepEqual(summary.progress, { done_concepts: 0, total_concepts: 3 });
    assert.equal(summary.next?.phase, "overview", "有 purpose 且未 done → overview 优先");
  });
});

describe("learning-plan-service C 状态机", () => {
  let service: LearningPlanService;
  let planId: string;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = makeService();
    planId = (await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, ...NO_GRAPH })).id;
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("C1 start：probing→active", async () => {
    const { plan } = await service.advancePlan(USER_ID, planId, { type: "start" });
    assert.equal(plan.status, "active");
  });

  it("C2 pause→resume：active⇄paused", async () => {
    await service.advancePlan(USER_ID, planId, { type: "start" });
    const paused = await service.advancePlan(USER_ID, planId, { type: "pause" });
    assert.equal(paused.plan.status, "paused");
    const resumed = await service.advancePlan(USER_ID, planId, { type: "resume" });
    assert.equal(resumed.plan.status, "active");
  });

  it("C3 终态锁定：completed/abandoned 后任何转移 throw", async () => {
    await service.advancePlan(USER_ID, planId, { type: "start" });
    await service.advancePlan(USER_ID, planId, { type: "abandon" });
    await assert.rejects(() => service.advancePlan(USER_ID, planId, { type: "resume" }), /transition/);
  });

  it("C4 非法转移 throw：probing→pause、probing→resume", async () => {
    await assert.rejects(() => service.advancePlan(USER_ID, planId, { type: "pause" }), /transition/);
    await assert.rejects(() => service.advancePlan(USER_ID, planId, { type: "resume" }), /transition/);
  });
});

describe("learning-plan-service D 推进", () => {
  let service: LearningPlanService;
  let planId: string;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = makeService();
    planId = (await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, ...NO_GRAPH })).id;
    await service.advancePlan(USER_ID, planId, { type: "start" });
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("D1 set_prerequisite_status 三态；未命中 id throw", async () => {
    const { plan } = await service.advancePlan(USER_ID, planId, { type: "set_prerequisite_status", prerequisite_id: "角度", status: "done" });
    assert.equal(plan.prerequisites.find((p) => p.id === "角度")!.status, "done");
    await service.advancePlan(USER_ID, planId, { type: "set_prerequisite_status", prerequisite_id: "直角三角形", status: "active" });
    const p2 = await service.getPlan(USER_ID, planId);
    assert.equal(p2!.prerequisites.find((p) => p.id === "直角三角形")!.status, "active", "active=已发卷待答");
    await assert.rejects(
      () => service.advancePlan(USER_ID, planId, { type: "set_prerequisite_status", prerequisite_id: "不存在", status: "done" }),
      /prerequisite/,
    );
  });

  it("D2 task_done：首个任务 done，next 指向同概念第二任务", async () => {
    const { next } = await service.advancePlan(USER_ID, planId, { type: "task_done", concept_id: "角度" });
    const plan = await service.getPlan(USER_ID, planId);
    const 角度 = plan!.concepts.find((c) => c.id === "角度")!;
    assert.equal(角度.tasks[0].status, "done");
    assert.equal(角度.tasks[1].status, "pending");
    assert.deepEqual(next, { phase: "concept", ref: "角度", task_type: "quiz" });
  });

  it("D3 概念全任务 done → 概念 done，next 跳到依赖已满足的下一概念（拓扑序，非数组序）", async () => {
    await service.advancePlan(USER_ID, planId, { type: "task_done", concept_id: "角度" });
    const { next, plan } = await service.advancePlan(USER_ID, planId, { type: "task_done", concept_id: "角度" });
    assert.equal(plan.concepts.find((c) => c.id === "角度")!.status, "done");
    assert.deepEqual(next, { phase: "concept", ref: "直角三角形", task_type: "intro" }, "数组序勾股在前，但依赖未满足 → 拓扑序选直角三角形");
  });

  it("D4 skip_concept 解锁下游", async () => {
    await service.advancePlan(USER_ID, planId, { type: "skip_concept", concept_id: "角度" });
    await service.advancePlan(USER_ID, planId, { type: "skip_concept", concept_id: "直角三角形" });
    const { next } = await service.advancePlan(USER_ID, planId, { type: "task_done", concept_id: "勾股定理" });
    const plan = await service.getPlan(USER_ID, planId);
    assert.equal(plan!.concepts.find((c) => c.id === "直角三角形")!.status, "skipped");
    assert.equal(next!.phase, "concept", "下游解锁");
    assert.equal(next!.ref, "勾股定理");
  });

  it("D5 全概念 done + application done → 自动 completed、next=null", async () => {
    for (const id of ["角度", "角度", "直角三角形", "直角三角形", "勾股定理", "勾股定理"]) {
      await service.advancePlan(USER_ID, planId, { type: "task_done", concept_id: id });
    }
    const { plan, next } = await service.advancePlan(USER_ID, planId, { type: "set_application_status", application_id: "app-1", status: "done" });
    assert.equal(plan.status, "completed", "全部完成自动 completed");
    assert.equal(next, null);
    assert.equal(plan.applications[0].status, "done");
  });

  it("D6 set_application_status 未命中 throw", async () => {
    await assert.rejects(
      () => service.advancePlan(USER_ID, planId, { type: "set_application_status", application_id: "nope", status: "done" }),
      /application/,
    );
  });

  it("D7 task_done 概念未命中 throw；已全 done 概念再 task_done throw", async () => {
    await assert.rejects(() => service.advancePlan(USER_ID, planId, { type: "task_done", concept_id: "不存在" }), /concept/);
    await service.advancePlan(USER_ID, planId, { type: "task_done", concept_id: "角度" });
    await service.advancePlan(USER_ID, planId, { type: "task_done", concept_id: "角度" });
    await assert.rejects(() => service.advancePlan(USER_ID, planId, { type: "task_done", concept_id: "角度" }), /no pending task/);
  });
});

describe("learning-plan-service E/F/G 持久化·git·并发", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("E1 跨实例读回一致", async () => {
    const s1 = makeService();
    const created = await s1.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, ...NO_GRAPH });
    const s2 = makeService();
    const reloaded = await s2.getPlan(USER_ID, created.id);
    assert.deepEqual(reloaded, created);
  });

  it("E2 原子写无 .tmp 残留", async () => {
    const service = makeService();
    await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, ...NO_GRAPH });
    assert.ok(!(await fse.pathExists(path.join(DATA_DIR, USER_ID, "learning-plan.json.tmp"))));
  });

  it("E3 损坏文件 → 备份 .corrupt-* 后空档起步，不 throw", async () => {
    const service = makeService();
    await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, ...NO_GRAPH });
    await fse.writeFile(path.join(DATA_DIR, USER_ID, "learning-plan.json"), "{ broken !!!", "utf-8");
    const plan = await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, goal: "新目标", goal_concept: "新" });
    assert.ok(plan.id, "损坏后可继续创建");
    const backups = (await fse.readdir(path.join(DATA_DIR, USER_ID))).filter((f) => f.startsWith("learning-plan.json.corrupt-"));
    assert.equal(backups.length, 1, "旧文件已备份");
  });

  it("F1 learning-plan.json 被 per-user git 自动跟踪", async () => {
    await new MapService(DATA_DIR).initUser(USER_ID, [{ id: "math", label: "数学" }]);
    const service = makeService();
    await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, ...NO_GRAPH });
    const git = new GitStateService(DATA_DIR);
    await git.ensureRepo(USER_ID);
    await git.autoCommit(USER_ID, "plan snapshot");
    const files = await git.listFilesAtCommit(USER_ID, "HEAD");
    assert.ok(files.includes("learning-plan.json"), `learning-plan.json 应被跟踪，实际: ${files.join(",")}`);
  });

  it("G1 并发两个 createPlan（不同 goal）→ 串行不丢", async () => {
    const service = makeService();
    await Promise.all([
      service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, ...NO_GRAPH }),
      service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, goal: "学习光合作用", goal_concept: "光合作用" }),
    ]);
    const all = await service.listPlans(USER_ID, { status: [] });
    assert.equal(all.length, 2, "两份 plan 都落盘");
  });
});

// ---------------------------------------------------------------------------
// REVIEW 怀疑评审回归（陌生人找茬 + TDD 确认）：每条对应一个怀疑点，断言 = 修复后的正确行为。
// 曾为 bug 的点（空概念不完成/备份无重试/updatePlan 绕状态机/终态不锁/初始终态/复用清零进度/
// 无任务概念死锁）修复前失败；纯回归点直接通过留档防退化。
// ---------------------------------------------------------------------------

describe("learning-plan-service REVIEW 怀疑评审", () => {
  let service: LearningPlanService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = makeService();
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  // ------------------------------ 1. 边界 ------------------------------

  it("REVIEW 边界-1 concepts 空数组 + applications 全 done → 自动 completed（02 §7.1 缺的阶段留空数组是合法形态）", async () => {
    const sk = standardSkeleton();
    sk.concepts = [];
    const p = await service.createPlan(USER_ID, { ...sk, ...NO_GRAPH });
    await service.advancePlan(USER_ID, p.id, { type: "start" });
    const { plan, next } = await service.advancePlan(USER_ID, p.id, {
      type: "set_application_status",
      application_id: "app-1",
      status: "done",
    });
    assert.equal(plan.status, "completed", "全部工作项完成即自动 completed（旧实现对空 concepts 永不完成）");
    assert.equal(next, null);
  });

  it("REVIEW 边界-1b concepts/applications 双空骨架 start 后不误判 completed（09 §10.1 too_broad 空骨架流程）", async () => {
    const sk = standardSkeleton();
    sk.concepts = [];
    sk.prerequisites = [];
    sk.applications = [];
    const p = await service.createPlan(USER_ID, { ...sk, ...NO_GRAPH });
    const { plan, next } = await service.advancePlan(USER_ID, p.id, { type: "start" });
    assert.equal(plan.status, "active", "零工作项不触发自动完成，等 updatePlan 补内容后再推进");
    assert.equal(next?.phase, "overview");
  });

  it("REVIEW 边界-2 单概念无依赖 plan 全链路：overview → concept → application → completed", async () => {
    const sk = standardSkeleton();
    sk.concepts = [concept("勾股定理", [], false)];
    sk.prerequisites = [];
    const p = await service.createPlan(USER_ID, { ...sk, ...NO_GRAPH });
    const s1 = await service.advancePlan(USER_ID, p.id, { type: "start" });
    assert.equal(s1.next?.phase, "overview");
    const s2 = await service.advancePlan(USER_ID, p.id, { type: "task_done", concept_id: "勾股定理" });
    assert.deepEqual(s2.next, { phase: "concept", ref: "勾股定理", task_type: "quiz" });
    const s3 = await service.advancePlan(USER_ID, p.id, { type: "task_done", concept_id: "勾股定理" });
    assert.equal(s3.plan.concepts[0].status, "done");
    assert.equal(s3.next?.phase, "application");
    const s4 = await service.advancePlan(USER_ID, p.id, { type: "set_application_status", application_id: "app-1", status: "done" });
    assert.equal(s4.plan.status, "completed");
    assert.equal(s4.next, null);
  });

  it("REVIEW 边界-3 updatePlan 空 patch 幂等；部分 patch 不动其他字段", async () => {
    const p = await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, ...NO_GRAPH });
    const empty = await service.updatePlan(USER_ID, p.id, {});
    assert.equal(empty.concepts.length, 3);
    assert.equal(empty.status, "probing");
    const partial = await service.updatePlan(USER_ID, p.id, { overview: { purpose: "新用途", status: "done" } });
    assert.equal(partial.overview.purpose, "新用途");
    assert.equal(partial.concepts.length, 3, "concepts 不受 overview patch 影响");
    assert.equal(partial.prerequisites.length, 2, "prerequisites 不受影响");
  });

  it("REVIEW 边界-4 status: [] 返回全部（进行中 + abandoned + completed 并存）", async () => {
    const a = await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, ...NO_GRAPH });
    const b = await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, goal: "学习光合作用", goal_concept: "光合作用" });
    await service.advancePlan(USER_ID, a.id, { type: "abandon" });
    await service.advancePlan(USER_ID, b.id, { type: "start" });
    await service.updatePlan(USER_ID, b.id, { concepts: [] });
    await service.advancePlan(USER_ID, b.id, { type: "set_application_status", application_id: "app-1", status: "done" });
    assert.equal((await service.listPlans(USER_ID)).length, 0, "缺省进行中：两个终态都不在");
    const all = await service.listPlans(USER_ID, { status: [] });
    assert.equal(all.length, 2, "空数组 = 不过滤");
    assert.deepEqual(new Set(all.map((s) => s.status)), new Set(["abandoned", "completed"]));
  });

  it("REVIEW 边界-5 无任务概念：task_done 直接置概念 done，next 不死锁", async () => {
    const sk = standardSkeleton();
    sk.concepts = [
      concept("角度", [], true),
      { ...concept("直角三角形", ["角度"], true), tasks: [] },
      concept("勾股定理", ["直角三角形"], false),
    ];
    const p = await service.createPlan(USER_ID, { ...sk, ...NO_GRAPH });
    await service.advancePlan(USER_ID, p.id, { type: "start" });
    await service.advancePlan(USER_ID, p.id, { type: "task_done", concept_id: "角度" });
    await service.advancePlan(USER_ID, p.id, { type: "task_done", concept_id: "角度" });
    const { plan, next } = await service.advancePlan(USER_ID, p.id, { type: "task_done", concept_id: "直角三角形" });
    assert.equal(plan.concepts.find((c) => c.id === "直角三角形")!.status, "done", "零任务概念直接完成（旧实现 throw 死锁）");
    assert.equal(next!.phase, "concept");
    assert.equal(next!.ref, "勾股定理");
  });

  it("REVIEW 边界-6 前置与概念同名：概念 done 自动清除同名前置阻塞（conceptCleared 按名匹配）", async () => {
    const p = await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, ...NO_GRAPH }); // probing
    const r1 = await service.advancePlan(USER_ID, p.id, {
      type: "set_prerequisite_status",
      prerequisite_id: "角度",
      status: "active",
    });
    assert.equal(r1.next?.phase, "prerequisite");
    assert.equal(r1.next?.ref, "角度", "probing 下未清除的前置阻塞 next");
    await service.advancePlan(USER_ID, p.id, { type: "task_done", concept_id: "角度" });
    const r2 = await service.advancePlan(USER_ID, p.id, { type: "task_done", concept_id: "角度" });
    assert.equal(r2.next?.phase, "prerequisite");
    assert.equal(r2.next?.ref, "直角三角形", "同名概念已 done → 前置[角度]不再阻塞，落到下一个前置");
  });

  // ------------------------------ 2. 异常路径 ------------------------------

  it("REVIEW 异常-1 备份重命名失败（首选名被目录占用）→ 递增后缀重试，原始损坏内容仍保留", async () => {
    const target = path.join(DATA_DIR, USER_ID, "learning-plan.json");
    await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, ...NO_GRAPH });
    await fse.writeFile(target, "{ broken !!!", "utf-8");
    const FIXED = 1234567890123;
    const realNow = Date.now;
    Date.now = () => FIXED; // 钉死备份时间戳，使首选备份名可预测
    try {
      await fse.ensureDir(`${target}.corrupt-${FIXED}`); // 占据首选名（目录形态，move 无法落位）
      const plan = await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, goal: "新目标", goal_concept: "新" });
      assert.ok(plan.id, "备份失败不阻断服务（空档起步继续建 plan）");
    } finally {
      Date.now = realNow;
    }
    const dir = path.join(DATA_DIR, USER_ID);
    const names = (await fse.readdir(dir)).filter((f) => f.startsWith("learning-plan.json.corrupt-"));
    const preserved: string[] = [];
    for (const n of names) {
      const full = path.join(dir, n);
      if ((await fse.stat(full)).isFile()) preserved.push(n);
    }
    assert.ok(preserved.length >= 1, `换后缀重试后原始损坏内容应保留在 .corrupt-* 文件中，实际: ${names.join(",")}`);
    const content = await fse.readFile(path.join(dir, preserved[0]), "utf-8");
    assert.ok(content.includes("broken"), "旧实现在此场景会静默覆盖丢失用户数据");
  });

  it("REVIEW 异常-2 单条 plan 数据非法（zod 失败）→ 整档备份空档起步，随后可重建", async () => {
    const good = await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, ...NO_GRAPH });
    const target = path.join(DATA_DIR, USER_ID, "learning-plan.json");
    const raw = await fse.readJson(target);
    raw.plans.push({ ...raw.plans[0], id: "bad-plan", status: "bogus" });
    await fse.writeJson(target, raw);
    assert.equal(await service.getPlan(USER_ID, good.id), null, "合法 plan 随整档一起下线（设计行为：整文件粒度备份）");
    const backups = (await fse.readdir(path.join(DATA_DIR, USER_ID))).filter((f) => f.startsWith("learning-plan.json.corrupt-"));
    assert.equal(backups.length, 1);
    const after = await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, goal: "新", goal_concept: "新" });
    assert.ok(after.id);
  });

  it("REVIEW 异常-3 损坏文件后 getPlan→null / listPlans→[] / advancePlan→plan not found，均不 throw 崩溃", async () => {
    await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, ...NO_GRAPH });
    await fse.writeFile(path.join(DATA_DIR, USER_ID, "learning-plan.json"), "{ broken !!!", "utf-8");
    assert.equal(await service.getPlan(USER_ID, "any"), null);
    assert.deepEqual(await service.listPlans(USER_ID), []);
    await assert.rejects(() => service.advancePlan(USER_ID, "any", { type: "start" }), /plan not found/);
  });

  // ------------------------------ 3. 类型安全 ------------------------------

  it("REVIEW 类型-1 失败的 advance 不落盘（structuredClone 隔离 + 异常路径不写盘）", async () => {
    const p = await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, ...NO_GRAPH });
    const target = path.join(DATA_DIR, USER_ID, "learning-plan.json");
    const before = await fse.readFile(target, "utf-8");
    await assert.rejects(
      () => service.advancePlan(USER_ID, p.id, { type: "task_done", concept_id: "不存在" }),
      /concept not found/,
    );
    assert.equal(await fse.readFile(target, "utf-8"), before, "磁盘内容逐字节不变");
  });

  // ------------------------------ 4. 状态转移洞 ------------------------------

  it("REVIEW 状态-1 updatePlan patch.status 受状态机约束（completed 永不可手写、终态不可复活）", async () => {
    const p = await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, ...NO_GRAPH });
    await assert.rejects(() => service.updatePlan(USER_ID, p.id, { status: "completed" }), /illegal status patch/);
    await assert.rejects(() => service.updatePlan(USER_ID, p.id, { status: "paused" }), /illegal status patch/, "probing→paused 非法");
    const started = await service.updatePlan(USER_ID, p.id, { status: "active" }); // probing→active 合法（等价 start）
    assert.equal(started.status, "active");
    const paused = await service.updatePlan(USER_ID, p.id, { status: "paused" }); // active→paused 合法
    assert.equal(paused.status, "paused");
    const noop = await service.updatePlan(USER_ID, p.id, { status: "paused" }); // 同值赋值放行
    assert.equal(noop.status, "paused");
    await service.advancePlan(USER_ID, p.id, { type: "abandon" });
    await assert.rejects(() => service.updatePlan(USER_ID, p.id, { status: "active" }), /illegal status patch/, "abandoned 锁定");
  });

  it("REVIEW 状态-2 终态锁定：completed/abandoned 上推进类 action 全部 throw；updatePlan 仍是内容维护 hatch", async () => {
    const p = await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, ...NO_GRAPH });
    await service.advancePlan(USER_ID, p.id, { type: "abandon" });
    await assert.rejects(() => service.advancePlan(USER_ID, p.id, { type: "task_done", concept_id: "角度" }), /locked/);
    await assert.rejects(() => service.advancePlan(USER_ID, p.id, { type: "skip_concept", concept_id: "角度" }), /locked/);
    await assert.rejects(
      () => service.advancePlan(USER_ID, p.id, { type: "set_prerequisite_status", prerequisite_id: "角度", status: "done" }),
      /locked/,
    );
    await assert.rejects(
      () => service.advancePlan(USER_ID, p.id, { type: "set_application_status", application_id: "app-1", status: "done" }),
      /locked/,
    );
    const touched = await service.updatePlan(USER_ID, p.id, { overview: { purpose: "复盘", status: "pending" } });
    assert.equal(touched.overview.purpose, "复盘", "内容 patch 不受终态锁（维护 hatch，status 另有校验）");
    // completed 终态同样锁定
    const sk = standardSkeleton();
    sk.concepts = [];
    const q = await service.createPlan(USER_ID, { ...sk, goal: "第二主题", goal_concept: "二" });
    await service.advancePlan(USER_ID, q.id, { type: "start" });
    const done = await service.advancePlan(USER_ID, q.id, { type: "set_application_status", application_id: "app-1", status: "done" });
    assert.equal(done.plan.status, "completed");
    await assert.rejects(
      () => service.advancePlan(USER_ID, q.id, { type: "set_application_status", application_id: "app-1", status: "active" }),
      /locked/,
    );
  });

  it("REVIEW 状态-3 paused 交互：暂停中补完剩余工作不触发完成，resume 时补触发自动 completed", async () => {
    const p = await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, ...NO_GRAPH });
    await service.advancePlan(USER_ID, p.id, { type: "start" });
    for (const id of ["角度", "角度", "直角三角形", "直角三角形", "勾股定理", "勾股定理"]) {
      await service.advancePlan(USER_ID, p.id, { type: "task_done", concept_id: id });
    }
    await service.advancePlan(USER_ID, p.id, { type: "pause" });
    const paused = await service.advancePlan(USER_ID, p.id, { type: "set_application_status", application_id: "app-1", status: "done" });
    assert.equal(paused.plan.status, "paused", "paused 上不自动 completed（maybeAutoComplete 仅 active）");
    const resumed = await service.advancePlan(USER_ID, p.id, { type: "resume" });
    assert.equal(resumed.plan.status, "completed", "resume→active 后同一 action 内补触发完成，不会卡在 active+next=null");
    assert.equal(resumed.next, null);
  });

  it("REVIEW 状态-4 自动 completed 后同 goal createPlan → 新 id（completed 也不复用）", async () => {
    const p1 = await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, ...NO_GRAPH });
    await service.advancePlan(USER_ID, p1.id, { type: "start" });
    await service.updatePlan(USER_ID, p1.id, { concepts: [] });
    await service.advancePlan(USER_ID, p1.id, { type: "set_application_status", application_id: "app-1", status: "done" });
    assert.equal((await service.getPlan(USER_ID, p1.id))!.status, "completed");
    const p2 = await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, ...NO_GRAPH });
    assert.notEqual(p2.id, p1.id);
  });

  it("REVIEW 状态-5 createPlan 拒绝终态初始 status（completed/abandoned 只能经状态机到达）", async () => {
    await assert.rejects(() => service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, status: "completed" }), /terminal initial status/);
    await assert.rejects(() => service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, status: "abandoned" }), /terminal initial status/);
  });

  // ------------------------------ 5. 并发 ------------------------------

  it("REVIEW 并发-1 队列前段失败不堵后段（runExclusive tail 吞错，bad advance 后 createPlan 照常）", async () => {
    const bad = service.advancePlan(USER_ID, "nope", { type: "start" });
    const good = service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, ...NO_GRAPH });
    await assert.rejects(bad, /plan not found/);
    const plan = await good;
    assert.ok(plan.id);
    assert.equal((await service.listPlans(USER_ID, { status: [] })).length, 1);
  });

  it("REVIEW 并发-2 混合并发（create/list/advance/update 同 plan）：listPlans 不串行但不 throw，写操作终态一致", async () => {
    const a = await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, ...NO_GRAPH });
    await Promise.all([
      service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, goal: "学习光合作用", goal_concept: "光合作用" }),
      service.listPlans(USER_ID),
      service.listPlans(USER_ID, { status: [] }),
      service.advancePlan(USER_ID, a.id, { type: "start" }),
      service.advancePlan(USER_ID, a.id, { type: "pause" }),
      service.updatePlan(USER_ID, a.id, { overview: { purpose: "并发下更新", status: "pending" } }),
    ]);
    const all = await service.listPlans(USER_ID, { status: [] });
    assert.equal(all.length, 2, "两份 plan 都在");
    const aAfter = await service.getPlan(USER_ID, a.id);
    assert.equal(aAfter!.status, "paused", "start→pause 按入队顺序串行生效");
    assert.equal(aAfter!.overview.purpose, "并发下更新");
  });

  it("REVIEW 并发-3 并发读同时遇损坏：均空档起步不 throw，恰一份备份，随后可重建", async () => {
    await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, ...NO_GRAPH });
    await fse.writeFile(path.join(DATA_DIR, USER_ID, "learning-plan.json"), "{ broken !!!", "utf-8");
    const [g1, g2] = await Promise.all([service.getPlan(USER_ID, "a"), service.getPlan(USER_ID, "b")]);
    assert.equal(g1, null);
    assert.equal(g2, null);
    const dir = path.join(DATA_DIR, USER_ID);
    const backups = (await fse.readdir(dir)).filter((f) => f.startsWith("learning-plan.json.corrupt-"));
    assert.equal(backups.length, 1, "源文件只可能被成功 move 一次，落败方 ENOENT 被吞");
    const p = await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, goal: "新", goal_concept: "新" });
    assert.ok(p.id);
  });

  // ------------------------------ 6. 一致性 ------------------------------

  it("REVIEW 一致-1 同 goal 复用不清零进度：同 id 概念任务态/前置态/应用态保留（避免进度分裂）", async () => {
    const p1 = await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, ...NO_GRAPH });
    await service.advancePlan(USER_ID, p1.id, { type: "start" });
    await service.advancePlan(USER_ID, p1.id, { type: "set_prerequisite_status", prerequisite_id: "角度", status: "done" });
    await service.advancePlan(USER_ID, p1.id, { type: "task_done", concept_id: "角度" });
    await service.advancePlan(USER_ID, p1.id, { type: "set_application_status", application_id: "app-1", status: "active" });
    const p2 = await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, ...NO_GRAPH });
    assert.equal(p2.id, p1.id, "进行中复用同 plan");
    assert.equal(p2.created_at, p1.created_at);
    assert.equal(p2.prerequisites.find((x) => x.id === "角度")!.status, "done", "前置状态保留（问卷已发待答不丢）");
    const 角度 = p2.concepts.find((c) => c.id === "角度")!;
    assert.equal(角度.tasks[0].status, "done", "任务进度保留（旧实现复用即清零）");
    assert.equal(角度.tasks[1].status, "pending");
    assert.equal(角度.status, "pending", "未全完的概念不误置 done");
    assert.equal(p2.concepts.find((c) => c.id === "直角三角形")!.status, "pending", "未动过的概念保持 pending");
    assert.equal(p2.applications[0].status, "active", "应用状态保留");
  });
});

// ---------------------------------------------------------------------------
// LLM 残缺骨架容错（BUG 修复：create/update 反复报错后才成功）
// 线上 trace（t_1787653807220_n7rkb4 等）实锤两种报错循环：
//   1) sanitizeConcepts 在 zod parse 前遍历缺省的 depends_on → "c.depends_on is not iterable"
//   2) concepts[].parent_id 为 required 无 default → zod issues 整坨进 display
// 错误回喂 LLM 改参数重试（LoopBreaker 因 args 变化不拦）→ 用户看到连续 error 后才成功。
// ---------------------------------------------------------------------------

describe("learning-plan-service 残缺骨架容错", () => {
  let service: LearningPlanService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = makeService();
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  /** LLM 真实输出的残缺条目：缺 parent_id / depends_on / tasks（未过 zod 的原始形态） */
  function rawSkeleton(): Pick<CreatePlanOptions, "goal" | "goal_concept" | "overview" | "prerequisites" | "concepts" | "applications"> {
    return {
      goal: "学习光的反射",
      goal_concept: "光的反射",
      overview: { purpose: "理解平面镜成像", status: "pending" },
      prerequisites: [],
      concepts: [
        { id: "光的直线传播", concept: "光的直线传播", is_prerequisite: true },
        { id: "光的反射", concept: "光的反射", depends_on: ["光的直线传播"], is_prerequisite: false },
      ],
      applications: [],
    } as never;
  }

  it("createPlan 条目缺 depends_on → 不 TypeError，降级为空依赖", async () => {
    const plan = await service.createPlan(USER_ID, rawSkeleton());
    assert.equal(plan.concepts.length, 2);
    assert.deepEqual(plan.concepts[0].depends_on, [], "缺省 depends_on 归一为空数组");
    assert.deepEqual(plan.concepts[1].depends_on, ["光的直线传播"]);
  });

  it("createPlan 条目缺 parent_id → 不 zod Required 报错，补 null", async () => {
    const plan = await service.createPlan(USER_ID, rawSkeleton());
    for (const c of plan.concepts) {
      assert.equal(c.parent_id, null, `概念 ${c.id} 缺 parent_id 应补 null`);
    }
  });

  it("updatePlan patch.concepts 同样残缺 → 成功且归一（防环契约：降级不报错）", async () => {
    const created = await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, ...NO_GRAPH });
    const plan = await service.updatePlan(USER_ID, created.id, {
      concepts: [{ id: "新概念", concept: "新概念" }],
    } as never);
    assert.equal(plan.concepts.length, 1);
    assert.deepEqual(plan.concepts[0].depends_on, []);
    assert.equal(plan.concepts[0].parent_id, null);
  });

  it("同 goal 复用合并时直传无 tasks 的残缺条目 → 不 TypeError，概念级进度保留", async () => {
    // 绕过 tools 层归一直调 service：mergeConceptProgress 在复用路径读 fresh 条目的
    // c.tasks.map，缺 tasks 曾会二次 TypeError（与 depends_on 同源的报错循环）。
    // 合并语义：结构以 fresh 为准（无任务即空），概念级 status 沿用旧值。
    const p1 = await service.createPlan(USER_ID, { ...standardSkeleton(), ...NO_GRAPH, ...NO_GRAPH });
    await service.advancePlan(USER_ID, p1.id, { type: "start" });
    await service.advancePlan(USER_ID, p1.id, { type: "skip_concept", concept_id: "角度" });
    const p2 = await service.createPlan(USER_ID, {
      ...standardSkeleton(),
      concepts: [
        { id: "角度", concept: "角度", is_prerequisite: true },
        { id: "勾股定理", concept: "勾股定理", depends_on: ["角度"], is_prerequisite: false },
      ],
    } as never);
    assert.equal(p2.id, p1.id, "同 goal 进行中复用");
    const 角度 = p2.concepts.find((c) => c.id === "角度")!;
    assert.equal(角度.parent_id, null);
    assert.deepEqual(角度.depends_on, []);
    assert.equal(角度.status, "skipped", "概念级进度经合并保留");
    assert.deepEqual(角度.tasks, [], "fresh 无任务时结构以 fresh 为准（不崩即可）");
  });
});

// ---------------------------------------------------------------------------
// X 向外连接 extensions（B 方案）
// ---------------------------------------------------------------------------

function extensionEntry(id: string, relates: string[]): ReturnType<typeof PlanExtensionSchema.parse> {
  return PlanExtensionSchema.parse({
    id,
    title: "结合" + id,
    kind: "combine",
    relates_to: relates,
    outside: ["三角形"],
    why: "外心",
  });
}

function circleSkeleton(): CreatePlanOptions {
  return {
    goal: "学习圆",
    goal_concept: "圆",
    overview: { purpose: "等距点集", status: "pending" },
    prerequisites: [],
    concepts: [
      concept("圆心", [], false),
      concept("圆", ["圆心"], false),
      concept("半径", ["圆心"], false),
    ],
    applications: [
      PlanApplicationSchema.parse({ id: "app-1", title: "实际测量", involves: ["圆"] }),
    ],
    extensions: [extensionEntry("ext-1", ["圆"])],
  };
}

async function driveMainLineDone(svc: LearningPlanService, planId: string): Promise<void> {
  await svc.advancePlan(USER_ID, planId, { type: "start" });
  // 每个概念 2 个任务（intro+quiz）：全部 task_done
  for (const cid of ["圆心", "圆", "半径"]) {
    await svc.advancePlan(USER_ID, planId, { type: "task_done", concept_id: cid });
    await svc.advancePlan(USER_ID, planId, { type: "task_done", concept_id: cid });
  }
  await svc.advancePlan(USER_ID, planId, { type: "set_application_status", application_id: "app-1", status: "done" });
}

describe("learning-plan-service X 向外连接 extensions", () => {
  let service: LearningPlanService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = makeService();
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("X1 createPlan 透传 extensions（字段齐全，status pending）", async () => {
    const plan = await service.createPlan(USER_ID, circleSkeleton());
    assert.equal(plan.extensions.length, 1);
    assert.equal(plan.extensions[0].id, "ext-1");
    assert.equal(plan.extensions[0].kind, "combine");
    assert.deepEqual(plan.extensions[0].outside, ["三角形"]);
    assert.equal(plan.extensions[0].status, "pending");
  });

  it("X2 旧文件无 extensions 键 → getPlan 补空数组（向后兼容）", async () => {
    const raw = {
      _version: 1,
      plans: [{
        _version: 1, id: "plan-1", goal: "学习圆", goal_concept: "圆",
        status: "active", created_at: NOW, updated_at: NOW,
        overview: { purpose: "x", status: "done" },
        prerequisites: [], concepts: [], applications: [],
      }],
    };
    await fse.ensureDir(path.join(DATA_DIR, USER_ID));
    await fse.writeJson(path.join(DATA_DIR, USER_ID, "learning-plan.json"), raw);
    const plan = await service.getPlan(USER_ID, "plan-1");
    assert.deepEqual(plan?.extensions, []);
  });

  it("X3 主线全 done 且 extensions pending → next 为 extension 相（最后一相）", async () => {
    const p = await service.createPlan(USER_ID, circleSkeleton());
    await driveMainLineDone(service, p.id);
    const after = await service.getPlan(USER_ID, p.id);
    assert.equal(after?.status, "active", "extensions pending 应阻塞自动 completed");
    const list = await service.listPlans(USER_ID, { status: [] });
    assert.deepEqual(list[0].next, { phase: "extension", ref: "ext-1" });
  });

  it("X4 extensions 全 done → 自动 completed", async () => {
    const p = await service.createPlan(USER_ID, circleSkeleton());
    await driveMainLineDone(service, p.id);
    await service.advancePlan(USER_ID, p.id, { type: "set_extension_status", extension_id: "ext-1", status: "done" });
    const after = await service.getPlan(USER_ID, p.id);
    assert.equal(after?.status, "completed");
  });

  it("X5 set_extension_status 非法 id → 报错（与 application 对齐）", async () => {
    const p = await service.createPlan(USER_ID, circleSkeleton());
    await assert.rejects(
      () => service.advancePlan(USER_ID, p.id, { type: "set_extension_status", extension_id: "ext-9", status: "done" }),
      /extension not found/,
    );
  });

  it("X6 updatePlan patch extensions → 整体覆盖，relates_to 悬空被过滤", async () => {
    const p = await service.createPlan(USER_ID, circleSkeleton());
    const updated = await service.updatePlan(USER_ID, p.id, {
      extensions: [extensionEntry("ext-2", ["圆", "不存在的概念"])],
    });
    assert.equal(updated.extensions.length, 1);
    assert.deepEqual(updated.extensions[0].relates_to, ["圆"]);
  });

  it("X7 同 goal 复用 → extensions 进度沿用（与 applications 同语义）", async () => {
    const p1 = await service.createPlan(USER_ID, circleSkeleton());
    await service.advancePlan(USER_ID, p1.id, { type: "start" });
    await service.advancePlan(USER_ID, p1.id, { type: "set_extension_status", extension_id: "ext-1", status: "skipped" });
    const p2 = await service.createPlan(USER_ID, circleSkeleton());
    assert.equal(p2.id, p1.id);
    assert.equal(p2.extensions[0].status, "skipped");
  });

  it("X8 detachNodesFromPlans 清 extensions node_id", async () => {
    const skeleton = circleSkeleton();
    skeleton.extensions = [{
      ...extensionEntry("ext-1", ["圆"]),
      node_id: "node-gone",
    }];
    const p = await service.createPlan(USER_ID, skeleton);
    assert.equal(p.extensions[0].node_id, "node-gone");
    const r = await service.detachNodesFromPlans(USER_ID, ["node-gone"]);
    assert.equal(r.clearedCount, 1);
    const after = await service.getPlan(USER_ID, p.id);
    assert.equal(after?.extensions[0].node_id, undefined);
  });
});
