import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import test from "node:test";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const require = createRequire(import.meta.url);
const storeModule = require(path.join(ROOT, "dep-map/viewer/core/graph-store.js"));

test("new and generated node IDs use lowercase letters and hyphens", () => {
  const store = storeModule.createStore({ defaultSubject: "mathematics" });

  assert.equal(store.addNode({ id: "new-node", name: "New node" }).ok, true);
  for (const id of ["math.ms.new", "math-2", "Math", "math2"]) {
    const result = store.addNode({ id, name: id });
    assert.equal(result.code, "BAD_ID", id);
    assert.equal(result.message, "ID 必须由小写字母组成，并用单个短横线分隔");
  }

  assert.equal(store.uniqueId("new-node"), "new-node-a");
  assert.equal(store.uniqueId("math.ms.topic"), "math-ms-topic");
});

test("import preserves existing namespaced knowledge IDs", () => {
  const store = storeModule.createStore({ defaultSubject: "mathematics" });
  const result = store.importData({
    nodes: [{ id: "math.ms.counting", name: "Counting", type: "concept" }],
    edges: [],
  });

  assert.equal(result.ok, true);
  assert.equal(store.toPlain().nodes[0].id, "math.ms.counting");
});

test("the published graph remains editable after strict validation of new IDs", () => {
  const graph = JSON.parse(fs.readFileSync(path.join(ROOT, "dep-map/data/graph.json"), "utf8"));
  const store = storeModule.createStore({ defaultSubject: "mathematics" });
  const imported = store.importData(graph);

  assert.equal(imported.ok, true);
  assert.equal(imported.nodeCount, graph.nodes.length);
  const newId = store.uniqueId("dep-map-new-node");
  assert.match(newId, /^[a-z]+(-[a-z]+)*$/);
  assert.equal(store.addNode({ id: newId, name: "New node" }).ok, true);
});

test("mathx reports graph counts when run from the repository root", () => {
  const graph = JSON.parse(fs.readFileSync(path.join(ROOT, "dep-map/data/graph.json"), "utf8"));
  const mathIds = new Set(graph.nodes.filter((node) => node.subject === "mathematics").map((node) => node.id));
  const mathEdgeCount = graph.edges.filter((edge) => mathIds.has(edge.from) && mathIds.has(edge.to)).length;
  const result = spawnSync(
    process.execPath,
    [path.join(ROOT, "plan/tmp/mathx.mjs")],
    { cwd: ROOT, encoding: "utf8" },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.split(/\r?\n/)[0], `math nodes ${mathIds.size} math edges ${mathEdgeCount}`);
});

test("math dependency analysis handles prerequisites from another subject", (t) => {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dep-map-analysis-"));
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));

  const analyzerDir = path.join(fixtureRoot, "plan/math-dependency-plan");
  const graphDir = path.join(fixtureRoot, "dep-map/data");
  fs.mkdirSync(analyzerDir, { recursive: true });
  fs.mkdirSync(graphDir, { recursive: true });
  fs.copyFileSync(
    path.join(ROOT, "plan/math-dependency-plan/analyze.mjs"),
    path.join(analyzerDir, "analyze.mjs"),
  );
  fs.writeFileSync(path.join(graphDir, "graph.json"), JSON.stringify({
    nodes: [
      { id: "physics-base", name: "Physics base", type: "concept", subject: "physics", level: "middle-school" },
      { id: "math-target", name: "Math target", type: "concept", subject: "mathematics", level: "middle-school" },
    ],
    edges: [{ from: "physics-base", to: "math-target", type: "required" }],
  }));

  const result = spawnSync(
    process.execPath,
    [path.join(analyzerDir, "analyze.mjs"), "mathematics"],
    { cwd: fixtureRoot, encoding: "utf8" },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /physics -> mathematics: 1/);
});
