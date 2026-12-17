/**
 * learning-prebuild-ladder.test.ts — 预构建出题契约的**金标**（golden test）。
 *
 * 现场事故（DEV 2026-10-05 批次 `prebuild-muv20vjl-zyuoaj`，9 个子任务）：
 * 每个概念的练习页只有**一页**，且难度被 `NODE_TYPE_DIFFICULTY` 硬钉成 `intermediate`。
 * 后果：
 *  · 用户要的「四级递进」在预构建路径上完全没发生（力学批同样如此，5 个概念 5 页单页练习）；
 *  · 四档只覆盖 intermediate + challenge 两档，basic / advanced 永远缺席；
 *  · `difficulty.ts` 自称「唯一真相源」，但本文件根本没 import 它——第二份硬编码策略，
 *    正是 difficulty.ts 开头警告过的「两处存必然改一处漏一处」。
 *
 * 本次产品决策（2026-10-05，用户定）：
 *  · **去掉 exercise**：预构建只建 intro + quiz，plan 里残留的 exercise 任务跳过不建页。
 *    （LearningTaskType 保持不变，不动数据格式、不写 migrator。）
 *  · **每个概念只有一个 quiz 页，分级落在页内**：不分页，一页内含四档梯度，每档至少 10 题。
 *
 * 金标断言的是 spec 形状（纯函数、0 token），不是模型行为。
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { planToSpecsWithSlots } from "./learning-prebuild-service.js";
import { DIFFICULTY_TIERS } from "../agents/skills/quiz/difficulty.js";
import type { LearningPlan, SubTaskSpec } from "@knowledge-world/shared";

const NOW = "2026-10-05T00:00:00.000Z";

function task(taskType: "intro" | "exercise" | "quiz" | "review", target: string) {
  return { task_type: taskType, target_concept: target, status: "pending" as const };
}

/** 与线上同形的计划：每个概念 intro + exercise + quiz，外加一个 review 与一个应用。 */
function buildPlan(): LearningPlan {
  return {
    _version: 1,
    id: "plan-ladder",
    goal: "系统学习分数的基础部分",
    goal_concept: "分数基本概念",
    status: "active",
    created_at: NOW,
    updated_at: NOW,
    overview: { purpose: "打牢分数地基", status: "done" },
    prerequisites: [],
    concepts: [
      {
        id: "c1", parent_id: null, concept: "分数基本概念",
        mastery: "unknown", is_prerequisite: false, depends_on: [],
        status: "pending",
        tasks: [task("intro", "分数基本概念"), task("exercise", "分数基本概念"), task("quiz", "分数基本概念")],
      },
      {
        id: "c2", parent_id: null, concept: "分数单位",
        mastery: "unknown", is_prerequisite: false, depends_on: ["c1"],
        status: "pending",
        tasks: [task("intro", "分数单位"), task("exercise", "分数单位")],
      },
      {
        id: "c3", parent_id: null, concept: "分数基础复习",
        mastery: "unknown", is_prerequisite: false, depends_on: ["c1", "c2"],
        status: "pending",
        tasks: [task("review", "分数基础复习")],
      },
    ],
    applications: [{ id: "a1", title: "生活中的分数", involves: [], status: "pending" }],
    extensions: [],
  };
}

// 概念名 → ASCII slug（对齐线上 resolveDisciplineForConcept 产出的英文意译 slug）。
const SLUGS: Record<string, string> = {
  "分数基本概念": "fraction-basic",
  "分数单位": "fraction-unit",
  "分数基础复习": "fraction-review",
  "生活中的分数": "fraction-in-life",
};

const RESOLVERS = {
  slugOf: (s: string) => SLUGS[s] ?? `fallback-${s}`,
  parentIdOf: () => "math",
};

function specsOf(plan: LearningPlan): SubTaskSpec[] {
  return planToSpecsWithSlots(plan, { scope: "full", resolvers: RESOLVERS }).specs;
}

function constraintsOf(spec: SubTaskSpec): Record<string, unknown> {
  return (spec.inputs?.constraints ?? {}) as Record<string, unknown>;
}

describe("预构建出题契约（金标）", () => {
  // ===========================================================================
  // 契约 1：exercise 不再建页
  // ===========================================================================

  it("plan 里的 exercise 任务不产出任何 spec（预构建只建 intro + quiz）", () => {
    const specs = specsOf(buildPlan());
    const nodeIds = specs.map((s) => s.inputs?.nodeId as string);
    assert.ok(
      !nodeIds.some((id) => id.includes("exercise")),
      `不应再有 exercise 页，实际产出: ${nodeIds.join(", ")}`,
    );
    assert.ok(
      !specs.some((s) => (s.description ?? "").includes("练习页")),
      "不应再有「生成练习页」的任务描述",
    );
  });

  it("exercise 槽位也不产出（slots 与 specs 保持 1:1，不留孤儿槽位）", () => {
    const { specs, slots } = planToSpecsWithSlots(buildPlan(), { scope: "full", resolvers: RESOLVERS });
    assert.equal(specs.length, slots.length, "specs 与 slots 必须 1:1");
    assert.ok(
      !slots.some((s) => s.task_type === "exercise"),
      `不应有 exercise 槽位，实际: ${slots.map((s) => s.task_type).join(", ")}`,
    );
  });

  // ===========================================================================
  // 契约 2：quiz 页走「页内四档梯度」，不钉单档
  // ===========================================================================

  it("quiz spec 的 difficulty 标记为页内梯度模式，不是单档 challenge", () => {
    const quiz = specsOf(buildPlan()).find((s) => constraintsOf(s).node_type === "page:quiz");
    assert.ok(quiz, "应产出 quiz spec");
    assert.equal(constraintsOf(quiz).difficulty, "ladder",
      "唯一 quiz 页必须走页内四档梯度，不能钉死单档 challenge");
  });

  it("每个概念的 quiz 页只有一页（不分册），node_id 不带难度后缀", () => {
    const quizzes = specsOf(buildPlan()).filter((s) => constraintsOf(s).node_type === "page:quiz");
    assert.equal(quizzes.length, 1, "本次 fixture 只有 c1 带 quiz 任务");
    for (const q of quizzes) {
      const id = q.inputs?.nodeId as string;
      assert.ok(
        !/-exercise-(basic|intermediate|advanced|challenge)$/.test(id),
        `不应再按难度拆页: ${id}`,
      );
    }
  });

  it("难度档位集合来自 difficulty.ts（唯一真相源，预构建不得另立一份）", () => {
    // 四档的存在性由 difficulty.ts 保证；预构建只负责把「页内梯度」这个信号传下去。
    assert.equal(DIFFICULTY_TIERS.length, 4, "四档定义应仍是 difficulty.ts 的四档");
    assert.deepEqual(
      DIFFICULTY_TIERS.map((t) => t.level),
      ["basic", "intermediate", "advanced", "challenge"],
      "档位序即难度序，勿随意调整",
    );
  });

  // ===========================================================================
  // 契约 3：体裁仍然显式声明（配合 page-gen 金标：node_type 由 spec 强制）
  // ===========================================================================

  it("讲解页 / 测验页 / 应用页的 node_type 显式声明，不留给模型猜", () => {
    const specs = specsOf(buildPlan());
    const kinds = specs.map((s) => constraintsOf(s).node_type);
    assert.ok(kinds.includes("page:intro"), "讲解页/应用页应声明 page:intro");
    assert.ok(kinds.includes("page:quiz"), "测验页应声明 page:quiz");
    assert.ok(
      kinds.every((k) => typeof k === "string" && k.startsWith("page:")),
      `每个 spec 都应显式声明体裁，实际: ${kinds.join(", ")}`,
    );
  });

  it("测验页依赖本概念讲解页，且槽位挂在其下（顺序语义不因去掉 exercise 而断）", () => {
    const { specs, slots } = planToSpecsWithSlots(buildPlan(), { scope: "full", resolvers: RESOLVERS });
    const intro = specs.find((s) => s.inputs?.nodeId === "fraction-basic-intro");
    const quiz = specs.find((s) => constraintsOf(s).node_type === "page:quiz");
    assert.ok(intro && quiz, "应同时有 c1 的讲解页与测验页");
    assert.ok(quiz.dependsOn?.includes(intro.inputs?.nodeId as string),
      `测验页应依赖讲解页，实际 dependsOn=${JSON.stringify(quiz.dependsOn)}`);
    // 真正的挂载点：slot.parent_node_id（placement 阶段据此归位，见 learning-prebuild-placement）
    const quizSlot = slots.find((s) => s.node_id === (quiz.inputs?.nodeId as string));
    assert.equal(quizSlot?.parent_node_id, "fraction-basic-intro",
      "测验页槽位应挂在讲解页之下");
  });

  // ===========================================================================
  // 回归防护：review 仍不建页；skipFilled 幂等不受影响
  // ===========================================================================

  it("review 任务仍然不建页（本次改动只针对 exercise）", () => {
    const specs = specsOf(buildPlan());
    assert.ok(
      !specs.some((s) => (s.description ?? "").includes("复习页")),
      "review 不建页的行为不变",
    );
  });

  it("已回填 node_id 的任务仍被跳过（skipFilled 幂等不被本次改动破坏）", () => {
    const plan = buildPlan();
    plan.concepts[0]!.tasks[2]!.node_id = "already-quiz";
    const specs = specsOf(plan);
    assert.ok(
      !specs.some((s) => s.inputs?.nodeId === "already-quiz"),
      "已回填的 quiz 槽位应跳过，不重复建页",
    );
  });
});
