import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import os from "node:os";
import path from "node:path";
import { removeDirWithRetry } from "../../_test-utils.js";
import { assertValidMapDisk, hashDirectoryTree, readDiskState } from "./testing/disk-oracle.js";
import { planDiskNormalization, applyDiskNormalization, normalizeAllMaps } from "./disk-normalizer.js";
import { isMapIsolated, resetAllMapRuntimeStatesForTests } from "./runtime-state.js";

async function writeJson(file: string, value: unknown): Promise<void> {
  await fse.ensureDir(path.dirname(file));
  await fse.writeFile(file, JSON.stringify(value, null, 2));
}

async function seedLegacyRepairable(root: string): Promise<void> {
  const u = path.join(root, "u1");
  await writeJson(path.join(u, "map.json"), {
    id: "root",
    label: "知识地图",
    _version: 17,
    _migration_failed: false,
    children: [{ id: "math", label: "旧数学", ref: "nodes/math/wrong.json" }],
  });
  await writeJson(path.join(u, "nodes", "math", "node.json"), {
    id: "math",
    label: "数学",
    parent: "root",
    children: ["fraction", "link1"],
    relations: [],
    node_type: "knowledge",
    status: "unvisited",
  });
  await writeJson(path.join(u, "nodes", "math", "mastery.json"), { _version: 17 });
  await writeJson(path.join(u, "nodes", "fraction", "node.json"), {
    id: "fraction",
    label: "分数",
    children: [],
    relations: [],
    node_type: "knowledge",
    status: "unvisited",
  });
  await writeJson(path.join(u, "nodes", "fraction", "mastery.json"), { _version: 17 });
  // Parent-only node: no in-edge, but declares an existing legal parent.
  await writeJson(path.join(u, "nodes", "decimal", "node.json"), {
    id: "decimal",
    label: "小数",
    parent: "math",
    children: [],
    relations: [],
    node_type: "knowledge",
    status: "unvisited",
  });
  await writeJson(path.join(u, "nodes", "decimal", "mastery.json"), { _version: 17 });
  await writeJson(path.join(u, "nodes", "link1", "node.json"), {
    id: "link1",
    label: "分数链接",
    parent: "math",
    children: [],
    relations: [],
    node_type: "knowledge",
    status: "unvisited",
    link_target: "fraction",
  });
  await writeJson(path.join(u, "nodes", "link1", "mastery.json"), { _version: 17 });
  await writeJson(path.join(u, "nodes", "_trash.json"), { entries: [] });
}

describe("T14 disk normalization (legacy raw map repair)", () => {
  let root: string;

  beforeEach(async () => {
    root = await fse.mkdtemp(path.join(os.tmpdir(), "kw-normalize-test-"));
    resetAllMapRuntimeStatesForTests();
  });

  afterEach(async () => {
    await removeDirWithRetry(root);
  });

  it("repairs parent mirrors, root sentinel, root ref/label and parent-only edges; result passes oracle", async () => {
    await seedLegacyRepairable(root);
    const u = path.join(root, "u1");
    const before = await readDiskState(root, "u1");
    assert.ok(before.violations.length > 0, "fixture must violate legacy invariants before repair");

    const plan = await planDiskNormalization(root, u);
    assert.equal(plan.status, "repairable", JSON.stringify(plan.issues));
    assert.ok(plan.repairs.some((r) => r.file.endsWith("nodes/math/node.json")));
    assert.ok(plan.repairs.some((r) => r.file.endsWith("nodes/fraction/node.json")));
    assert.ok(plan.repairs.some((r) => r.file.endsWith("map.json")));

    const result = await applyDiskNormalization(root, plan);
    assert.equal(result.committed, true);
    assert.ok(result.txId);

    const after = await assertValidMapDisk(root, "u1");
    assert.deepEqual(after.nodes.math?.parentField, undefined);
    assert.equal(after.nodes.fraction?.parentField, "math");
    assert.ok(after.nodes.math?.children.includes("decimal"));
    assert.deepEqual(after.rootEntries[0], { id: "math", label: "数学", ref: "nodes/math/node.json" });

    // Idempotent: nothing left to repair.
    const second = await planDiskNormalization(root, u);
    assert.equal(second.status, "clean", JSON.stringify(second));
  });

  it("blocks hard violations without writing anything", async () => {
    const u = path.join(root, "u1");
    const cases: Array<{ name: string; seed: (dir: string) => Promise<void>; code: string }> = [
      {
        name: "cycle",
        code: "CYCLE",
        seed: async (dir) => {
          await writeJson(path.join(dir, "map.json"), { id: "root", label: "r", children: [] });
          await writeJson(path.join(dir, "nodes", "a", "node.json"), { id: "a", label: "A", parent: "b", children: ["b"] });
          await writeJson(path.join(dir, "nodes", "b", "node.json"), { id: "b", label: "B", parent: "a", children: ["a"] });
        },
      },
      {
        name: "multi parent",
        code: "MULTI_PARENT",
        seed: async (dir) => {
          await writeJson(path.join(dir, "map.json"), {
            id: "root",
            label: "r",
            children: [{ id: "a", label: "A", ref: "nodes/a/node.json" }, { id: "b", label: "B", ref: "nodes/b/node.json" }],
          });
          await writeJson(path.join(dir, "nodes", "a", "node.json"), { id: "a", label: "A", children: ["x"] });
          await writeJson(path.join(dir, "nodes", "b", "node.json"), { id: "b", label: "B", children: ["x"] });
          await writeJson(path.join(dir, "nodes", "x", "node.json"), { id: "x", label: "X", parent: "a", children: [] });
        },
      },
      {
        name: "orphan",
        code: "ORPHAN",
        seed: async (dir) => {
          await writeJson(path.join(dir, "map.json"), { id: "root", label: "r", children: [] });
          await writeJson(path.join(dir, "nodes", "ghost", "node.json"), { id: "ghost", label: "G", children: [] });
        },
      },
      {
        name: "invalid link target",
        code: "LINK_TARGET_MISSING",
        seed: async (dir) => {
          await writeJson(path.join(dir, "map.json"), {
            id: "root",
            label: "r",
            children: [{ id: "l", label: "L", ref: "nodes/l/node.json" }],
          });
          await writeJson(path.join(dir, "nodes", "l", "node.json"), { id: "l", label: "L", link_target: "missing", children: [] });
        },
      },
      {
        name: "bad mastery",
        code: "BAD_MASTERY",
        seed: async (dir) => {
          await writeJson(path.join(dir, "map.json"), {
            id: "root",
            label: "r",
            children: [{ id: "a", label: "A", ref: "nodes/a/node.json" }],
          });
          await writeJson(path.join(dir, "nodes", "a", "node.json"), { id: "a", label: "A", children: [] });
          await fse.ensureDir(path.join(dir, "nodes", "a"));
          await fse.writeFile(path.join(dir, "nodes", "a", "mastery.json"), "{broken");
        },
      },
      {
        name: "parent mismatch",
        code: "PARENT_MISMATCH",
        seed: async (dir) => {
          await writeJson(path.join(dir, "map.json"), {
            id: "root",
            label: "r",
            children: [{ id: "math", label: "M", ref: "nodes/math/node.json" }],
          });
          await writeJson(path.join(dir, "nodes", "math", "node.json"), { id: "math", label: "M", children: ["x"] });
          await writeJson(path.join(dir, "nodes", "other", "node.json"), { id: "other", label: "O", children: [] });
          await writeJson(path.join(dir, "nodes", "x", "node.json"), { id: "x", label: "X", parent: "other", children: [] });
        },
      },
    ];

    for (const testCase of cases) {
      const dir = path.join(root, "case-" + testCase.name.replace(/\s+/g, "-"));
      await testCase.seed(dir);
      const userDirName = path.basename(dir);
      const beforeHash = await hashDirectoryTree(path.join(dir));
      const plan = await planDiskNormalization(root, dir);
      assert.equal(plan.status, "blocked", `${testCase.name}: expected blocked, got ${plan.status}`);
      assert.deepEqual(plan.repairs, [], `${testCase.name}: blocked plan must not propose repairs`);
      assert.ok(
        plan.issues.some((i) => i.code === testCase.code),
        `${testCase.name}: expected ${testCase.code}, got ${plan.issues.map((i) => i.code).join(",")}`,
      );
      await assert.rejects(() => applyDiskNormalization(root, plan));
      assert.deepEqual(await hashDirectoryTree(path.join(dir)), beforeHash, `${testCase.name}: no writes allowed`);
      void userDirName;
    }
  });

  it("returns unsupported for _migration_failed maps without writing", async () => {
    const u = path.join(root, "u1");
    await writeJson(path.join(u, "map.json"), { id: "root", label: "r", children: [], _migration_failed: true });
    const plan = await planDiskNormalization(root, u);
    assert.equal(plan.status, "unsupported");
    assert.ok(plan.issues.some((i) => i.code === "MIGRATION_FAILED"));
  });

  it("normalizeAllMaps repairs healthy legacy maps and isolates blocked ones", async () => {
    await seedLegacyRepairable(root);
    const blockedDir = path.join(root, "u2");
    await writeJson(path.join(blockedDir, "map.json"), { id: "root", label: "r", children: [] });
    await writeJson(path.join(blockedDir, "nodes", "ghost", "node.json"), { id: "ghost", label: "G", children: [] });

    const outcomes = await normalizeAllMaps(root);
    const u1 = outcomes.find((o) => o.mapDir === path.join(root, "u1"));
    const u2 = outcomes.find((o) => o.mapDir === path.join(root, "u2"));
    assert.ok(u1, JSON.stringify(outcomes));
    assert.equal(u1!.status, "repairable");
    assert.equal(u1!.committed, true);
    await assertValidMapDisk(root, "u1");
    assert.ok(u2, JSON.stringify(outcomes));
    assert.equal(u2!.status, "blocked");
    assert.equal(isMapIsolated(path.join(root, "u2")), true);
    assert.equal(isMapIsolated(path.join(root, "u1")), false);
  });
});
