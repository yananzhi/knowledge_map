import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import os from "node:os";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService, HasReferrersError } from "./map-service.js";
import { deleteNodeWithOperation } from "./map/node-delete-operation.js";
import { resetAllMapRuntimeStatesForTests } from "./concurrency/runtime-state.js";
import { checkNodeObservation, recordNodeObservation } from "./map/observation-tokens.js";

const prevMode = process.env.KW_CONCURRENCY_MODE;

describe("stage 2 T05/T06 lifecycle and delete confirmation contracts", () => {
  let root: string;
  let svc: MapService;

  beforeEach(async () => {
    process.env.KW_CONCURRENCY_MODE = "domain";
    root = await fse.mkdtemp(path.join(os.tmpdir(), "kw-stage2-t05-"));
    resetAllMapRuntimeStatesForTests();
    svc = new MapService(root);
    await svc.initUser("u1", [
      { id: "math", label: "数学" },
      { id: "chinese", label: "语文" },
    ]);
  });

  afterEach(async () => {
    if (prevMode === undefined) delete process.env.KW_CONCURRENCY_MODE;
    else process.env.KW_CONCURRENCY_MODE = prevMode;
    resetAllMapRuntimeStatesForTests();
    await removeDirWithRetry(root);
  });

  it("T05: HTML written before delete lands in trash; write after delete is rejected without resurrection", async () => {
    await svc.addNode("u1", "math", { id: "leaf", label: "叶子" });
    await svc.addHtmlFile("u1", "leaf", "leaf.html", "<html><body><p>新内容v1</p></body></html>");
    await svc.deleteNode("u1", "leaf", { force: true });
    assert.ok(
      (await fse.readFile(path.join(root, "u1", "nodes", "_trash", "leaf", "leaf.html"), "utf-8")).includes("新内容v1"),
    );

    // Delete-first, then write: rejected, no live directory / trash entry is created.
    await assert.rejects(
      () => svc.addHtmlFile("u1", "leaf", "leaf.html", "<html><body><p>复活</p></body></html>"),
      /does not exist/,
    );
    assert.equal(await fse.pathExists(path.join(root, "u1", "nodes", "leaf")), false);
    await assert.rejects(
      () => svc.writeQuizEvaluation("u1", "leaf", {
        _version: 1,
        parent_node_id: "math",
        html_file: "leaf.html",
        evaluation: {
          correct_ratio: 0,
          summary: "x",
          question_results: [],
          weak_points: [],
          strong_points: [],
        },
        submitted_answers: [],
        taken_at: new Date().toISOString(),
        attempt_count: 1,
      } as never),
      /does not exist/,
    );
    assert.equal(await fse.pathExists(path.join(root, "u1", "nodes", "leaf")), false);
  });

  it("T05: delete -> permanentDelete -> recreate same ID gives a new generation and invalidates old observation", async () => {
    await svc.addNode("u1", "math", { id: "same", label: "同字节节点" });
    const oldObservation = recordNodeObservation(await svc.getNodeObservation("u1", "same"));
    await svc.deleteNode("u1", "same", { force: true });
    assert.equal(await svc.permanentDelete("u1", "same"), true);
    assert.equal(await fse.pathExists(path.join(root, "u1", "nodes", "_trash", "same")), false);

    await svc.addNode("u1", "math", { id: "same", label: "同字节节点" });
    const newObservation = await svc.getNodeObservation("u1", "same");
    assert.ok(newObservation.nodeIncarnation > oldObservation.nodeIncarnation);
    const check = checkNodeObservation(oldObservation, newObservation, ["C", "S"]);
    assert.equal(check.ok, false);
    if (!check.ok) {
      assert.equal(check.code, "STALE_VERSION");
      assert.equal(check.domain, "IDENTITY");
    }
  });

  it("readFullMap is a pure read; concurrent ensureUserInitialized creates the default map once", async () => {
    await fse.remove(path.join(root, "fresh-user"));
    await assert.rejects(() => svc.readFullMap("fresh-user"), /not initialized/);
    assert.equal(await fse.pathExists(path.join(root, "fresh-user", "map.json")), false);

    const a = new MapService(root);
    const b = new MapService(root.toUpperCase());
    await Promise.all([
      a.ensureUserInitialized("fresh-user"),
      b.ensureUserInitialized("fresh-user"),
    ]);
    const [mapA, mapB] = await Promise.all([
      a.readFullMap("fresh-user"),
      b.readFullMap("fresh-user"),
    ]);
    assert.equal(mapA.id, mapB.id);
    assert.deepEqual(Object.keys(mapA.nodes).sort(), Object.keys(mapB.nodes).sort());
    assert.ok(Object.keys(mapA.nodes).length > 0);
    const raw = await fse.readJson(path.join(root, "fresh-user", "map.json"));
    assert.ok(Array.isArray(raw.children));
    const trash = await fse.readJson(path.join(root, "fresh-user", "nodes", "_trash.json"));
    assert.ok(Array.isArray(trash.entries));
  });

  it("readFullMap does not overwrite an existing corrupt map.json in domain mode", async () => {
    const mapPath = path.join(root, "u1", "map.json");
    await fse.writeFile(mapPath, "{corrupt");
    await assert.rejects(() => svc.readFullMap("u1"));
    assert.equal(await fse.readFile(mapPath, "utf-8"), "{corrupt");
  });

  it("T06: link inserted after first refusal is not deleted by a stale force confirmation array", async () => {
    await svc.addNode("u1", "math", { id: "target", label: "待删目标" });
    await svc.addLinkNode("u1", "chinese", { id: "link-1", label: "引用一", link_target: "target" });
    await assert.rejects(
      () => deleteNodeWithOperation(svc, "u1", "target", undefined, "op-gap"),
      (err: unknown) => err instanceof HasReferrersError,
    );

    // A new link appears between confirmation and retry.
    await svc.addLinkNode("u1", "math", { id: "link-gap", label: "间隙引用", link_target: "target" });
    await assert.rejects(
      () => deleteNodeWithOperation(svc, "u1", "target", ["link-1"], "op-gap"),
      (err: unknown) => err instanceof HasReferrersError,
    );
    // Nothing was deleted and the target/link directories still exist.
    assert.ok(await fse.pathExists(path.join(root, "u1", "nodes", "target", "node.json")));
    assert.ok(await fse.pathExists(path.join(root, "u1", "nodes", "link-1", "node.json")));
    assert.ok(await fse.pathExists(path.join(root, "u1", "nodes", "link-gap", "node.json")));
    assert.equal(await fse.pathExists(path.join(root, "u1", "nodes", "_trash", "target")), false);

    // Confirming both link ids succeeds and deletes exactly the confirmed set.
    const result = await deleteNodeWithOperation(
      svc,
      "u1",
      "target",
      ["link-1", "link-gap"],
      "op-gap",
    );
    assert.deepEqual(result.trashed.sort(), ["link-1", "link-gap", "target"]);
    assert.equal(await fse.pathExists(path.join(root, "u1", "nodes", "target")), false);
    assert.equal(await fse.pathExists(path.join(root, "u1", "nodes", "link-1")), false);
    assert.equal(await fse.pathExists(path.join(root, "u1", "nodes", "link-gap")), false);
  });
});
