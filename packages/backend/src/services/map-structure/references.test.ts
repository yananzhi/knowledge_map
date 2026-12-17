import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  KnowledgeNodeSchema,
  LearningPlanSchema,
  type KnowledgeNode,
  type LearningPlan,
} from "@knowledge-world/shared";
import {
  rewriteNodeReferences,
  rewritePlanNodeRefs,
  scanExtraJsonNodeIds,
  scanHtmlNodeIds,
  scanReferences,
  type ReferenceEdge,
} from "./references.js";

function node(
  id: string,
  children: readonly string[] = [],
  options: { parent?: string; relations?: readonly string[]; linkTarget?: string } = {},
): KnowledgeNode {
  return KnowledgeNodeSchema.parse({
    id,
    label: id,
    children: [...children],
    ...(options.parent === undefined ? {} : { parent: options.parent }),
    ...(options.relations === undefined ? {} : { relations: [...options.relations] }),
    ...(options.linkTarget === undefined ? {} : { link_target: options.linkTarget }),
  });
}

function nodesOf(...items: KnowledgeNode[]): Record<string, KnowledgeNode> {
  return Object.fromEntries(items.map((n) => [n.id, n]));
}

function find(
  edges: readonly ReferenceEdge[],
  kind: ReferenceEdge["kind"],
  from: string,
  to: string,
): ReferenceEdge | undefined {
  return edges.find((e) => e.kind === kind && e.from === from && e.to === to);
}

function planFixture(): LearningPlan {
  return LearningPlanSchema.parse({
    id: "p1",
    goal: "函数",
    goal_concept: "函数",
    status: "active",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    prerequisites: [{ id: "pr1", concept: "代数", node_id: "algebra" }],
    concepts: [
      {
        id: "c1",
        concept: "一次函数",
        node_id: "function",
        tasks: [{ task_type: "intro", target_concept: "一次函数", node_id: "linear" }],
      },
    ],
    applications: [{ id: "a1", title: "应用", node_id: "quadratic" }],
    extensions: [
      { id: "e1", title: "推广", kind: "generalize", why: "why", node_id: "algebra" },
    ],
  });
}

describe("map-structure/references", () => {
  it("parent / children 边：选区根指向外部为 crossing-out，外部父指向选区为 crossing-in", () => {
    const nodes = nodesOf(node("p", ["c"]), node("c", [], { parent: "p" }));
    const scan = scanReferences({ nodes, subtreeIds: ["c"] });
    const parent = find(scan.edges, "parent", "c", "p");
    const children = find(scan.edges, "children", "p", "c");
    assert.equal(parent?.scope, "crossing-out");
    assert.equal(children?.scope, "crossing-in");
  });

  it("relation：内部 / 外部 / 外部指向内部", () => {
    const nodes = nodesOf(
      node("a", [], { relations: ["b", "z"] }),
      node("b", [], { relations: ["a"] }),
      node("z", [], { relations: ["a"] }),
    );
    const scan = scanReferences({ nodes, subtreeIds: ["a", "b"] });
    assert.equal(find(scan.edges, "relation", "a", "b")?.scope, "internal");
    assert.equal(find(scan.edges, "relation", "b", "a")?.scope, "internal");
    assert.equal(find(scan.edges, "relation", "a", "z")?.scope, "crossing-out");
    assert.equal(find(scan.edges, "relation", "z", "a")?.scope, "crossing-in");
  });

  it("软链接：内部 / 外部 / 目标缺失 broken", () => {
    const nodes = nodesOf(
      node("link", [], { linkTarget: "target" }),
      node("target"),
      node("dead", [], { linkTarget: "ghost" }),
    );
    const scan = scanReferences({ nodes, subtreeIds: ["link", "target"] });
    assert.equal(find(scan.edges, "link", "link", "target")?.scope, "internal");
    assert.equal(find(scan.edges, "link", "dead", "ghost")?.scope, "broken");
    assert.equal(find(scan.edges, "link", "dead", "ghost")?.from_in_subtree, false);
  });

  it("HTML 引用：相对 / 绝对 / query / hash / 相似前缀 / 带数字 ID", () => {
    const html = [
      `<a href="/api/pages/u/function/intro.html">x</a>`,
      `<a href="https://host/api/pages/u/function2?x=1#y">y</a>`,
      `<img src="/api/pages/u/math2/pic.png">`,
      `<a href="/api/pages/u/function-extra/">z</a>`,
      `<script>fetch('/api/pages/u/algebra2/file.html')</script>`,
    ].join("\n");
    assert.deepEqual(scanHtmlNodeIds(html).sort(), [
      "algebra2",
      "function",
      "function-extra",
      "function2",
      "math2",
    ]);
  });

  it("HTML 引用方向：内容属于选区内节点时按目标分类", () => {
    const nodes = nodesOf(node("a"), node("b"), node("z"));
    const scan = scanReferences({
      nodes,
      subtreeIds: ["a"],
      contents: [
        {
          nodeId: "a",
          html: {
            "intro.html": `<a href="/api/pages/u/b/">b</a><a href="/api/pages/u/z/">z</a>`,
          },
        },
      ],
    });
    assert.equal(find(scan.edges, "html", "a", "b")?.scope, "crossing-out");
    assert.equal(find(scan.edges, "html", "a", "z")?.scope, "crossing-out");
  });

  it("额外 JSON：wrongbook 三处引用 + quiz-evaluation parent_node_id", () => {
    const wrongbook = JSON.stringify({
      parent_node_id: "wb",
      entries: [
        { source_exam_nodes: ["exam", "outside"], wrong_records: [{ exam_node_id: "exam" }] },
      ],
    });
    const quiz = JSON.stringify({ parent_node_id: "exam" });
    const wrong = scanExtraJsonNodeIds(wrongbook, "wrongbook.json");
    const evaluated = scanExtraJsonNodeIds(quiz, "quiz-evaluation.json");
    assert.equal(wrong.warning, null);
    assert.deepEqual(
      wrong.refs.map((r) => `${r.nodeId}@${r.location}`).sort(),
      [
        "exam@entries[0].source_exam_nodes[0]",
        "exam@entries[0].wrong_records[0].exam_node_id",
        "outside@entries[0].source_exam_nodes[1]",
        "wb@parent_node_id",
      ],
    );
    assert.deepEqual(evaluated.refs, [{ nodeId: "exam", location: "parent_node_id" }]);
  });

  it("额外 JSON 解析失败只给 warning，不抛", () => {
    const result = scanExtraJsonNodeIds("{not json", "wrongbook.json");
    assert.deepEqual(result.refs, []);
    assert.match(result.warning ?? "", /wrongbook\.json/);
  });

  it("计划引用：计划节点视为选区外，指向选区内为 crossing-in", () => {
    const nodes = nodesOf(
      node("function"),
      node("linear"),
      node("quadratic"),
      node("algebra"),
    );
    const scan = scanReferences({ nodes, subtreeIds: ["function", "linear"], plans: [planFixture()] });
    assert.equal(find(scan.edges, "plan", "plan:p1", "function")?.scope, "crossing-in");
    assert.equal(find(scan.edges, "plan", "plan:p1", "linear")?.scope, "crossing-in");
    assert.equal(find(scan.edges, "plan", "plan:p1", "quadratic"), undefined);
  });

  it("broken 引用带 from_in_subtree 标记", () => {
    const nodes = nodesOf(node("a", [], { relations: ["ghost"] }));
    const scan = scanReferences({ nodes, subtreeIds: ["a"] });
    const edge = find(scan.edges, "relation", "a", "ghost");
    assert.equal(edge?.scope, "broken");
    assert.equal(edge?.from_in_subtree, true);
  });

  it("rewriteNodeReferences：内部映射、外部保留、外部丢弃、软链接外部置空", () => {
    const source = node("a", ["b", "x"], {
      relations: ["c", "y"],
      linkTarget: "z",
    });
    const idMap = new Map([
      ["a", "a2"],
      ["b", "b2"],
      ["c", "c2"],
    ]);
    const kept = rewriteNodeReferences(source, idMap, { external: "keep", danglingLink: "keep" });
    assert.equal(kept.node.id, "a2");
    assert.deepEqual(kept.node.children, ["b2", "x"]);
    assert.deepEqual(kept.node.relations, ["c2", "y"]);
    assert.equal(kept.node.link_target, "z");
    assert.equal(kept.changed, true);

    const dropped = rewriteNodeReferences(source, idMap, {
      external: "drop",
      danglingLink: "null",
    });
    assert.deepEqual(dropped.node.children, ["b2"]);
    assert.deepEqual(dropped.node.relations, ["c2"]);
    assert.equal(dropped.node.link_target, null);
    assert.deepEqual([...dropped.dropped].sort(), ["x", "y", "z"]);

    const noop = rewriteNodeReferences(source, new Map(), {
      external: "keep",
      danglingLink: "keep",
    });
    assert.equal(noop.changed, false);
    assert.deepEqual(noop.node, source);
  });

  it("rewritePlanNodeRefs：内部映射、外部保留/丢弃、unresolved 记录", () => {
    const plan = planFixture();
    const idMap = new Map([
      ["function", "function2"],
      ["linear", "linear2"],
    ]);
    const kept = rewritePlanNodeRefs(plan, idMap, { external: "keep", danglingLink: "keep" });
    assert.equal(kept.plan.concepts[0]?.node_id, "function2");
    assert.equal(kept.plan.concepts[0]?.tasks[0]?.node_id, "linear2");
    assert.equal(kept.plan.prerequisites[0]?.node_id, "algebra");
    assert.deepEqual([...kept.unresolved].sort(), ["algebra", "quadratic"]);

    const dropped = rewritePlanNodeRefs(plan, idMap, {
      external: "drop",
      danglingLink: "null",
    });
    assert.equal(dropped.plan.prerequisites.length, 0);
    assert.equal(dropped.plan.applications.length, 0);
    assert.equal(dropped.plan.extensions.length, 0);
    assert.equal(dropped.plan.concepts[0]?.node_id, "function2");
  });

  it("空 idMap 对节点改写是 no-op", () => {
    const source = node("a", ["b"], { relations: ["c"], linkTarget: "d" });
    const result = rewriteNodeReferences(source, new Map(), {
      external: "drop",
      danglingLink: "null",
    });
    assert.deepEqual(result.node, source);
  });

  it("note markdown links classify node targets and skip code/external/image destinations", () => {
    const nodes = nodesOf(node("a"), node("b"), node("z"));
    const scan = scanReferences({
      nodes,
      subtreeIds: ["a", "b"],
      contents: [{
        nodeId: "a",
        noteMarkdown: [
          "[internal](/api/pages/u/b/note.md)",
          "[outside](/api/users/u/maps/m1/pages/z/note.md)",
          "[broken](/api/pages/u/ghost/note.md)",
          "[relative](./b)",
          "[external](https://example.com/b)",
          "![image](./z/assets/pic.png)",
          "`[code](/api/pages/u/z)`",
        ].join("\n"),
      }],
    });
    assert.equal(find(scan.edges, "markdown", "a", "b")?.scope, "internal");
    assert.equal(find(scan.edges, "markdown", "a", "z")?.scope, "crossing-out");
    assert.equal(find(scan.edges, "markdown", "a", "ghost")?.scope, "broken");
  });
});
