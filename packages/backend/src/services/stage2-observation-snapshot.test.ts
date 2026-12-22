import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import os from "node:os";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "./map-service.js";
import {
  checkNodeObservation,
  recordNodeObservation,
} from "./map/observation-tokens.js";
import { resetAllMapRuntimeStatesForTests } from "./concurrency/runtime-state.js";

const prevMode = process.env.KW_CONCURRENCY_MODE;

describe("stage 2 MapService observation snapshots and node generations", () => {
  let root: string;
  let svc: MapService;

  beforeEach(async () => {
    process.env.KW_CONCURRENCY_MODE = "domain";
    root = await fse.mkdtemp(path.join(os.tmpdir(), "kw-stage2-observation-"));
    resetAllMapRuntimeStatesForTests();
    svc = new MapService(root);
    await svc.initUser("u1", [
      { id: "math", label: "数学" },
      { id: "chinese", label: "语文" },
    ]);
    await svc.addNode("u1", "math", { id: "x", label: "节点X" });
  });

  afterEach(async () => {
    if (prevMode === undefined) delete process.env.KW_CONCURRENCY_MODE;
    else process.env.KW_CONCURRENCY_MODE = prevMode;
    resetAllMapRuntimeStatesForTests();
    await removeDirWithRetry(root);
  });

  it("returns v1c/v1s tokens with identity generations and detects content/structure drift", async () => {
    const observed = await svc.getNodeObservation("u1", "x");
    assert.ok(observed.content.startsWith("v1c:"));
    assert.ok(observed.structure.startsWith("v1s:"));
    assert.ok(observed.nodeIncarnation >= 1);
    assert.equal(observed.mapIncarnation, 0);
    const record = recordNodeObservation(observed);

    // Content update: C stale, S still fresh.
    await svc.updateNodeStatus("u1", "x", "mastered");
    const afterStatus = await svc.getNodeObservation("u1", "x");
    const cCheck = checkNodeObservation(record, afterStatus, ["C"]);
    assert.equal(cCheck.ok, false);
    if (!cCheck.ok) assert.equal(cCheck.domain, "C");
    assert.deepEqual(checkNodeObservation(record, afterStatus, ["S"]), { ok: true });

    // Move changes parent edge (S) while C stays equal to the post-status snapshot.
    const beforeMove = recordNodeObservation(afterStatus);
    await svc.moveNode("u1", "x", "chinese");
    const afterMove = await svc.getNodeObservation("u1", "x");
    const sCheck = checkNodeObservation(beforeMove, afterMove, ["S"]);
    assert.equal(sCheck.ok, false);
    if (!sCheck.ok) assert.equal(sCheck.domain, "S");
    assert.deepEqual(checkNodeObservation(beforeMove, afterMove, ["C"]), { ok: true });
  });

  it("bumps node incarnation on delete/re-create and delete/restore even with identical bytes", async () => {
    const before = await svc.getNodeObservation("u1", "x");
    await svc.deleteNode("u1", "x");
    await svc.addNode("u1", "math", { id: "x", label: "节点X" });
    const afterRecreate = await svc.getNodeObservation("u1", "x");
    assert.ok(afterRecreate.nodeIncarnation > before.nodeIncarnation);
    const checkRecreate = checkNodeObservation(recordNodeObservation(before), afterRecreate, ["C", "S"]);
    assert.equal(checkRecreate.ok, false);
    if (!checkRecreate.ok) {
      assert.equal(checkRecreate.code, "STALE_VERSION");
      assert.equal(checkRecreate.domain, "IDENTITY");
    }

    const beforeRestore = await svc.getNodeObservation("u1", "x");
    await svc.deleteNode("u1", "x");
    await svc.restoreNode("u1", "x");
    const afterRestore = await svc.getNodeObservation("u1", "x");
    assert.ok(afterRestore.nodeIncarnation > beforeRestore.nodeIncarnation);
    assert.equal(
      checkNodeObservation(recordNodeObservation(beforeRestore), afterRestore, ["C"]).ok,
      false,
    );
  });

  it("bumps old/new identity on rename-id and rejects the old observation", async () => {
    const before = await svc.getNodeObservation("u1", "x");
    await svc.renameNodeId("u1", "x", "y");
    const after = await svc.getNodeObservation("u1", "y");
    assert.ok(after.nodeIncarnation >= 1);
    assert.equal(after.nodeId, "y");
    const check = checkNodeObservation(recordNodeObservation(before), after, ["C"]);
    assert.equal(check.ok, false);
    if (!check.ok) assert.equal(check.domain, "IDENTITY");
  });

  it("getNodeObservation fails loudly on malformed raw node/mastery data", async () => {
    const masteryPath = path.join(root, "u1", "nodes", "x", "mastery.json");
    await fse.writeFile(masteryPath, "{broken");
    await assert.rejects(() => svc.getNodeObservation("u1", "x"), /raw mastery JSON invalid/);
  });
});
