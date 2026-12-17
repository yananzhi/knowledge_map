import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { LearningPlanSchema } from "@knowledge-world/shared";
import { collectPlanLinks, orderConceptsDfs } from "./plan-links.js";

/**
 * 计划链接收集正交用例 S01–S08（子任务 2）。
 * 维度：链接来源（5 处）× 空值形态 × 重复 × 概念结构（树/orphan/成环/重复 id）。
 * 用例矩阵见 plan/tmp/2026-09-25-export-backend-orthogonal.md §3.1。
 */

const NOW = "2026-09-25T00:00:00.000Z";

interface ConceptSpec {
  id: string;
  parent_id?: string | null;
  node_id?: string;
  tasks?: Array<{ task_type: "intro" | "exercise" | "quiz" | "review" | "application"; node_id?: string }>;
}

/** 用 schema 构造计划，保证测试数据本身合法（缺省字段由 schema 补齐） */
function makePlan(overrides: {
  prerequisites?: Array<{ id: string; node_id?: string }>;
  concepts?: ConceptSpec[];
  applications?: Array<{ id: string; node_id?: string }>;
  extensions?: Array<{ id: string; node_id?: string }>;
} = {}) {
  return LearningPlanSchema.parse({
    id: "plan-1",
    goal: "学习勾股定理",
    goal_concept: "勾股定理",
    status: "active",
    created_at: NOW,
    updated_at: NOW,
    prerequisites: (overrides.prerequisites ?? []).map((p) => ({
      id: p.id,
      concept: p.id,
      ...(p.node_id !== undefined ? { node_id: p.node_id } : {}),
    })),
    concepts: (overrides.concepts ?? []).map((c) => ({
      id: c.id,
      parent_id: c.parent_id ?? null,
      concept: c.id,
      ...(c.node_id !== undefined ? { node_id: c.node_id } : {}),
      tasks: (c.tasks ?? []).map((t) => ({
        task_type: t.task_type,
        target_concept: c.id,
        ...(t.node_id !== undefined ? { node_id: t.node_id } : {}),
      })),
    })),
    applications: (overrides.applications ?? []).map((a) => ({
      id: a.id,
      title: a.id,
      ...(a.node_id !== undefined ? { node_id: a.node_id } : {}),
    })),
    extensions: (overrides.extensions ?? []).map((e) => ({
      id: e.id,
      title: e.id,
      kind: "variant" as const,
      why: "why",
      ...(e.node_id !== undefined ? { node_id: e.node_id } : {}),
    })),
  });
}

describe("collectPlanLinks · 空与顺序（S01/S02）", () => {
  it("S01 空计划（5 处皆空）→ 空数组", () => {
    assert.deepEqual(collectPlanLinks(makePlan()), []);
  });

  it("S02 5 处各 1 链 → 顺序为 前置 → 概念 → 概念任务 → 应用 → 向外连接", () => {
    const plan = makePlan({
      prerequisites: [{ id: "pre", node_id: "n-pre" }],
      concepts: [{ id: "c1", node_id: "n-concept", tasks: [{ task_type: "intro", node_id: "n-task" }] }],
      applications: [{ id: "a1", node_id: "n-app" }],
      extensions: [{ id: "e1", node_id: "n-ext" }],
    });
    assert.deepEqual(collectPlanLinks(plan), ["n-pre", "n-concept", "n-task", "n-app", "n-ext"]);
  });

  it("S02b 分阶段而非交错：两个概念时，两条概念链都排在任务链之前", () => {
    const plan = makePlan({
      concepts: [
        { id: "c1", node_id: "n-c1", tasks: [{ task_type: "intro", node_id: "n-t1" }] },
        { id: "c2", node_id: "n-c2", tasks: [{ task_type: "intro", node_id: "n-t2" }] },
      ],
    });
    assert.deepEqual(collectPlanLinks(plan), ["n-c1", "n-c2", "n-t1", "n-t2"]);
  });
});

describe("collectPlanLinks · 去重与空值（S03/S04）", () => {
  it("S03 5 处各 1 链 + 2 处重复同一 id → 去重后 4 条且保首次位置", () => {
    const plan = makePlan({
      prerequisites: [{ id: "pre", node_id: "n-1" }],
      concepts: [{ id: "c1", node_id: "n-2", tasks: [{ task_type: "intro", node_id: "n-1" }] }],
      applications: [{ id: "a1", node_id: "n-3" }],
      extensions: [{ id: "e1", node_id: "n-2" }],
    });
    assert.deepEqual(collectPlanLinks(plan), ["n-1", "n-2", "n-3"]);
  });

  it("S03b 同一处内重复引用同一 id 只保留一次", () => {
    const plan = makePlan({
      applications: [{ id: "a1", node_id: "n-1" }, { id: "a2", node_id: "n-1" }],
    });
    assert.deepEqual(collectPlanLinks(plan), ["n-1"]);
  });

  it("S04 undefined 与空串都被跳过（空串不产生幽灵页面条目）", () => {
    const plan = makePlan({
      prerequisites: [{ id: "pre-1" }, { id: "pre-2", node_id: "" }],
      concepts: [
        { id: "c1", node_id: "", tasks: [{ task_type: "intro" }, { task_type: "quiz", node_id: "n-task" }] },
        { id: "c2" },
      ],
      applications: [{ id: "a1" }, { id: "a2", node_id: "" }],
      extensions: [{ id: "e1", node_id: "n-ext" }],
    });
    assert.deepEqual(collectPlanLinks(plan), ["n-task", "n-ext"]);
  });
});

describe("collectPlanLinks · 概念结构（S05–S08）", () => {
  it("S05 树形：父 → 其子树 → 下一兄弟（前序 DFS）", () => {
    const plan = makePlan({
      concepts: [
        { id: "root", parent_id: null, node_id: "n-root" },
        { id: "child-a", parent_id: "root", node_id: "n-a" },
        { id: "grand", parent_id: "child-a", node_id: "n-grand" },
        { id: "child-b", parent_id: "root", node_id: "n-b" },
      ],
    });
    assert.deepEqual(collectPlanLinks(plan), ["n-root", "n-a", "n-grand", "n-b"]);
  });

  it("S05b 数组乱序不影响 DFS：子在前父在后仍按父子关系排序", () => {
    const plan = makePlan({
      concepts: [
        { id: "child", parent_id: "root", node_id: "n-child" },
        { id: "root", parent_id: null, node_id: "n-root" },
      ],
    });
    assert.deepEqual(collectPlanLinks(plan), ["n-root", "n-child"]);
  });

  it("S06 orphan（parent 指向不存在 id）兜底为根，链接不丢", () => {
    const plan = makePlan({
      concepts: [
        { id: "root", parent_id: null, node_id: "n-root" },
        { id: "lost", parent_id: "ghost", node_id: "n-lost" },
      ],
    });
    const links = collectPlanLinks(plan);
    assert.deepEqual(links, ["n-root", "n-lost"]);
  });

  it("S07 成环概念追加在末尾，不丢也不死循环", () => {
    const plan = makePlan({
      concepts: [
        { id: "root", parent_id: null, node_id: "n-root" },
        { id: "a", parent_id: "b", node_id: "n-a" },
        { id: "b", parent_id: "a", node_id: "n-b" },
      ],
    });
    const links = collectPlanLinks(plan);
    assert.equal(links.length, 3);
    assert.equal(links[0], "n-root");
    assert.deepEqual(new Set(links.slice(1)), new Set(["n-a", "n-b"]));
  });

  it("S08 重复 concept id 只保留首个（第二个不重复产出链）", () => {
    const plan = makePlan({
      concepts: [
        { id: "c1", node_id: "n-first" },
        { id: "c1", node_id: "n-second" },
      ],
    });
    assert.deepEqual(collectPlanLinks(plan), ["n-first"]);
  });

  it("S08b orderConceptsDfs 直接断言：重复 id 留首、orphan 进根层", () => {
    const plan = makePlan({
      concepts: [
        { id: "c1", parent_id: null },
        { id: "c1", parent_id: null },
        { id: "c2", parent_id: "missing" },
      ],
    });
    const ordered = orderConceptsDfs(plan.concepts);
    assert.deepEqual(ordered.map((c) => c.id), ["c1", "c2"]);
  });

  it("S08c 迭代 DFS 保持前序：宽兄弟与交错子树顺序不变", () => {
    const plan = makePlan({
      concepts: [
        { id: "r", parent_id: null, node_id: "n-r" },
        { id: "a", parent_id: "r", node_id: "n-a" },
        { id: "a1", parent_id: "a", node_id: "n-a1" },
        { id: "a2", parent_id: "a", node_id: "n-a2" },
        { id: "b", parent_id: "r", node_id: "n-b" },
        { id: "b1", parent_id: "b", node_id: "n-b1" },
      ],
    });
    assert.deepEqual(collectPlanLinks(plan), ["n-r", "n-a", "n-a1", "n-a2", "n-b", "n-b1"]);
  });

  it("S08d 极深 parent 链（5 万层，超递归栈上限）不爆栈，链接按链序完整产出", () => {
    const N = 50_000;
    const concepts: ConceptSpec[] = Array.from({ length: N }, (_, i) => ({
      id: `c${i}`,
      parent_id: i === 0 ? null : `c${i - 1}`,
      node_id: `n${i}`,
    }));
    const links = collectPlanLinks(makePlan({ concepts }));
    assert.equal(links.length, N);
    assert.equal(links[0], "n0");
    assert.equal(links[N - 1], `n${N - 1}`);
  });
});
