import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { LearningPlanSchema, NODE_ID_RE } from "@knowledge-world/shared";
import { buildContainerOrder } from "./plan-links.js";
import { containerLabel, deriveContainerId, rewritePlanLinks } from "./plan-import.js";

/**
 * 计划导入纯函数正交用例 U21–U29（子任务 1）。
 * 用例矩阵见 plan/tmp/2026-09-26-plan-import-backend-orthogonal.md §3.3。
 */

const NOW = "2026-09-26T00:00:00.000Z";

interface ConceptSpec {
  id: string;
  parent_id?: string | null;
  node_id?: string;
  tasks?: Array<{ task_type: "intro" | "exercise" | "quiz" | "review" | "application"; node_id?: string }>;
}

function makePlan(o: {
  goal?: string;
  goal_concept?: string;
  id?: string;
  prerequisites?: Array<{ id: string; node_id?: string }>;
  concepts?: ConceptSpec[];
  applications?: Array<{ id: string; node_id?: string }>;
  extensions?: Array<{ id: string; node_id?: string }>;
} = {}) {
  return LearningPlanSchema.parse({
    id: o.id ?? "plan-1",
    goal: o.goal ?? "学习勾股定理",
    goal_concept: o.goal_concept ?? "勾股定理",
    status: "active",
    created_at: NOW,
    updated_at: NOW,
    prerequisites: (o.prerequisites ?? []).map((p) => ({
      id: p.id, concept: p.id,
      ...(p.node_id !== undefined ? { node_id: p.node_id } : {}),
    })),
    concepts: (o.concepts ?? []).map((c) => ({
      id: c.id, parent_id: c.parent_id ?? null, concept: c.id,
      ...(c.node_id !== undefined ? { node_id: c.node_id } : {}),
      tasks: (c.tasks ?? []).map((t) => ({
        task_type: t.task_type, target_concept: c.id,
        ...(t.node_id !== undefined ? { node_id: t.node_id } : {}),
      })),
    })),
    applications: (o.applications ?? []).map((a) => ({
      id: a.id, title: a.id,
      ...(a.node_id !== undefined ? { node_id: a.node_id } : {}),
    })),
    extensions: (o.extensions ?? []).map((e) => ({
      id: e.id, title: e.id, kind: "variant" as const, why: "why",
      ...(e.node_id !== undefined ? { node_id: e.node_id } : {}),
    })),
  });
}

describe("buildContainerOrder（U21–U23）", () => {
  it("U21 计划顺序 = 前置 → 概念 DFS → 概念任务 → 应用 → 向外连接，且过滤掉不在包内的", () => {
    const plan = makePlan({
      prerequisites: [{ id: "pre", node_id: "n-pre" }, { id: "pre-gone", node_id: "n-gone" }],
      concepts: [
        { id: "c1", node_id: "n-c1", tasks: [{ task_type: "intro", node_id: "n-t1" }] },
        { id: "c2", node_id: "n-c2" },
      ],
      applications: [{ id: "a1", node_id: "n-app" }],
      extensions: [{ id: "e1", node_id: "n-ext" }],
    });
    const available = new Set(["n-pre", "n-c1", "n-t1", "n-c2", "n-app", "n-ext"]);

    assert.deepEqual(buildContainerOrder(plan, available), [
      "n-pre", "n-c1", "n-c2", "n-t1", "n-app", "n-ext",
    ]);
  });

  it("U22 包内存在但计划没链接到的节点（多余目录）追加末尾，不丢", () => {
    const plan = makePlan({ concepts: [{ id: "c1", node_id: "n-c1" }] });
    const available = new Set(["n-c1", "n-extra-b", "n-extra-a"]);

    assert.deepEqual(buildContainerOrder(plan, available), ["n-c1", "n-extra-b", "n-extra-a"]);
  });

  it("U23 成环/重复 id 的概念不丢不循环（复用 orderConceptsDfs 语义）", () => {
    const plan = makePlan({
      concepts: [
        { id: "c1", node_id: "n-1" },
        { id: "c1", node_id: "n-dup" },
        { id: "a", parent_id: "b", node_id: "n-a" },
        { id: "b", parent_id: "a", node_id: "n-b" },
      ],
    });
    const available = new Set(["n-1", "n-dup", "n-a", "n-b"]);
    const order = buildContainerOrder(plan, available);

    // 计划侧：重复 id 只留首个（n-1），成环两个都保留；包内多余的 n-dup 走"多余目录"补末尾
    assert.equal(order.length, 4, "包内节点一个都不能丢");
    assert.equal(order[0], "n-1");
    assert.deepEqual(order.slice(1, 3).sort(), ["n-a", "n-b"]);
    assert.equal(order[3], "n-dup");
  });

  it("U23b 空 available → 空顺序（空包不炸）", () => {
    assert.deepEqual(buildContainerOrder(makePlan({ concepts: [{ id: "c1", node_id: "n-1" }] }), new Set()), []);
  });
});

describe("deriveContainerId（U24–U26）", () => {
  it("U24 英文概念名派生语义 id", () => {
    assert.equal(deriveContainerId("Pythagorean Theorem", "plan-1", new Set()), "pythagorean-theorem");
  });

  it("U25 中文/emoji 概念名回退 plan-{编号前8}，且过 NODE_ID_RE", () => {
    const id = deriveContainerId("勾股定理", "abcdef123456", new Set());
    assert.equal(id, "plan-abcdef12");
    assert.ok(NODE_ID_RE.test(id), `${id} 应满足 NODE_ID_RE`);
  });

  it("U25b 编号数字开头也要派生合法 id", () => {
    const id = deriveContainerId("勾股定理", "12345678", new Set());
    assert.ok(NODE_ID_RE.test(id), `${id} 应满足 NODE_ID_RE`);
  });

  it("U26 冲突加后缀且仍合法", () => {
    const existing = new Set(["pythagorean-theorem", "pythagorean-theorem-n2"]);
    const id = deriveContainerId("Pythagorean Theorem", "plan-1", existing);
    assert.equal(id, "pythagorean-theorem-n3");
    assert.ok(NODE_ID_RE.test(id));
  });

  it("U26b 回退路径同样处理冲突", () => {
    const existing = new Set(["plan-abcdef12"]);
    const id = deriveContainerId("勾股定理", "abcdef123456", existing);
    assert.equal(id, "plan-abcdef12-n2");
  });

  it("U26c 空 goal_concept → 回退 plan-{前8}，不抛且合法（导入不因名字空而失败）", () => {
    const id = deriveContainerId("", "abcdef123456", new Set());
    assert.equal(id, "plan-abcdef12");
    assert.ok(NODE_ID_RE.test(id));
  });
});

describe("rewritePlanLinks（U27–U29）", () => {
  it("U27 5 处链接全部包内 → 全部改写，deadLinks=0", () => {
    const plan = makePlan({
      prerequisites: [{ id: "pre", node_id: "old-pre" }],
      concepts: [{ id: "c1", node_id: "old-c1", tasks: [{ task_type: "intro", node_id: "old-t1" }] }],
      applications: [{ id: "a1", node_id: "old-app" }],
      extensions: [{ id: "e1", node_id: "old-ext" }],
    });
    const idMap = new Map([
      ["old-pre", "new-pre"], ["old-c1", "new-c1"], ["old-t1", "new-t1"],
      ["old-app", "new-app"], ["old-ext", "new-ext"],
    ]);

    const { plan: rewritten, deadLinks } = rewritePlanLinks(plan, idMap);

    assert.equal(deadLinks, 0);
    assert.equal(rewritten.prerequisites[0]!.node_id, "new-pre");
    assert.equal(rewritten.concepts[0]!.node_id, "new-c1");
    assert.equal(rewritten.concepts[0]!.tasks[0]!.node_id, "new-t1");
    assert.equal(rewritten.applications[0]!.node_id, "new-app");
    assert.equal(rewritten.extensions[0]!.node_id, "new-ext");
  });

  it("U28 混合包外 → 包外项置 undefined 并计数，包内项照常改写", () => {
    const plan = makePlan({
      prerequisites: [{ id: "pre", node_id: "old-pre" }, { id: "pre-out", node_id: "outside" }],
      concepts: [{ id: "c1", node_id: "old-c1", tasks: [{ task_type: "intro", node_id: "outside-2" }] }],
      applications: [{ id: "a1", node_id: "old-app" }],
    });
    const idMap = new Map([["old-pre", "new-pre"], ["old-c1", "new-c1"], ["old-app", "new-app"]]);

    const { plan: rewritten, deadLinks } = rewritePlanLinks(plan, idMap);

    assert.equal(deadLinks, 2);
    assert.equal(rewritten.prerequisites[1]!.node_id, undefined);
    assert.equal(rewritten.concepts[0]!.tasks[0]!.node_id, undefined);
    assert.equal(rewritten.prerequisites[0]!.node_id, "new-pre");
    assert.equal(rewritten.applications[0]!.node_id, "new-app");
  });

  it("U28b 原本就没有 node_id 的条目不算 dead（没有链接可失）", () => {
    const plan = makePlan({ concepts: [{ id: "c1" }, { id: "c2", node_id: "old" }] });
    const { deadLinks } = rewritePlanLinks(plan, new Map());
    assert.equal(deadLinks, 1);
  });

  it("U29 idMap 为空（纯计划包）→ 全部链接置 undefined", () => {
    const plan = makePlan({
      prerequisites: [{ id: "pre", node_id: "o1" }],
      concepts: [{ id: "c1", node_id: "o2", tasks: [{ task_type: "intro", node_id: "o3" }] }],
      applications: [{ id: "a1", node_id: "o4" }],
      extensions: [{ id: "e1", node_id: "o5" }],
    });

    const { plan: rewritten, deadLinks } = rewritePlanLinks(plan, new Map());

    assert.equal(deadLinks, 5);
    assert.equal(rewritten.prerequisites[0]!.node_id, undefined);
    assert.equal(rewritten.concepts[0]!.node_id, undefined);
    assert.equal(rewritten.concepts[0]!.tasks[0]!.node_id, undefined);
    assert.equal(rewritten.applications[0]!.node_id, undefined);
    assert.equal(rewritten.extensions[0]!.node_id, undefined);
  });

  it("U29b 不改动传入的计划对象（纯函数）", () => {
    const plan = makePlan({ concepts: [{ id: "c1", node_id: "old" }] });
    rewritePlanLinks(plan, new Map([["old", "new"]]));
    assert.equal(plan.concepts[0]!.node_id, "old", "入参不得被改写");
  });
});

describe("containerLabel（T4 口径）", () => {
  it("用 goal_concept 作标题", () => {
    assert.equal(containerLabel({ goal_concept: "勾股定理", goal: "学习勾股定理" }), "勾股定理");
  });

  it("超长截断到 30 字 + 省略号", () => {
    const long = "一".repeat(50);
    const label = containerLabel({ goal_concept: long, goal: "g" });
    assert.equal(label.length, 31);
    assert.ok(label.endsWith("…"));
  });

  it("goal_concept 为空回落到 goal", () => {
    assert.equal(containerLabel({ goal_concept: "", goal: "学习勾股定理" }), "学习勾股定理");
  });

  it("两者皆空给固定占位（导入不因名字空而失败）", () => {
    assert.equal(containerLabel({ goal_concept: "  ", goal: "" }), "学习计划");
  });
});
