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
  PlanApplicationSchema,
} from "@knowledge-world/shared";
import type { CreatePlanOptions } from "./learning-plan-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-learning-plan-dedup");
const DATA_DIR = path.join(TEST_DIR, "data");
const USER_ID = "default";
const NOW = "2026-09-02T00:00:00.000Z";

function concept(id: string, deps: string[] = []): ReturnType<typeof LearningConceptEntrySchema.parse> {
  return LearningConceptEntrySchema.parse({
    id,
    parent_id: null,
    concept: id,
    depends_on: deps,
    is_prerequisite: false,
    tasks: [{ task_type: "intro", target_concept: id, status: "pending" }],
  });
}
function skel(goal: string, goalConcept: string): CreatePlanOptions {
  return {
    goal,
    goal_concept: goalConcept,
    overview: { purpose: "test", status: "pending" },
    prerequisites: [PlanPrerequisiteSchema.parse({ id: "pre", concept: "pre" })],
    concepts: [concept("c1"), concept("c2")],
    applications: [PlanApplicationSchema.parse({ id: "app-1", title: "app", involves: [] })],
  };
}
function makeService(): LearningPlanService {
  return new LearningPlanService(new MapService(DATA_DIR), {
    nowFn: () => NOW,
    idGen: (() => { let n=0; return () => `plan-${++n}`; })(),
  });
}

describe("duplicate plan dedup — A方案 L1 归一（线上原案回归）", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("C1 线上原案 — 去`学习`前缀应判同", async () => {
    const s = makeService();
    const p1 = await s.createPlan(USER_ID, skel("学习Git与AI Agent协同使用（够用即可，不深入原理）", "Git与AI Agent协同使用（够用即可，不深入原理）"));
    const p2 = await s.createPlan(USER_ID, skel("Git与AI Agent协同使用（够用即可，不深入原理）", "Git与AI Agent协同使用"));
    // 期望：语义相同应复用同 id，plans 1 个
    const all = await s.listPlans(USER_ID, { status: [] });
    // BUG 现状：严格 ===，all.length===2
    // 修复后应：all.length===1 且 p2.id===p1.id
    assert.equal(all.length, 1, `BUG: 去前缀未归一导致重复，实际 ${all.length} 个，p1=${p1.id} p2=${p2.id}`);
    assert.equal(p2.id, p1.id);
  });

  it("C3 去括号修饰语应判同", async () => {
    const s = makeService();
    const p1 = await s.createPlan(USER_ID, skel("Git与AI Agent协同使用（够用即可，不深入原理）", "Git与AI Agent协同使用（够用即可，不深入原理）"));
    const p2 = await s.createPlan(USER_ID, skel("Git与AI Agent协同使用", "Git与AI Agent协同使用"));
    const all = await s.listPlans(USER_ID, { status: [] });
    assert.equal(all.length, 1);
    assert.equal(p2.id, p1.id);
  });

  it("C4 全角半角括号应判同", async () => {
    const s = makeService();
    const p1 = await s.createPlan(USER_ID, skel("Git与AI Agent协同使用（够用即可）", "Git与AI Agent协同使用（够用即可）"));
    const p2 = await s.createPlan(USER_ID, skel("Git与AI Agent协同使用(够用即可)", "Git与AI Agent协同使用(够用即可)"));
    const all = await s.listPlans(USER_ID, { status: [] });
    assert.equal(all.length, 1);
  });

  it("C6 无关主题不误杀 — 不同主题应允许新建", async () => {
    const s = makeService();
    await s.createPlan(USER_ID, skel("学习Git与AI Agent协同使用", "Git与AI Agent协同使用"));
    const p2 = await s.createPlan(USER_ID, skel("学习勾股定理", "勾股定理"));
    const all = await s.listPlans(USER_ID, { status: [] });
    assert.equal(all.length, 2, "无关主题应建2个");
  });

  it("C7 终态不复用 — completed 后同主题应可新建", async () => {
    const s = makeService();
    const p1 = await s.createPlan(USER_ID, skel("学习Git与AI Agent协同使用", "Git与AI Agent协同使用"));
    await s.advancePlan(USER_ID, p1.id, { type: "abandon" });
    const p2 = await s.createPlan(USER_ID, skel("Git与AI Agent协同使用", "Git与AI Agent协同使用"));
    const all = await s.listPlans(USER_ID, { status: [] });
    assert.equal(all.length, 2);
    assert.notEqual(p2.id, p1.id);
  });
});
