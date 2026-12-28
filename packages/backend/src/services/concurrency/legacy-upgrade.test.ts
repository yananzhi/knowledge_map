import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import fse from "fs-extra";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";
import { createApp } from "../../app.js";
import { config } from "../../config.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import { createTwoMapsV1 } from "../../test-cases/_fixtures/multi-map/fixtures.js";
import { runStartupMaintenance } from "../knowledge-maps/startup-maintenance.js";
import { resolveInternalPaths } from "./internal-paths.js";
import { persistMapIsolation } from "./isolation.js";
import { getConcurrencyMode } from "./mode.js";
import { getMapIsolation, resetAllMapRuntimeStatesForTests } from "./runtime-state.js";
import { startConcurrencyRuntime, stopConcurrencyRuntime } from "./startup.js";
import { planDiskNormalization } from "./disk-normalizer.js";

function rootEntry(id: string) {
  return { id, label: id, ref: `nodes/${id}/node.json` };
}

const pageMarker = "<html>legacy page retains its URL</html>";
const vizMarker = "<html>auxiliary visualization retains its URL</html>";

async function seedV17(root: string) {
  const { mapA, mapB } = await createTwoMapsV1(root, "default");
  const nodeDir = (id: string) => path.join(mapA.dir, "nodes", id);
  await fse.writeJson(path.join(mapA.dir, "map.json"), {
    id: "root",
    label: "Legacy map",
    _version: 17,
    children: [rootEntry("left"), rootEntry("right")],
  });
  async function seedNode(id: string, children: string[], parent?: string) {
    await fse.outputJson(path.join(nodeDir(id), "node.json"), {
      id, label: id, children, parent, _version: 17,
    });
    await fse.outputJson(path.join(nodeDir(id), "mastery.json"), {
      mastery: "need_review", _version: 17,
    });
  }
  await seedNode("left", ["shared-2"]);
  await seedNode("right", ["shared-2"]);
  await seedNode("shared-2", [], "right");
  await seedNode("multi-node", []);
  for (const parent of ["left", "right"]) {
    const file = path.join(nodeDir(parent), "node.json");
    const node: { children: string[] } = await fse.readJson(file);
    await fse.writeJson(file, { ...node, children: [...node.children, "multi-node"] });
  }
  await seedNode("function", []);
  await fse.outputFile(path.join(nodeDir("shared-2"), "lesson.html"), pageMarker);
  await fse.outputFile(path.join(nodeDir("viz-only"), "viz", "figure.html"), vizMarker);
  return { mapA, mapB, nodeDir };
}

describe("versioned migration before concurrency startup", () => {
  let root: string;
  const previousMode = process.env.KW_CONCURRENCY_MODE;
  const previousAuth = { ...config.auth };

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "kw-legacy-upgrade-"));
    process.env.KW_CONCURRENCY_MODE = "domain";
    Object.assign(config.auth, { username: "", password: "" });
  });

  afterEach(async () => {
    await stopConcurrencyRuntime(root);
    resetAllMapRuntimeStatesForTests();
    await removeDirWithRetry(root);
    if (previousMode === undefined) delete process.env.KW_CONCURRENCY_MODE;
    else process.env.KW_CONCURRENCY_MODE = previousMode;
    Object.assign(config.auth, previousAuth);
  });

  it("upgrades V17 before serving the old map and preserves URLs and both parent placements", async () => {
    const { mapA, mapB, nodeDir } = await seedV17(root);
    await persistMapIsolation(resolveInternalPaths(root), mapA.dir, {
      txId: "normalizer",
      reason: "disk normalization blocked: INVALID_ID,MULTI_PARENT,ORPHAN,NODE_UNREADABLE",
      at: new Date().toISOString(),
    });
    resetAllMapRuntimeStatesForTests();
    await startConcurrencyRuntime(root);
    await runStartupMaintenance(root);

    const app = await createApp({ dataDir: root });
    try {
      const prefix = `/api/users/default/maps/${mapA.id}`;
      const mapReply = await app.inject(`${prefix}/map`);
      assert.equal(mapReply.statusCode, 200, mapReply.body);
      const map = mapReply.json<{
        _version: number;
        nodes: Record<string, { parent?: string; children: string[]; link_target?: string; mastery?: string }>;
      }>();
      assert.equal(map._version, CURRENT_DATA_VERSION);
      assert.equal(getConcurrencyMode(), "domain");
      assert.equal(getMapIsolation(mapA.dir), null);
      assert.equal(map.nodes["shared-2"]?.parent, "right");
      assert.equal(map.nodes["shared-2"]?.mastery, "need_review");
      assert.ok(map.nodes.right?.children.includes("shared-2"));
      const aliasId = map.nodes.left?.children[0];
      assert.ok(aliasId);
      assert.equal(map.nodes[aliasId]?.link_target, "shared-2");
      assert.equal(map.nodes["multi-node"]?.parent, "left");
      assert.ok(map.nodes.right?.children.some(id => map.nodes[id]?.link_target === "multi-node"));
      const recoveredParent = map.nodes.function?.parent;
      assert.ok(recoveredParent);
      assert.ok(map.nodes[recoveredParent]?.children.includes("function"));
      const page = await app.inject(`${prefix}/pages/shared-2/lesson.html`);
      assert.equal(page.statusCode, 200);
      assert.equal(page.body, pageMarker);
      const viz = await app.inject(`${prefix}/pages/viz-only/viz/figure.html`);
      assert.equal(viz.statusCode, 200);
      assert.equal(viz.body, vizMarker);
      assert.equal(await fse.readFile(path.join(nodeDir("viz-only"), "viz", "figure.html"), "utf8"), vizMarker);
      assert.equal((await app.inject(`/api/users/default/maps/${mapB.id}/map`)).statusCode, 200);
      assert.equal((await planDiskNormalization(root, mapA.dir)).status, "clean");
    } finally {
      await app.close();
    }

    const beforeRestart = await fse.readFile(path.join(mapA.dir, "map.json"));
    await stopConcurrencyRuntime(root);
    resetAllMapRuntimeStatesForTests();
    await startConcurrencyRuntime(root);
    const restarted = await runStartupMaintenance(root);
    assert.equal(restarted.mapUpgrades.find(entry => entry.mapId === mapA.id)?.fromVersion, CURRENT_DATA_VERSION);
    assert.deepEqual(await fse.readFile(path.join(mapA.dir, "map.json")), beforeRestart);
  });

  it("keeps a blocked legacy migration readable while preserving real transaction isolation", async () => {
    const { mapA, mapB, nodeDir } = await seedV17(root);
    const file = path.join(nodeDir("loop-first"), "node.json");
    await fse.outputJson(file, { id: "loop-first", label: "Cycle A", parent: "loop-second", children: [] });
    await fse.outputJson(path.join(nodeDir("loop-second"), "node.json"), {
      id: "loop-second", label: "Cycle B", parent: "loop-first", children: [],
    });
    const original = await fse.readFile(file);
    await persistMapIsolation(resolveInternalPaths(root), mapB.dir, {
      txId: "tx-interrupted",
      reason: "transaction could not be recovered",
      at: new Date().toISOString(),
    });
    resetAllMapRuntimeStatesForTests();
    await startConcurrencyRuntime(root);
    const maintenance = await runStartupMaintenance(root);
    const upgrade = maintenance.mapUpgrades.find(entry => entry.mapId === mapA.id);
    assert.equal(upgrade?.success, false);
    assert.equal(getConcurrencyMode(), "compat");
    assert.deepEqual(await fse.readFile(file), original);
    assert.equal(getMapIsolation(mapA.dir), null);
    assert.equal(getMapIsolation(mapB.dir)?.txId, "tx-interrupted");
    const app = await createApp({ dataDir: root });
    try {
      assert.equal((await app.inject(`/api/users/default/maps/${mapA.id}/map`)).statusCode, 200);
      assert.equal((await app.inject(`/api/users/default/maps/${mapB.id}/map`)).statusCode, 500);
    } finally {
      await app.close();
    }
  });
});
