/**
 * Stage 2 domain-mode concurrency checks (T01/T02/T03/T07/T08 subsets).
 * Enable domain coordinator only for this file via KW_CONCURRENCY_MODE=domain;
 * compat defaults are covered by the existing regression suites.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import os from "node:os";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService, RevisionConflictError } from "./map-service.js";
import { assertValidMapDisk } from "./concurrency/testing/disk-oracle.js";
import { resetAllMapRuntimeStatesForTests } from "./concurrency/runtime-state.js";
import { Gate } from "./concurrency/testing/barriers.js";

const prevMode = process.env.KW_CONCURRENCY_MODE;

describe("stage 2 domain coordinator concurrency", () => {
  let parent: string;
  let root: string;
  let alias: string;
  let a: MapService;
  let b: MapService;

  beforeEach(async () => {
    process.env.KW_CONCURRENCY_MODE = "domain";
    resetAllMapRuntimeStatesForTests();
    parent = await fse.mkdtemp(path.join(os.tmpdir(), "kw-stage2-domain-"));
    root = path.join(parent, "root");
    await fse.ensureDir(root);
    if (process.platform === "win32") {
      alias = root.toUpperCase();
    } else {
      alias = path.join(parent, "alias");
      await fse.symlink(root, alias, "dir");
    }
    a = new MapService(root);
    b = new MapService(alias);
    await a.initUser("u1", [
      { id: "math", label: "数学" },
      { id: "chinese", label: "语文" },
    ]);
  });

  afterEach(async () => {
    if (prevMode === undefined) delete process.env.KW_CONCURRENCY_MODE;
    else process.env.KW_CONCURRENCY_MODE = prevMode;
    resetAllMapRuntimeStatesForTests();
    await removeDirWithRetry(parent);
  });

  it("T07: two instances/aliases with the same expected_revision — only one commits", async () => {
    const baseline = a.getRevision("u1");
    const attempt = (svc: MapService, id: string) =>
      svc.withRevisionedWrite("u1", { expectedRevision: baseline, holderId: "t07" }, async () => {
        await new Promise((r) => setTimeout(r, 30));
        await svc.addNode("u1", "math", { id, label: id.toUpperCase() });
      });

    const results = await Promise.allSettled([attempt(a, "n1"), attempt(b, "n2")]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    assert.equal(fulfilled.length, 1, JSON.stringify(results));
    assert.equal(rejected.length, 1);
    assert.ok(rejected[0]!.reason instanceof RevisionConflictError);
    assert.equal(rejected[0]!.reason.currentRevision, baseline + 1);
    assert.equal(a.getRevision("u1"), baseline + 1);

    // Loser re-reads the revision and retries successfully.
    const fresh = b.getRevision("u1");
    const retryId = results[0]!.status === "fulfilled" ? "n2" : "n1";
    await b.withRevisionedWrite("u1", { expectedRevision: fresh, holderId: "t07" }, async () => {
      await b.addNode("u1", "math", { id: retryId, label: retryId.toUpperCase() });
    });
    assert.equal(a.getRevision("u1"), baseline + 2);
    await assertValidMapDisk(root, "u1");
  });

  it("T02: four concurrent appends under the same parent all commit without duplicates", async () => {
    const ids = ["child-a", "child-b", "child-c", "child-d"];
    const services = [a, b, a, b];
    await Promise.all(
      services.map((svc, i) => svc.addNode("u1", "math", { id: ids[i]!, label: `子${i}` })),
    );
    const map = await a.readFullMap("u1");
    const children = map.nodes.math!.children;
    assert.equal(children.length, 4);
    assert.deepEqual([...children].sort(), [...ids].sort());
    for (const id of children) {
      assert.equal(map.nodes[id]!.parent, "math");
    }
    await assertValidMapDisk(root, "u1");
  });

  it("T03: concurrent opposite moves — one succeeds, the cycle-creating one is rejected", async () => {
    await a.addNode("u1", "math", { id: "x", label: "X" });
    const results = await Promise.allSettled([
      a.moveNode("u1", "x", "chinese"),
      b.moveNode("u1", "chinese", "x"),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    assert.equal(fulfilled.length, 1, JSON.stringify(results));
    assert.equal(rejected.length, 1);
    assert.match(String(rejected[0]!.reason?.message ?? rejected[0]!.reason), /cycle/);
    await assertValidMapDisk(root, "u1");
  });

  it("T01: concurrent status edit and move both succeed and preserve each other's fields", async () => {
    await a.addNode("u1", "math", { id: "x", label: "X" });
    await Promise.all([
      a.updateNodeStatus("u1", "x", "mastered"),
      b.moveNode("u1", "x", "chinese"),
    ]);
    const node = await a.readNode("u1", "x");
    assert.equal(node.status, "mastered");
    assert.equal(node.parent, "chinese");
    const full = await a.readFullMap("u1");
    assert.ok(full.nodes.chinese!.children.includes("x"));
    assert.ok(!full.nodes.math!.children.includes("x"));
    await assertValidMapDisk(root, "u1");
  });

  it("T04: root label rename and add-child interleave; root mirror stays consistent", async () => {
    await Promise.all([
      a.renameNodeLabel("u1", "math", "数学改名"),
      b.addNode("u1", "math", { id: "math-new", label: "新子" }),
    ]);
    const state = await assertValidMapDisk(root, "u1");
    assert.equal(state.rootEntries.find((e) => e.id === "math")?.label, "数学改名");
    assert.ok(state.nodes.math?.children.includes("math-new"));
  });

  it("T08: a reader waits while a writer holds the exclusive gate (no torn half-publication)", async () => {
    const gate = new Gate("after-update");
    let releaseWriter!: () => void;
    const writerDone = new Promise<void>((resolve) => {
      releaseWriter = resolve;
    });
    const writer = a.withWriteLock("u1", async () => {
      await a.updateNodeStatus("u1", "math", "mastered");
      await gate.pause();
      await writerDone;
    });
    await gate.waitArrival();

    let readSettled = false;
    const read = b.readFullMap("u1").then((map) => {
      readSettled = true;
      return map;
    });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(readSettled, false, "reader must wait for the publisher to leave the critical section");

    gate.release();
    releaseWriter();
    await writer;
    const map = await read;
    assert.equal(map.nodes.math?.status, "mastered");
    assert.equal(readSettled, true);
  });
});
