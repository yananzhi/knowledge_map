import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import os from "node:os";
import path from "node:path";
import { removeDirWithRetry } from "../../_test-utils.js";
import { MapService } from "../map-service.js";
import { MapIsolatedError, RecoveryUnresolvedError } from "./errors.js";
import { assertValidMapDisk } from "./testing/disk-oracle.js";
import {
  completeConcurrencyStartup,
  getConcurrencyRuntime,
  releaseAllConcurrencyRuntimes,
  startConcurrencyRuntime,
  stopConcurrencyRuntime,
} from "./startup.js";
import { resolveInternalPaths } from "./internal-paths.js";
import { markMapIsolated, clearMapIsolation } from "./runtime-state.js";
import { defaultOwnerDir } from "./process-ownership.js";

describe("stage 1 MapService integration (shared revision / isolation / transactional initUser)", () => {
  let root: string;

  beforeEach(async () => {
    root = await fse.mkdtemp(path.join(os.tmpdir(), "kw-stage1-map-"));
  });

  afterEach(async () => {
    await clearMapIsolation(path.join(root, "u1"));
    await removeDirWithRetry(root);
  });

  it("initUser is one transaction, satisfies the disk oracle, and starts at revision 0", async () => {
    const svc = new MapService(root);
    await svc.initUser("u1", [
      { id: "math", label: "数学" },
      { id: "chinese", label: "语文" },
    ]);
    await assertValidMapDisk(root, "u1");
    assert.equal(svc.getRevision("u1"), 0);
    // No pending internal journal/staging remains.
    const paths = resolveInternalPaths(root);
    assert.deepEqual(await fse.readdir(paths.journalRoot).catch(() => []), []);
    assert.deepEqual(await fse.readdir(paths.stagingRoot).catch(() => []), []);
  });

  it("two MapService instances on the same data root share one revision counter", async () => {
    const a = new MapService(root);
    const b = new MapService(root);
    await a.initUser("u1", [{ id: "math", label: "数学" }]);
    assert.equal(b.getRevision("u1"), 0);
    a.bumpRevision("u1");
    assert.equal(a.getRevision("u1"), 1);
    assert.equal(b.getRevision("u1"), 1);
    b.bumpRevision("u1");
    assert.equal(a.getRevision("u1"), 2);
  });

  it("isolated maps reject reads and writes with MAP_ISOLATED but other maps keep working", async () => {
    const svc = new MapService(root);
    await svc.initUser("u1", [{ id: "math", label: "数学" }]);
    await svc.initUser("u2", [{ id: "math", label: "数学" }]);
    markMapIsolated(path.join(root, "u1"), {
      txId: "tx-test-iso",
      reason: "simulated failure",
      at: new Date().toISOString(),
    });
    await assert.rejects(() => svc.readMap("u1"), (err: unknown) => {
      assert.ok(err instanceof MapIsolatedError);
      assert.equal(err.code, "MAP_ISOLATED");
      assert.equal(err.operationId, "tx-test-iso");
      return true;
    });
    await assert.rejects(() => svc.readFullMap("u1"), (err: unknown) => err instanceof MapIsolatedError);
    await assert.rejects(() => svc.addNode("u1", "math", { id: "child", label: "子" }), (err: unknown) => err instanceof MapIsolatedError);
    // Unrelated map continues serving.
    const map2 = await svc.readFullMap("u2");
    assert.equal(map2.nodes.math?.label, "数学");
    clearMapIsolation(path.join(root, "u1"));
    const map1 = await svc.readFullMap("u1");
    assert.equal(map1.nodes.math?.label, "数学");
  });
});

describe("stage 1 startup runtime wiring", () => {
  let root: string;

  beforeEach(async () => {
    root = await fse.mkdtemp(path.join(os.tmpdir(), "kw-stage1-startup-"));
  });

  afterEach(async () => {
    await releaseAllConcurrencyRuntimes();
    await removeDirWithRetry(root);
  });

  it("recovers journals before reporting ready, holds ownership, and releases cleanly", async () => {
    const svc = new MapService(root);
    await svc.initUser("u1", [{ id: "math", label: "数学" }]);
    // Simulate a leftover prepared-only transaction from a hard-killed process.
    const paths = resolveInternalPaths(root);
    await fse.ensureDir(path.join(paths.journalRoot, "tx-stale"));
    await fse.ensureDir(path.join(paths.stagingRoot, "tx-stale", "payload"));
    await fse.writeFile(
      path.join(paths.journalRoot, "tx-stale", "manifest.json"),
      JSON.stringify({
        version: 1,
        txId: "tx-stale",
        createdAt: new Date().toISOString(),
        label: null,
        maps: ["u1"],
        steps: [],
      }),
    );

    const runtime = await startConcurrencyRuntime(root);
    assert.equal(runtime.recovery.rolledBack.includes("tx-stale"), true);
    assert.equal(getConcurrencyRuntime(root)?.dataRoot, runtime.dataRoot);
    // Same-process second start returns the same runtime (idempotent).
    const again = await startConcurrencyRuntime(root);
    assert.equal(again, runtime);
    // Ownership is actually held on disk while running.
    assert.equal(await fse.pathExists(path.join(defaultOwnerDir(root), "owner.json")), true);
    await stopConcurrencyRuntime(root);
    assert.equal(await fse.pathExists(defaultOwnerDir(root)), false);
  });

  it("fails startup loudly on an unreadable DECIDED journal and releases ownership", async () => {
    const paths = resolveInternalPaths(root);
    await fse.ensureDir(path.join(paths.journalRoot, "tx-bad"));
    await fse.writeFile(path.join(paths.journalRoot, "tx-bad", "manifest.json"), "{broken");
    await fse.writeFile(path.join(paths.journalRoot, "tx-bad", "DECIDED.json"), "{}");
    await assert.rejects(
      () => startConcurrencyRuntime(root),
      (err: unknown) => err instanceof RecoveryUnresolvedError,
    );
    assert.equal(getConcurrencyRuntime(root), null);
    assert.equal(await fse.pathExists(defaultOwnerDir(root)), false);
  });

  it("domain mode runs disk normalization at startup and isolates blocked maps", async () => {
    const svc = new MapService(root);
    await svc.initUser("u1", [{ id: "math", label: "数学" }]);
    // Introduce a legacy missing parent mirror on a child node.
    const childDir = path.join(root, "u1", "nodes", "fraction");
    await fse.ensureDir(childDir);
    await fse.writeFile(
      path.join(childDir, "node.json"),
      JSON.stringify({ id: "fraction", label: "分数", children: [], relations: [] }, null, 2),
    );
    const mathPath = path.join(root, "u1", "nodes", "math", "node.json");
    const math = await fse.readJson(mathPath);
    math.children = ["fraction"];
    await fse.writeJson(mathPath, math);

    const prev = process.env.KW_CONCURRENCY_MODE;
    process.env.KW_CONCURRENCY_MODE = "domain";
    try {
      await startConcurrencyRuntime(root);
      const normalizations = await completeConcurrencyStartup(root);
      assert.equal(normalizations.length, 1);
      assert.equal(normalizations[0]?.committed, true);
      await assertValidMapDisk(root, "u1");
    } finally {
      if (prev === undefined) delete process.env.KW_CONCURRENCY_MODE;
      else process.env.KW_CONCURRENCY_MODE = prev;
    }
  });
});
