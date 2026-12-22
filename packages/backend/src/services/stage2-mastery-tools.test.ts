import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import os from "node:os";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "./map-service.js";
import { createAgentTools } from "../agents/tools/index.js";
import { resetAllMapRuntimeStatesForTests } from "./concurrency/runtime-state.js";
import { NodeObservationStore } from "./map/observation-tokens.js";

const prevMode = process.env.KW_CONCURRENCY_MODE;

function makeTools(dataRoot: string, store: NodeObservationStore) {
  return createAgentTools(
    "user1",
    dataRoot,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      batchJobDeps: { userId: "user1", dataDir: dataRoot, llmConfig: {} },
      toolGroups: [],
      withActivateSkillTool: false,
    },
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    store,
  );
}

describe("stage 2 mastery/tool writes under coordinator locks", () => {
  let root: string;
  let svc: MapService;

  beforeEach(async () => {
    process.env.KW_CONCURRENCY_MODE = "domain";
    root = await fse.mkdtemp(path.join(os.tmpdir(), "kw-stage2-mastery-"));
    resetAllMapRuntimeStatesForTests();
    svc = new MapService(root);
    await svc.initUser("user1", [{ id: "math", label: "数学" }]);
  });

  afterEach(async () => {
    if (prevMode === undefined) delete process.env.KW_CONCURRENCY_MODE;
    else process.env.KW_CONCURRENCY_MODE = prevMode;
    resetAllMapRuntimeStatesForTests();
    await removeDirWithRetry(root);
  });

  it("updateMasteryFields patches raw mastery, preserves unknown fields, and honors createIfMissing", async () => {
    const masteryPath = path.join(root, "user1", "nodes", "math", "mastery.json");
    await fse.writeJson(masteryPath, { custom: "keep", last_topic: "old" }, { spaces: 2 });
    const ok = await svc.updateMasteryFields("user1", "math", {
      mastery: "掌握良好",
      last_topic: "新主题",
    });
    assert.equal(ok, true);
    const raw = await fse.readJson(masteryPath);
    assert.equal(raw.custom, "keep");
    assert.equal(raw.mastery, "掌握良好");
    assert.equal(raw.last_topic, "新主题");
    assert.ok(typeof raw._version === "number");

    // createIfMissing:false leaves missing mastery absent.
    await fse.remove(masteryPath);
    const skipped = await svc.updateMasteryFields(
      "user1",
      "math",
      { last_review: new Date().toISOString() },
      { createIfMissing: false },
    );
    assert.equal(skipped, false);
    assert.equal(await fse.pathExists(masteryPath), false);

    // Default initializes missing mastery.
    const created = await svc.updateMasteryFields("user1", "math", { mastery: "新" });
    assert.equal(created, true);
    assert.equal((await fse.readJson(masteryPath)).mastery, "新");
  });

  it("rejects malformed mastery and deleted-node writes without resurrecting directories", async () => {
    await svc.addNode("user1", "math", {
      id: "leaf",
      label: "叶子",
      status: "mastered",
    });
    const leafDir = path.join(root, "user1", "nodes", "leaf");
    const masteryPath = path.join(leafDir, "mastery.json");
    await fse.writeFile(masteryPath, "{broken");
    await assert.rejects(
      () => svc.updateMasteryFields("user1", "leaf", { last_topic: "x" }),
      /mastery\.json/,
    );
    assert.equal(await fse.readFile(masteryPath, "utf-8"), "{broken");

    await svc.deleteNode("user1", "leaf");
    assert.equal(await fse.pathExists(leafDir), false);
    await assert.rejects(
      () => svc.updateMasteryFields("user1", "leaf", { last_topic: "x" }),
      /updateMastery node "leaf" does not exist/,
    );
    assert.equal(await fse.pathExists(leafDir), false);
  });

  it("update_status and update_mastery tools serialize so both last_review and last_topic survive", async () => {
    await svc.updateNodeStatus("user1", "math", "mastered");
    const masteryPath = path.join(root, "user1", "nodes", "math", "mastery.json");
    // Unknown field preservation across both tool paths.
    const rawBefore = await fse.readJson(masteryPath);
    rawBefore.custom = "keep-me";
    await fse.writeJson(masteryPath, rawBefore, { spaces: 2 });

    const tools = makeTools(root, new NodeObservationStore());
    await tools.get_node.execute!({ node_id: "math" });
    const [statusRes, masteryRes] = await Promise.all([
      tools.update_status.execute!({ node_id: "math", new_status: "need_review" }),
      tools.update_mastery.execute!({ node_id: "math", last_topic: "并发主题" }),
    ]);
    assert.equal(statusRes.success, true, statusRes.display);
    assert.equal(masteryRes.success, true, masteryRes.display);

    const raw = await fse.readJson(masteryPath);
    assert.equal(raw.last_topic, "并发主题");
    assert.ok(typeof raw.last_review === "string" && raw.last_review.length > 0);
    assert.equal(raw.custom, "keep-me");
    const node = await svc.readNode("user1", "math");
    assert.equal(node.status, "need_review");
  });

  it("update_mastery rejects unvisited nodes and keeps existing mastery unchanged", async () => {
    const masteryPath = path.join(root, "user1", "nodes", "math", "mastery.json");
    await fse.writeJson(masteryPath, { custom: "before" }, { spaces: 2 });
    const tools = makeTools(root, new NodeObservationStore());
    assert.equal((await tools.get_node.execute!({ node_id: "math" })).success, true);
    const res = await tools.update_mastery.execute!({ node_id: "math", last_topic: "不应写入" });
    assert.equal(res.success, false);
    assert.deepEqual(await fse.readJson(masteryPath), { custom: "before" });
  });

  it("concurrent add_relation calls commit exactly one relation pair", async () => {
    await svc.addNode("user1", "math", { id: "node-a", label: "A" });
    await svc.addNode("user1", "math", { id: "node-b", label: "B" });
    const toolsA = makeTools(root, new NodeObservationStore());
    const toolsB = makeTools(root, new NodeObservationStore());
    for (const tools of [toolsA, toolsB]) {
      assert.equal((await tools.get_node.execute!({ node_id: "node-a" })).success, true);
      assert.equal((await tools.get_node.execute!({ node_id: "node-b" })).success, true);
    }
    const results = await Promise.all([
      toolsA.add_relation.execute!({ source_id: "node-a", target_id: "node-b" }),
      toolsB.add_relation.execute!({ source_id: "node-a", target_id: "node-b" }),
    ]);
    const okCount = results.filter((r) => r.success).length;
    const errCount = results.filter((r) => !r.success).length;
    assert.equal(okCount, 1, JSON.stringify(results.map((r) => r.display)));
    assert.equal(errCount, 1);
    const errors = results.filter((r) => !r.success);
    assert.ok(
      errors.every((r) => (r.display ?? "").includes("STALE_VERSION") || (r.display ?? "").includes("已关联")),
      JSON.stringify(errors.map((r) => r.display)),
    );
    const a = await svc.readNode("user1", "node-a");
    const b = await svc.readNode("user1", "node-b");
    assert.equal(a.relations.filter((r) => r === "node-b").length, 1);
    assert.equal(b.relations.filter((r) => r === "node-a").length, 1);
  });
});
