import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import os from "node:os";
import path from "node:path";
import { removeDirWithRetry } from "../../../_test-utils.js";
import {
  assertValidMapDisk,
  diffTreeHashes,
  hashDirectoryTree,
  readDiskState,
} from "./disk-oracle.js";

/** Build a small valid V0-style map on disk using raw fs only. */
async function seedValidMap(root: string, userId: string): Promise<void> {
  const userDir = path.join(root, userId);
  const mathDir = path.join(userDir, "nodes", "math");
  const fracDir = path.join(userDir, "nodes", "math-fraction");
  const linkDir = path.join(userDir, "nodes", "math-frac-link");
  await fse.ensureDir(mathDir);
  await fse.ensureDir(fracDir);
  await fse.ensureDir(linkDir);
  await fse.ensureDir(path.join(userDir, "nodes", "_trash"));
  await fse.writeJson(path.join(userDir, "map.json"), {
    id: "root",
    label: "知识地图",
    children: [{ id: "math", label: "数学", ref: "nodes/math/node.json" }],
    _version: 17,
  });
  await fse.writeJson(path.join(mathDir, "node.json"), {
    id: "math",
    label: "数学",
    children: ["math-fraction"],
    relations: [],
    node_type: "knowledge",
    status: "unvisited",
    link_target: undefined,
    _version: 17,
  });
  await fse.writeJson(path.join(fracDir, "node.json"), {
    id: "math-fraction",
    label: "分数",
    parent: "math",
    children: [],
    relations: [],
    node_type: "knowledge",
    status: "unvisited",
    _version: 17,
  });
  await fse.writeJson(path.join(linkDir, "node.json"), {
    id: "math-frac-link",
    label: "分数链接",
    parent: "math",
    children: [],
    relations: [],
    node_type: "knowledge",
    status: "unvisited",
    link_target: "math-fraction",
    _version: 17,
  });
  // Include the link as a child of math so it has exactly one parent edge.
  const mathPath = path.join(mathDir, "node.json");
  const math = await fse.readJson(mathPath);
  math.children.push("math-frac-link");
  await fse.writeJson(mathPath, math);
  await fse.writeJson(path.join(userDir, "nodes", "_trash.json"), { entries: [] });
}

describe("stage 0 independent disk oracle", () => {
  let root: string;
  const USER = "u1";

  beforeEach(async () => {
    root = await fse.mkdtemp(path.join(os.tmpdir(), "kw-oracle-test-"));
    await seedValidMap(root, USER);
  });

  afterEach(async () => {
    await removeDirWithRetry(root);
  });

  it("accepts a conforming map and reports zero violations", async () => {
    const state = await assertValidMapDisk(root, USER);
    assert.equal(state.violations.length, 0);
    assert.deepEqual(state.liveDirs, ["math", "math-frac-link", "math-fraction"]);
  });

  it("detects duplicate parents and missing parent edges", async () => {
    const userDir = path.join(root, USER);
    const mapPath = path.join(userDir, "map.json");
    const map = await fse.readJson(mapPath);
    map.children.push({ id: "math-fraction", label: "分数", ref: "nodes/math-fraction/node.json" });
    await fse.writeJson(mapPath, map);
    const state = await readDiskState(root, USER);
    assert.ok(state.violations.some((v) => v.includes("math-fraction") && v.includes("parent")));
  });

  it("detects a soft link that is not a leaf or points to a missing/link target", async () => {
    const linkDir = path.join(root, USER, "nodes", "math-frac-link");
    await fse.writeJson(path.join(linkDir, "node.json"), {
      id: "math-frac-link",
      label: "分数链接",
      parent: "math",
      children: ["math-fraction"],
      link_target: "math-frac-link",
      _version: 17,
    });
    const state = await readDiskState(root, USER);
    assert.ok(state.violations.some((v) => v.includes("soft link math-frac-link must be a leaf")));
    assert.ok(state.violations.some((v) => v.includes("points to itself")));
    assert.ok(state.violations.some((v) => v.includes("multiple parents") || v.includes("more than once")));
  });

  it("detects trash/live mismatches", async () => {
    const userDir = path.join(root, USER);
    await fse.writeJson(path.join(userDir, "nodes", "_trash.json"), {
      entries: [{ id: "math-fraction", label: "分数", deleted_at: new Date().toISOString() }],
    });
    const state = await readDiskState(root, USER);
    assert.ok(state.violations.some((v) => v.includes("both live and in trash")));
    assert.ok(state.violations.some((v) => v.includes("no _trash/math-fraction dir")));
  });

  it("self-check: parent field mirror and label mirror violations are detected", async () => {
    const userDir = path.join(root, USER);
    const fracPath = path.join(userDir, "nodes", "math-fraction", "node.json");
    const raw = await fse.readJson(fracPath);
    delete raw.parent;
    raw.label = "改名";
    await fse.writeJson(fracPath, raw);
    // Root entry label mirror is checked against the root child node (math).
    const mathPath = path.join(userDir, "nodes", "math", "node.json");
    const mathRaw = await fse.readJson(mathPath);
    mathRaw.label = "数学改名";
    await fse.writeJson(mathPath, mathRaw);
    const state = await readDiskState(root, USER);
    assert.ok(state.violations.some((v) => v.includes("parent field") && v.includes("math-fraction")));
    assert.ok(state.violations.some((v) => v.includes("root entry math") && v.includes("label")));
  });

  it("hashDirectoryTree + diffTreeHashes detect zero vs nonzero writes", async () => {
    const before = await hashDirectoryTree(path.join(root, USER));
    await fse.writeFile(path.join(root, USER, "nodes", "math-fraction", "page.html"), "<html></html>");
    const after = await hashDirectoryTree(path.join(root, USER));
    const diff = diffTreeHashes(before, after);
    assert.deepEqual(diff.added, ["nodes/math-fraction/page.html"]);
    assert.deepEqual(diff.changed, []);
    assert.deepEqual(diff.removed, []);
  });
});
