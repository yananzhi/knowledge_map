import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import {
  CURRENT_DATA_VERSION,
  KnowledgeNodeSchema,
  type KnowledgeNode,
} from "@knowledge-world/shared";
import { removeDirWithRetry } from "../../_test-utils.js";
import { ensureCatalog } from "../knowledge-maps/catalog-service.js";
import { resolveMapScope } from "../knowledge-maps/map-scope.js";
import { resolveDataSpace, resolveLayout } from "../knowledge-maps/paths.js";
import {
  allocateSubtreeIds,
  collectClosedSubtree,
  findParentId,
  normalizeSubtreeRoots,
  readMapStructure,
} from "./structure.js";

function node(
  id: string,
  children: readonly string[] = [],
  parent?: string,
): KnowledgeNode {
  return KnowledgeNodeSchema.parse({
    id,
    label: id,
    ...(parent === undefined ? {} : { parent }),
    children: [...children],
  });
}

function nodesOf(...items: KnowledgeNode[]): Record<string, KnowledgeNode> {
  return Object.fromEntries(items.map((n) => [n.id, n]));
}

describe("map-structure/structure", () => {
  it("单根闭合子树包含全部后代（迭代 DFS）", () => {
    const nodes = nodesOf(
      node("math", ["algebra", "function"]),
      node("algebra", ["linear"], "math"),
      node("linear", [], "algebra"),
      node("function", ["quadratic"], "math"),
      node("quadratic", [], "function"),
    );
    const result = collectClosedSubtree(nodes, ["math"]);
    assert.deepEqual([...result.ids].sort(), [
      "algebra",
      "function",
      "linear",
      "math",
      "quadratic",
    ]);
    assert.deepEqual(result.missingChildren, []);
  });

  it("父子同时选中：只保留父，子进入 dedupedDescendants", () => {
    const nodes = nodesOf(
      node("math", ["algebra"]),
      node("algebra", ["linear"], "math"),
      node("linear", [], "algebra"),
    );
    const result = normalizeSubtreeRoots(nodes, ["algebra", "math", "linear"]);
    assert.deepEqual(result.roots, ["math"]);
    assert.deepEqual([...result.dedupedDescendants].sort(), ["algebra", "linear"]);
    assert.deepEqual(result.missing, []);
    assert.deepEqual(result.invalid, []);
  });

  it("多根保持输入顺序，重复根去重", () => {
    const nodes = nodesOf(node("a"), node("b"), node("c"));
    const result = normalizeSubtreeRoots(nodes, ["b", "a", "b", "c"]);
    assert.deepEqual(result.roots, ["b", "a", "c"]);
  });

  it("parent 字段声明了祖先、children 索引缺失时仍能收敛父子同选", () => {
    const nodes = nodesOf(node("math", []), node("algebra", [], "math"), node("linear", [], "algebra"));
    const result = normalizeSubtreeRoots(nodes, ["math", "algebra", "linear"]);
    assert.deepEqual(result.roots, ["math"]);
    assert.deepEqual([...result.dedupedDescendants].sort(), ["algebra", "linear"]);
  });

  it("不存在 ID 进入 missing，不阻断其他根", () => {
    const nodes = nodesOf(node("a"));
    const result = normalizeSubtreeRoots(nodes, ["missing", "a"]);
    assert.deepEqual(result.roots, ["a"]);
    assert.deepEqual(result.missing, ["missing"]);
  });

  it("地图根 root 不能作为跨图源，进入 invalid", () => {
    const nodes = nodesOf(node("a"));
    const result = normalizeSubtreeRoots(nodes, ["root", "a"]);
    assert.deepEqual(result.roots, ["a"]);
    assert.deepEqual(result.invalid, ["root"]);
  });

  it("深链不爆栈（5000 层）", () => {
    const items: KnowledgeNode[] = [];
    for (let i = 0; i < 5000; i++) {
      const child = i + 1 < 5000 ? [`n${i + 1}`] : [];
      items.push(node(`n${i}`, child, i === 0 ? undefined : `n${i - 1}`));
    }
    const result = collectClosedSubtree(nodesOf(...items), ["n0"]);
    assert.equal(result.ids.length, 5000);
  });

  it("缺失子节点进入 missingChildren，不阻断其他分支", () => {
    const nodes = nodesOf(node("a", ["b", "ghost"]), node("b", [], "a"));
    const result = collectClosedSubtree(nodes, ["a"]);
    assert.deepEqual([...result.ids].sort(), ["a", "b"]);
    assert.deepEqual(result.missingChildren, ["ghost"]);
  });

  it("allocateSubtreeIds 无冲突时恒等映射", () => {
    const nodes = nodesOf(node("other"));
    const map = allocateSubtreeIds(nodes, ["a", "b"], []);
    assert.deepEqual([...map.entries()], [
      ["a", "a"],
      ["b", "b"],
    ]);
  });

  it("allocateSubtreeIds 冲突时使用 -n2 后缀，多个冲突各自递增", () => {
    const nodes = nodesOf(node("function"), node("function-n2"), node("algebra"));
    const map = allocateSubtreeIds(nodes, ["function", "algebra"], []);
    assert.deepEqual([...map.entries()], [
      ["function", "function-n3"],
      ["algebra", "algebra-n2"],
    ]);
  });

  it("占用集合含外部保留 ID 时仍避开", () => {
    const nodes = nodesOf(node("a"));
    const map = allocateSubtreeIds(nodes, ["a"], ["a", "a-n2"]);
    assert.deepEqual([...map.entries()], [["a", "a-n3"]]);
  });

  it("findParentId 优先 parent 字段，缺失时回落到 children 索引", () => {
    const nodes = nodesOf(node("p", ["c"]), node("c"));
    assert.equal(findParentId(nodes, "c"), "p");
    const withParent = nodesOf(node("p", [], undefined), node("c", [], "p"));
    assert.equal(findParentId(withParent, "c"), "p");
    assert.equal(findParentId(nodes, "p"), null);
  });

  it("readMapStructure 从磁盘读取节点与页面信息", async () => {
    const testDir = path.join(process.cwd(), "data-test-map-structure");
    await removeDirWithRetry(testDir);
    try {
      const layout = resolveLayout(testDir);
      await ensureCatalog({
        layout,
        userId: "default",
        firstMap: { id: "map-math", name: "数学", legacy: true },
        now: "2026-01-01T00:00:00.000Z",
      });
      const space = resolveDataSpace(layout, "default");
      const mapDir = space.mapDirOf("map-math");
      await fse.outputJson(path.join(mapDir, "map.json"), {
        id: "root",
        label: "数学",
        _version: CURRENT_DATA_VERSION,
        _migration_failed: false,
        children: [{ id: "a", label: "a", ref: "nodes/a/node.json" }],
      });
      await fse.outputJson(path.join(mapDir, "nodes/a/node.json"), {
        id: "a",
        label: "a",
        children: ["b", "area-notes", "notes-alias"],
        _version: CURRENT_DATA_VERSION,
      });
      await fse.outputFile(path.join(mapDir, "nodes/a/intro.html"), "<h1>a</h1>");
      await fse.outputJson(path.join(mapDir, "nodes/b/node.json"), {
        id: "b",
        label: "b",
        parent: "a",
        children: [],
        _version: CURRENT_DATA_VERSION,
      });

      const noteUid = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";
      await fse.outputJson(path.join(mapDir, "nodes/area-notes/node.json"), {
        id: "area-notes",
        label: "Area notes",
        parent: "a",
        children: [],
        node_type: "page:note",
        note_uid: noteUid,
        html_files: [],
        primary_html_file: null,
        link_target: null,
        _version: CURRENT_DATA_VERSION,
      });
      await fse.outputJson(path.join(mapDir, "nodes/notes-alias/node.json"), {
        id: "notes-alias",
        label: "Notes alias",
        parent: "a",
        children: [],
        link_target: "area-notes",
        _version: CURRENT_DATA_VERSION,
      });

      const scope = await resolveMapScope(layout, "default", "map-math");
      const snapshot = await readMapStructure(scope);
      assert.equal(snapshot.mapId, "map-math");
      assert.deepEqual(Object.keys(snapshot.nodes).sort(), ["a", "area-notes", "b", "notes-alias"]);
      assert.equal(snapshot.nodes.a?.html_files.includes("intro.html"), true);
      assert.equal(snapshot.nodes.b?.parent, "a");
      assert.equal(snapshot.nodes["area-notes"]?.has_note, true);
      assert.equal(snapshot.nodes["area-notes"]?.note_uid, noteUid);
      assert.equal(snapshot.nodes["notes-alias"]?.has_note, true);
      assert.equal(snapshot.nodes["notes-alias"]?.note_uid, noteUid);
      assert.equal(snapshot.nodes["notes-alias"]?.note_source_id, "area-notes");
    } finally {
      await removeDirWithRetry(testDir);
    }
  });
});
