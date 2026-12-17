/**
 * v5-prebuild-slots.test.ts — V5a 纯函数验证（0 token）。
 *
 * 覆盖设计报告 §6.2：planToSpecsWithSlots 在固定 fixture 计划上的输出契约——
 * spec 数量/跳过规则、node_type 映射、dependsOn 边、math2 风格去重、
 * htmlFilename/acceptanceCriteria 形状、slots 1:1、skipFilled 幂等。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { planToSpecsWithSlots } from "./learning-prebuild-service.js";
import { NODE_ID_RE } from "@knowledge-world/shared";
import type { LearningPlan, SubTaskSpec } from "@knowledge-world/shared";

const NOW = "2026-09-09T00:00:00.000Z";

function task(taskType: "intro" | "exercise" | "quiz" | "review", target: string) {
  return { task_type: taskType, target_concept: target, status: "pending" as const };
}

/** 设计报告 §6.2 的 fixture 计划（含故意重名概念 c3，练 uniqueNodeId 去重）。 */
export function buildV5FixturePlan(): LearningPlan {
  return {
    _version: 1,
    id: "plan-v5",
    goal: "学勾股定理",
    goal_concept: "勾股定理",
    status: "active",
    created_at: NOW,
    updated_at: NOW,
    overview: { purpose: "掌握勾股定理", status: "done" },
    prerequisites: [],
    concepts: [
      {
        id: "c1", parent_id: null, concept: "直角三角形",
        mastery: "unknown", is_prerequisite: false, depends_on: [],
        status: "pending",
        tasks: [task("intro", "直角三角形"), task("exercise", "直角三角形"), task("quiz", "直角三角形")],
      },
      {
        id: "c2", parent_id: null, concept: "勾股定理",
        mastery: "unknown", is_prerequisite: false, depends_on: ["c1"],
        status: "pending",
        tasks: [task("intro", "勾股定理"), task("exercise", "勾股定理")],
      },
      {
        id: "c3", parent_id: null, concept: "勾股定理应用",
        mastery: "unknown", is_prerequisite: false, depends_on: ["c2"],
        status: "pending",
        // review 型应被跳过；intro 与 c2 同 slug，练去重
        tasks: [task("intro", "勾股定理应用"), task("review", "勾股定理应用")],
      },
    ],
    applications: [
      { id: "a1", title: "测量旗杆高度", involves: ["勾股定理"], status: "pending" },
    ],
    extensions: [
      {
        id: "e1", title: "勾股数", kind: "realworld",
        relates_to: ["c2"], outside: [], why: "勾股定理的整数解", status: "pending",
      },
    ],
  };
}

const SLUGS: Record<string, string> = {
  "直角三角形": "right-triangle",
  "勾股定理": "pythagorean",
  "勾股定理应用": "pythagorean",
  "测量旗杆高度": "flagpole",
  "勾股数": "triples",
};

function runFull(plan: LearningPlan) {
  return planToSpecsWithSlots(plan, {
    scope: "full",
    resolvers: {
      slugOf: (name: string) => SLUGS[name] ?? name,
      parentIdOf: () => "math",
    },
    skipFilled: true,
  });
}

/** description → spec（node_type / difficulty 两组断言共用）。 */
function byDescription(specs: SubTaskSpec[]): Map<string, SubTaskSpec> {
  return new Map(specs.map((s) => [s.description, s]));
}

describe("V5a planToSpecsWithSlots 输出契约", () => {
  it("spec 数==6（review 与 exercise 均跳过；probe 结构上无映射天然除外）", () => {
    const { specs } = runFull(buildV5FixturePlan());
    assert.equal(specs.length, 6);
  });

  it("node_type 逐 kind 映射正确（exercise 不再建页）", () => {
    const { specs } = runFull(buildV5FixturePlan());
    const byDesc = byDescription(specs);
    const nodeTypeOf = (d: string) =>
      (byDesc.get(d)?.inputs.constraints as Record<string, unknown> | undefined)?.node_type;
    assert.equal(nodeTypeOf("为概念「直角三角形」生成讲解页"), "page:intro");
    assert.equal(nodeTypeOf("为概念「直角三角形」生成测验页"), "page:quiz");
    assert.equal(nodeTypeOf("为综合应用「测量旗杆高度」生成应用页"), "page:intro");
    assert.equal(nodeTypeOf("为结合点「勾股数」生成扩展页"), "page:intro");
    // 2026-10-05 产品决策：预构建不再建练习页
    assert.equal(byDesc.get("为概念「直角三角形」生成练习页"), undefined, "练习页不应再建");
    assert.equal(byDesc.get("为概念「勾股定理」生成练习页"), undefined, "练习页不应再建");
  });

  it("D1: 测验页 difficulty=页内四档梯度（ladder），非题页不带", () => {
    const { specs } = runFull(buildV5FixturePlan());
    const difficultyOf = (d: string) =>
      (byDescription(specs).get(d)?.inputs.constraints as Record<string, unknown> | undefined)?.difficulty;
    // 题页必须显式给难度信号，否则 page-gen 只能猜，猜出来就是最简单那档
    assert.equal(difficultyOf("为概念「直角三角形」生成测验页"), "ladder");
    // 非题页不分难度
    assert.equal(difficultyOf("为概念「直角三角形」生成讲解页"), undefined);
    assert.equal(difficultyOf("为综合应用「测量旗杆高度」生成应用页"), undefined);
    assert.equal(difficultyOf("为结合点「勾股数」生成扩展页"), undefined);
  });

  it("dependsOn 边正确（一页一任务拓扑）", () => {
    const { specs } = runFull(buildV5FixturePlan());
    const byNode = new Map(specs.map((s) => [s.inputs.nodeId, s]));
    // c2-intro 依赖 c1-intro
    assert.deepEqual(byNode.get("pythagorean-intro")?.dependsOn, ["right-triangle-intro"]);
    // quiz 依赖本概念 intro
    assert.deepEqual(byNode.get("right-triangle-quiz")?.dependsOn, ["right-triangle-intro"]);
    // application 依赖全部 intro；extension 依赖 relates_to 的 intro
    const appDeps = byNode.get("flagpole-application")?.dependsOn ?? [];
    assert.ok(appDeps.includes("right-triangle-intro") && appDeps.includes("pythagorean-intro"));
    assert.deepEqual(byNode.get("triples-extension")?.dependsOn, ["pythagorean-intro"]);
  });

  it("nodeId 唯一合法，重名去重用 math2 风格（禁 -2）", () => {
    const { specs } = runFull(buildV5FixturePlan());
    const ids = specs.map((s) => s.inputs.nodeId ?? "");
    assert.equal(new Set(ids).size, ids.length);
    for (const id of ids) {
      assert.match(id, NODE_ID_RE, `nodeId 非法: ${id}`);
      assert.ok(!/-\d+$/.test(id), `禁 -2 风格后缀: ${id}`);
    }
    // c3-intro 与 c2-intro 同 slug → 缀数字去重
    assert.ok(ids.includes("pythagorean-intro2"), `应含去重 id，实际: ${ids.join(",")}`);
  });

  it("htmlFilename/acceptanceCriteria 形状", () => {
    const { specs } = runFull(buildV5FixturePlan());
    for (const s of specs) {
      assert.equal(s.inputs.htmlFilename, `${s.inputs.nodeId}.html`);
      assert.deepEqual(s.acceptanceCriteria, ["节点已创建", "HTML 文件已生成"]);
      assert.equal(s.type, "page-gen");
    }
  });

  it("slots 与 specs 1:1 且 node_id 对应", () => {
    const { specs, slots } = runFull(buildV5FixturePlan());
    assert.equal(slots.length, specs.length);
    for (let i = 0; i < specs.length; i++) {
      assert.equal(slots[i].node_id, specs[i].inputs.nodeId);
    }
  });

  it("skipFilled 幂等：全回填后二次调用产出 0 spec", () => {
    const plan = buildV5FixturePlan();
    const { slots } = runFull(plan);
    // 模拟回填：按 slots 把 node_id 写回 plan
    for (const slot of slots) {
      if (slot.kind === "concept-task") {
        const c = plan.concepts.find((x) => x.id === slot.concept_id);
        const t = c?.tasks[slot.task_index ?? -1];
        if (t) t.node_id = slot.node_id;
        if (t?.task_type === "intro" && c && !c.node_id) c.node_id = slot.node_id;
      } else if (slot.kind === "application") {
        const a = plan.applications.find((x) => x.id === slot.application_id);
        if (a) a.node_id = slot.node_id;
      } else {
        const e = plan.extensions.find((x) => x.id === slot.extension_id);
        if (e) e.node_id = slot.node_id;
      }
    }
    const second = runFull(plan);
    assert.equal(second.specs.length, 0);
  });
});
