import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { MapService } from "./map-service.js";
import { CURRENT_DATA_VERSION, NODE_ID_RE } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), "data-test-map-service-move-clone");

/** Helper: create the standard test tree used by most move/clone test cases. */
async function initStandardTree(service: MapService): Promise<void> {
  const subjects = [
    { id: "math", label: "数学" },
    { id: "chinese", label: "语文" },
  ];
  await service.initUser("u1", subjects);

  // Set math to mastered
  const math = await service.readNode("u1", "math");
  math.status = "mastered";
  math.relations = ["chinese"];
  await service.writeNode("u1", math);

  // Add math-algebra (need_review) with children
  await service.addNode("u1", "math", {
    id: "math-algebra",
    label: "代数",
    parent: "math",
    status: "need_review" as const,
    children: [] as string[],
    relations: [] as string[],
    level: "general" as const,
    tags: [] as string[],
  });
  // Set mastery for math-algebra
  const algebra = await service.readNode("u1", "math-algebra");
  algebra.mastery = "能做基础运算";
  algebra.last_topic = "方程";
  await service.writeNode("u1", algebra);

  // Add math-algebra-intro (page:intro) with HTML
  await service.addNode("u1", "math-algebra", {
    id: "math-algebra-intro",
    label: "代数介绍",
    parent: "math-algebra",
    status: "unvisited" as const,
    children: [] as string[],
    relations: [] as string[],
    level: "general" as const,
    tags: [] as string[],
    node_type: "page:intro" as const,
    html_files: ["math-algebra-intro.html"],
  });
  // Write HTML file with cross-node URL
  const introDir = path.join(TEST_DIR, "u1", "nodes", "math-algebra-intro");
  await fse.writeFile(
    path.join(introDir, "math-algebra-intro.html"),
    '<html><body><a href="/api/pages/u1/math-algebra-intro/intro.html">link</a></body></html>',
    "utf-8",
  );

  // Add math-algebra-exercise (page:exercise) with HTML
  await service.addNode("u1", "math-algebra", {
    id: "math-algebra-exercise",
    label: "代数练习",
    parent: "math-algebra",
    status: "unvisited" as const,
    children: [] as string[],
    relations: [] as string[],
    level: "general" as const,
    tags: [] as string[],
    node_type: "page:exercise" as const,
    html_files: ["exercise.html"],
  });
  // Write HTML file with cross-node URL referencing a sibling
  const exerciseDir = path.join(TEST_DIR, "u1", "nodes", "math-algebra-exercise");
  await fse.writeFile(
    path.join(exerciseDir, "exercise.html"),
    '<html><body><a href="/api/pages/u1/math-algebra-intro/exercise.html">sibling link</a><a href="/api/pages/u1/chinese-poetry/ext.html">external link</a></body></html>',
    "utf-8",
  );

  // Add math-geometry (unvisited)
  await service.addNode("u1", "math", {
    id: "math-geometry",
    label: "几何",
    parent: "math",
    status: "unvisited" as const,
    children: [] as string[],
    relations: [] as string[],
    level: "general" as const,
    tags: [] as string[],
  });

  // Add math-calculus (unvisited)
  await service.addNode("u1", "math", {
    id: "math-calculus",
    label: "微积分",
    parent: "math",
    status: "unvisited" as const,
    children: [] as string[],
    relations: [] as string[],
    level: "general" as const,
    tags: [] as string[],
  });

  // Set chinese relations
  const chinese = await service.readNode("u1", "chinese");
  chinese.relations = ["math"];
  await service.writeNode("u1", chinese);

  // Add chinese-poetry (unvisited)
  await service.addNode("u1", "chinese", {
    id: "chinese-poetry",
    label: "古诗",
    parent: "chinese",
    status: "unvisited" as const,
    children: [] as string[],
    relations: [] as string[],
    level: "general" as const,
    tags: [] as string[],
  });
}

describe("MapService moveNode", () => {
  let service: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = new MapService(TEST_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("A-01: moves node to new parent — parent/children updated", async () => {
    await initStandardTree(service);
    await service.moveNode("u1", "math-geometry", "chinese");

    const moved = await service.readNode("u1", "math-geometry");
    assert.equal(moved.parent, "chinese");

    const newParent = await service.readNode("u1", "chinese");
    assert.ok(newParent.children.includes("math-geometry"));

    const oldParent = await service.readNode("u1", "math");
    assert.ok(!oldParent.children.includes("math-geometry"));
  });

  it("A-02: moves node to root level — map.json updated", async () => {
    await initStandardTree(service);
    await service.moveNode("u1", "math-calculus", "root");

    const moved = await service.readNode("u1", "math-calculus");
    assert.equal(moved.parent, undefined);

    const map = await service.readMap("u1");
    const rootEntry = map.children.find((c) => c.id === "math-calculus");
    assert.ok(rootEntry, "math-calculus should be in map.json children");
    assert.equal(rootEntry!.label, "微积分");

    const oldParent = await service.readNode("u1", "math");
    assert.ok(!oldParent.children.includes("math-calculus"));
  });

  it("A-03: moves root-level node to become a child — map.json removes entry", async () => {
    await initStandardTree(service);
    await service.moveNode("u1", "chinese", "math");

    const moved = await service.readNode("u1", "chinese");
    assert.equal(moved.parent, "math");

    const newParent = await service.readNode("u1", "math");
    assert.ok(newParent.children.includes("chinese"));

    const map = await service.readMap("u1");
    assert.ok(!map.children.some((c) => c.id === "chinese"), "chinese should be removed from map.json");
  });

  it("A-04: moves node with subtree — children follow intact", async () => {
    await initStandardTree(service);
    await service.moveNode("u1", "math-algebra", "chinese");

    const moved = await service.readNode("u1", "math-algebra");
    assert.equal(moved.parent, "chinese");
    assert.deepEqual(moved.children, ["math-algebra-intro", "math-algebra-exercise"]);

    // Children's parent should still point to math-algebra
    const intro = await service.readNode("u1", "math-algebra-intro");
    assert.equal(intro.parent, "math-algebra");

    const exercise = await service.readNode("u1", "math-algebra-exercise");
    assert.equal(exercise.parent, "math-algebra");
  });

  it("A-05: cycle detection — moving parent under child throws", async () => {
    await initStandardTree(service);
    await assert.rejects(
      () => service.moveNode("u1", "math", "math-algebra"),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.ok(err.message.includes("cycle"), `Expected "cycle" in error, got: ${err.message}`);
        return true;
      },
    );

    // Verify tree structure unchanged
    const math = await service.readNode("u1", "math");
    assert.equal(math.parent, undefined);
    const algebra = await service.readNode("u1", "math-algebra");
    assert.equal(algebra.parent, "math");
  });

  it("A-06: cycle detection — moving node to itself throws", async () => {
    await initStandardTree(service);
    await assert.rejects(
      () => service.moveNode("u1", "math-geometry", "math-geometry"),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.ok(err.message.includes("cycle"));
        return true;
      },
    );
  });

  it("A-07: new parent not found — throws", async () => {
    await initStandardTree(service);
    await assert.rejects(
      () => service.moveNode("u1", "math-geometry", "nonexistent"),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.ok(err.message.includes("not found"));
        return true;
      },
    );
  });

  it("A-08: source node not found — throws", async () => {
    await initStandardTree(service);
    await assert.rejects(
      () => service.moveNode("u1", "physics", "math"),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        return true;
      },
    );
  });

  it("A-09: old parent missing — move succeeds with logWarn", async () => {
    await initStandardTree(service);
    // Manually delete math's node.json to simulate orphan
    await fse.remove(path.join(TEST_DIR, "u1", "nodes", "math", "node.json"));

    // math-geometry.parent is still "math", but math is unreadable
    // Move should still work — new parent gets updated, old parent skip
    await service.moveNode("u1", "math-geometry", "chinese");

    const moved = await service.readNode("u1", "math-geometry");
    assert.equal(moved.parent, "chinese");
  });
});

describe("MapService cloneSubtree", () => {
  let service: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = new MapService(TEST_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("B-01: clones leaf node — new ID, status=unvisited, mastery empty", async () => {
    await initStandardTree(service);
    const result = await service.cloneSubtree("u1", "math-geometry", "chinese");

    assert.equal(result.clonedCount, 1);
    assert.ok(result.idMap["math-geometry"], "should have mapping for math-geometry");

    const newId = result.idMap["math-geometry"];
    const cloned = await service.readNode("u1", newId);
    assert.equal(cloned.parent, "chinese");
    assert.equal(cloned.status, "unvisited");
    assert.equal(cloned.mastery, undefined);
    assert.equal(cloned.last_topic, undefined);

    const parent = await service.readNode("u1", "chinese");
    assert.ok(parent.children.includes(newId));
  });

  it("B-02: clones subtree with children — recursive, parent/children mapped", async () => {
    await initStandardTree(service);
    const result = await service.cloneSubtree("u1", "math-algebra", "chinese");

    assert.equal(result.clonedCount, 3);

    const newRootId = result.idMap["math-algebra"];
    const newIntroId = result.idMap["math-algebra-intro"];
    const newExerciseId = result.idMap["math-algebra-exercise"];

    // Root of cloned subtree
    const clonedRoot = await service.readNode("u1", newRootId);
    assert.equal(clonedRoot.parent, "chinese");
    assert.deepEqual(clonedRoot.children, [newIntroId, newExerciseId]);
    assert.equal(clonedRoot.status, "unvisited");

    // Child nodes
    const clonedIntro = await service.readNode("u1", newIntroId);
    assert.equal(clonedIntro.parent, newRootId);
    assert.equal(clonedIntro.status, "unvisited");

    const clonedExercise = await service.readNode("u1", newExerciseId);
    assert.equal(clonedExercise.parent, newRootId);
    assert.equal(clonedExercise.status, "unvisited");
  });

  it("B-04: ID conflict resolution — n-prefixed suffixes", async () => {
    await initStandardTree(service);
    // First clone: math-geometry → math-geometry-n2
    const r1 = await service.cloneSubtree("u1", "math-geometry", "chinese");
    const id2 = r1.idMap["math-geometry"];
    assert.ok(id2 !== "math-geometry", "should get a new ID due to conflict");
    assert.equal(id2, "math-geometry-n2", "first conflict gets -n2");
    assert.ok(NODE_ID_RE.test(id2), "resolved ID should be valid");

    // Second clone: math-geometry → math-geometry-n3 (-n2 is taken)
    const r2 = await service.cloneSubtree("u1", "math-geometry", "chinese");
    const id3 = r2.idMap["math-geometry"];
    assert.ok(id3 !== "math-geometry" && id3 !== id2, "should get yet another new ID");
    assert.equal(id3, "math-geometry-n3", "second conflict gets -n3");
    assert.ok(NODE_ID_RE.test(id3), "resolved ID should be valid");
  });

  it("B-05: HTML files copied with URL remapping", async () => {
    await initStandardTree(service);
    const result = await service.cloneSubtree("u1", "math-algebra-exercise", "chinese");

    const newId = result.idMap["math-algebra-exercise"];
    assert.ok(result.htmlCount >= 1, "should have copied at least 1 HTML file");

    const exerciseDir = path.join(TEST_DIR, "u1", "nodes", newId);
    const htmlExists = await fse.pathExists(path.join(exerciseDir, "exercise.html"));
    assert.ok(htmlExists, "exercise.html should exist in cloned node");

    // Original node's HTML should NOT be modified
    const origHtml = await fse.readFile(
      path.join(TEST_DIR, "u1", "nodes", "math-algebra-exercise", "exercise.html"),
      "utf-8",
    );
    assert.ok(origHtml.includes("math-algebra-intro"), "original HTML should still reference old node ID");
  });

  it("B-07: cloned node mastery cleared", async () => {
    await initStandardTree(service);
    // Clone math-algebra which has mastery data
    const result = await service.cloneSubtree("u1", "math-algebra", "chinese");

    const newId = result.idMap["math-algebra"];
    const cloned = await service.readNode("u1", newId);
    assert.equal(cloned.mastery, undefined);
    assert.equal(cloned.last_topic, undefined);
    assert.equal(cloned.first_learn, undefined);
    assert.equal(cloned.last_review, undefined);

    // Original should still have mastery
    const orig = await service.readNode("u1", "math-algebra");
    assert.equal(orig.mastery, "能做基础运算");
  });

  it("B-08: cloned node status reset to unvisited", async () => {
    await initStandardTree(service);
    const result = await service.cloneSubtree("u1", "math-algebra", "chinese");

    const newRootId = result.idMap["math-algebra"];
    const cloned = await service.readNode("u1", newRootId);
    assert.equal(cloned.status, "unvisited");
  });

  it("B-10: clone to root level — map.json updated", async () => {
    await initStandardTree(service);
    const result = await service.cloneSubtree("u1", "math-geometry", "root");

    const newId = result.idMap["math-geometry"];
    const cloned = await service.readNode("u1", newId);
    assert.equal(cloned.parent, undefined);

    const map = await service.readMap("u1");
    assert.ok(map.children.some((c) => c.id === newId), "cloned node should appear in map.json");
  });

  it("B-11: target inside source subtree — throws (cycle)", async () => {
    await initStandardTree(service);
    await assert.rejects(
      () => service.cloneSubtree("u1", "math", "math-algebra"),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.ok(err.message.includes("cycle") || err.message.includes("subtree"), `Expected cycle/subtree error, got: ${err.message}`);
        return true;
      },
    );
  });

  it("B-12: source node not found — throws", async () => {
    await initStandardTree(service);
    await assert.rejects(
      () => service.cloneSubtree("u1", "physics", "math"),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.ok(err.message.includes("not found"));
        return true;
      },
    );
  });

  it("B-13: target parent not found — throws", async () => {
    await initStandardTree(service);
    await assert.rejects(
      () => service.cloneSubtree("u1", "math-geometry", "nonexistent"),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.ok(err.message.includes("not found"));
        return true;
      },
    );
  });

  it("B-14: source with unreadable HTML — skips file, clones rest", async () => {
    await initStandardTree(service);
    // Delete the HTML file but keep html_files reference
    await fse.remove(path.join(TEST_DIR, "u1", "nodes", "math-algebra-exercise", "exercise.html"));

    // Should not throw — skips unreadable file
    const result = await service.cloneSubtree("u1", "math-algebra-exercise", "chinese");
    assert.ok(result.clonedCount >= 1, "should still clone the node");
  });

  it("B-15: clone same node twice — produces distinct IDs", async () => {
    await initStandardTree(service);
    const r1 = await service.cloneSubtree("u1", "math-geometry", "chinese");
    const r2 = await service.cloneSubtree("u1", "math-geometry", "chinese");

    const id1 = r1.idMap["math-geometry"];
    const id2 = r2.idMap["math-geometry"];
    assert.notEqual(id1, id2, "two clones should get different IDs");

    const parent = await service.readNode("u1", "chinese");
    assert.ok(parent.children.includes(id1));
    assert.ok(parent.children.includes(id2));
  });

  it("B-16: clones node with empty children array", async () => {
    await initStandardTree(service);
    const result = await service.cloneSubtree("u1", "math-geometry", "chinese");

    const newId = result.idMap["math-geometry"];
    const cloned = await service.readNode("u1", newId);
    assert.deepEqual(cloned.children, []);
  });

  it("B-17: _version field is CURRENT_DATA_VERSION", async () => {
    await initStandardTree(service);
    const result = await service.cloneSubtree("u1", "math-geometry", "chinese");

    const newId = result.idMap["math-geometry"];
    const nodeJson = await fse.readJson(path.join(TEST_DIR, "u1", "nodes", newId, "node.json"));
    assert.equal(nodeJson._version, CURRENT_DATA_VERSION);

    const masteryJson = await fse.readJson(path.join(TEST_DIR, "u1", "nodes", newId, "mastery.json"));
    assert.equal(masteryJson._version, CURRENT_DATA_VERSION);
  });

  it("B-09: relations — internal mapped, external preserved", async () => {
    await initStandardTree(service);
    // Add a relation from math-algebra to math-geometry (both in source subtree)
    const algebra = await service.readNode("u1", "math-algebra");
    algebra.relations = ["math-geometry"];
    await service.writeNode("u1", algebra);

    // Clone the entire math subtree under chinese
    const result = await service.cloneSubtree("u1", "math", "chinese");

    const newMathId = result.idMap["math"];
    const newAlgebraId = result.idMap["math-algebra"];
    const newGeometryId = result.idMap["math-geometry"];

    const clonedAlgebra = await service.readNode("u1", newAlgebraId);
    // math-geometry is inside the subtree, so it should be mapped
    assert.ok(
      clonedAlgebra.relations.includes(newGeometryId),
      `relations should map internal ref to new ID ${newGeometryId}, got: ${JSON.stringify(clonedAlgebra.relations)}`,
    );
    // math-geometry old ID should NOT appear
    assert.ok(
      !clonedAlgebra.relations.includes("math-geometry"),
      "old ID should not appear in relations",
    );
  });
});
