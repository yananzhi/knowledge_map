import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  LearningTaskSchema,
  LearningConceptEntrySchema,
  PlanOverviewSchema,
  PlanPrerequisiteSchema,
  PlanApplicationSchema,
  LearningPlanSchema,
  LearningPlansFileSchema,
} from "./learning-plan.js";

function validPlan() {
  return {
    id: "plan-fraction",
    goal: "学习分数",
    goal_concept: "分数",
    status: "active" as const,
    created_at: "2026-08-01T10:00:00.000Z",
    updated_at: "2026-08-01T10:00:00.000Z",
    overview: { purpose: "日常生活中分蛋糕、分物品都要用到分数" },
    prerequisites: [{ id: "p1", concept: "整数除法" }],
    concepts: [
      {
        id: "c1",
        parent_id: null,
        concept: "分数",
        depends_on: ["p1"],
        tasks: [{ task_type: "intro", target_concept: "分数" }],
      },
      {
        id: "c2",
        parent_id: "c1",
        concept: "通分",
        tasks: [{ task_type: "quiz", target_concept: "通分" }],
      },
    ],
    applications: [{ id: "a1", title: "分蛋糕", involves: ["分数", "通分"] }],
  };
}

describe("LearningTaskSchema", () => {
  it("默认 status=pending；node_id 可选", () => {
    const t = LearningTaskSchema.parse({ task_type: "intro", target_concept: "分数" });
    assert.equal(t.status, "pending");
    assert.equal(t.node_id, undefined);
  });

  it("非法 task_type 被拒绝", () => {
    assert.throws(() => LearningTaskSchema.parse({ task_type: "video", target_concept: "x" }));
  });
});

describe("LearningConceptEntrySchema", () => {
  it("默认值：unknown/pending/空 depends_on/空 tasks；parent_id 缺省补 null（LLM 骨架常漏传）", () => {
    const c = LearningConceptEntrySchema.parse({ id: "c1", parent_id: null, concept: "分数" });
    assert.equal(c.mastery, "unknown");
    assert.equal(c.is_prerequisite, false);
    assert.deepEqual(c.depends_on, []);
    assert.equal(c.status, "pending");
    assert.deepEqual(c.tasks, []);
    const noParent = LearningConceptEntrySchema.parse({ id: "c1", concept: "分数" });
    assert.equal(noParent.parent_id, null);
  });

  it("必要字段缺失被拒绝", () => {
    assert.throws(() => LearningConceptEntrySchema.parse({ id: "c1", parent_id: null })); // concept 缺
  });
});

describe("PlanOverviewSchema", () => {
  it("purpose 必填", () => {
    assert.throws(() => PlanOverviewSchema.parse({}));
    const o = PlanOverviewSchema.parse({ purpose: "x" });
    assert.equal(o.status, "pending");
  });
});

describe("PlanPrerequisiteSchema", () => {
  it("默认 status=pending、probe_type=chat、ref=null", () => {
    const p = PlanPrerequisiteSchema.parse({ id: "p1", concept: "整数除法" });
    assert.equal(p.status, "pending");
    assert.equal(p.probe_type, "chat");
    assert.equal(p.ref, null);
  });

  it("跨 plan ref 保留", () => {
    const p = PlanPrerequisiteSchema.parse({
      id: "p1", concept: "直角三角形", ref: { plan_id: "plan-geometry", concept: "直角三角形" },
    });
    assert.equal(p.ref?.plan_id, "plan-geometry");
  });

  it("非法 probe_type 被拒绝", () => {
    assert.throws(() => PlanPrerequisiteSchema.parse({ id: "p1", concept: "x", probe_type: "quiz" }));
  });
});

describe("PlanApplicationSchema", () => {
  it("默认值：空 involves、pending", () => {
    const a = PlanApplicationSchema.parse({ id: "a1", title: "分蛋糕" });
    assert.deepEqual(a.involves, []);
    assert.equal(a.status, "pending");
    assert.equal(a.node_id, undefined);
  });
});

describe("LearningPlanSchema（固定 5 阶段模板）", () => {
  it("解析完整合法 plan：5 阶段字段齐全", () => {
    const plan = LearningPlanSchema.parse(validPlan());
    assert.equal(plan._version, 1);
    assert.equal(plan.overview.purpose, "日常生活中分蛋糕、分物品都要用到分数");
    assert.equal(plan.prerequisites.length, 1);
    assert.equal(plan.concepts.length, 2);
    assert.equal(plan.applications.length, 1);
    // DAG：c2.parent_id=c1，c1.depends_on=["p1"]
    assert.equal(plan.concepts[1].parent_id, "c1");
    assert.deepEqual(plan.concepts[0].depends_on, ["p1"]);
    assert.equal(plan.concepts[0].tasks[0].task_type, "intro");
  });

  it("缺的阶段用默认空数组（小 plan 不硬塞）", () => {
    const plan = LearningPlanSchema.parse({
      id: "plan-mini",
      goal: "勾股定理",
      goal_concept: "勾股定理",
      status: "active",
      created_at: "2026-08-01T10:00:00.000Z",
      updated_at: "2026-08-01T10:00:00.000Z",
    });
    assert.equal(plan.overview.purpose, "");
    assert.deepEqual(plan.prerequisites, []);
    assert.deepEqual(plan.concepts, []);
    assert.deepEqual(plan.applications, []);
  });

  it("必填字段缺失被拒绝", () => {
    assert.throws(() => LearningPlanSchema.parse({
      id: "x", goal: "g", created_at: "2026-08-01T10:00:00.000Z", // 缺 goal_concept/status/updated_at
    }));
  });

  it("非法 status 被拒绝", () => {
    assert.throws(() => LearningPlanSchema.parse({
      ...validPlan(), status: "archived",
    }));
  });
});

describe("LearningPlansFileSchema（单文件多 plan）", () => {
  it("plans 默认空数组", () => {
    const file = LearningPlansFileSchema.parse({});
    assert.equal(file._version, 1);
    assert.deepEqual(file.plans, []);
  });

  it("多 plan 并存", () => {
    const file = LearningPlansFileSchema.parse({
      _version: 1,
      plans: [
        validPlan(),
        { ...validPlan(), id: "plan-math", goal: "初中数学", status: "paused" },
      ],
    });
    assert.equal(file.plans.length, 2);
    assert.equal(file.plans[1].goal, "初中数学");
  });

  it("plan 缺失必填字段时文件解析失败", () => {
    assert.throws(() => LearningPlansFileSchema.parse({
      plans: [{ id: "broken" }],
    }));
  });
});