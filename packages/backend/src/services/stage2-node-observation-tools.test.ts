import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import os from "node:os";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "./map-service.js";
import { createAgentTools } from "../agents/tools/index.js";
import {
  NodeObservationGate,
  NodeObservationStore,
  recordNodeObservation,
} from "./map/observation-tokens.js";
import { resetAllMapRuntimeStatesForTests } from "./concurrency/runtime-state.js";

const prevMode = process.env.KW_CONCURRENCY_MODE;

function makeTools(dataRoot: string, store: NodeObservationStore) {
  return createAgentTools(
    "user1",
    dataRoot,
    undefined, // 3 introGenerationMode
    undefined, // 4 llmConfig
    undefined, // 5 introModelOverride
    undefined, // 6 quizEvalModelOverride
    undefined, // 7 rawLog
    undefined, // 8 abortSignal
    undefined, // 9 reviewModelOverride
    undefined, // 10 reviewAnimationMode
    undefined, // 11 learningModelOverride
    undefined, // 12 selectedNodeId
    {
      batchJobDeps: { userId: "user1", dataDir: dataRoot, llmConfig: {} },
      toolGroups: [],
      withActivateSkillTool: false,
    }, // 13 skillBatch
    undefined, // 14 skillLearning
    undefined, // 15 parentTraceCtx
    undefined, // 16 sessionId
    undefined, // 17 pageGenerationStyle
    undefined, // 18 pageGenerationStyleFallback
    undefined, // 19 selfcheck
    undefined, // 20 htmlObservationTurnStore
    undefined, // 21 noteTools
    store, // 22 nodeObservationTurnStore
  );
}

describe("stage 2 node observation tokens in Agent tools (T15)", () => {
  let root: string;
  let svc: MapService;

  beforeEach(async () => {
    process.env.KW_CONCURRENCY_MODE = "domain";
    root = await fse.mkdtemp(path.join(os.tmpdir(), "kw-stage2-node-tools-"));
    resetAllMapRuntimeStatesForTests();
    NodeObservationGate.processStore.clear();
    svc = new MapService(root);
    await svc.initUser("user1", [
      { id: "math", label: "数学" },
      { id: "chinese", label: "语文" },
    ]);
    await svc.addNode("user1", "math", { id: "x", label: "节点X" });
    await svc.addNode("user1", "math", { id: "y", label: "节点Y" });
  });

  afterEach(async () => {
    if (prevMode === undefined) delete process.env.KW_CONCURRENCY_MODE;
    else process.env.KW_CONCURRENCY_MODE = prevMode;
    NodeObservationGate.processStore.clear();
    resetAllMapRuntimeStatesForTests();
    await removeDirWithRetry(root);
  });

  it("requires get_node before update_status and rejects stale content without a fresh read", async () => {
    const store = new NodeObservationStore();
    const tools = makeTools(root, store);

    const noObs = await tools.update_status.execute!({ node_id: "x", new_status: "need_review" });
    assert.equal(noObs.success, false);
    assert.ok((noObs.display ?? "").includes("NOT_OBSERVED"), noObs.display);
    assert.equal((await svc.readNode("user1", "x")).status, "unvisited");

    const read = await tools.get_node.execute!({ node_id: "x" });
    assert.equal(read.success, true, read.display);
    const ok = await tools.update_status.execute!({ node_id: "x", new_status: "need_review" });
    assert.equal(ok.success, true, ok.display);
    assert.equal((await svc.readNode("user1", "x")).status, "need_review");

    // External writer changes C(X) in the same turn: the recorded observation is stale.
    await svc.updateMasteryFields("user1", "x", { mastery: "外部写入的掌握描述" });
    const stale = await tools.update_status.execute!({ node_id: "x", new_status: "mastered" });
    assert.equal(stale.success, false);
    assert.ok((stale.display ?? "").includes("STALE_VERSION"), stale.display);
    assert.equal((await svc.readNode("user1", "x")).status, "need_review");

    // Re-reading refreshes the observation and the write succeeds.
    assert.equal((await tools.get_node.execute!({ node_id: "x" })).success, true);
    const afterReread = await tools.update_status.execute!({ node_id: "x", new_status: "mastered" });
    assert.equal(afterReread.success, true, afterReread.display);
    assert.equal((await svc.readNode("user1", "x")).status, "mastered");
  });

  it("isolates observations per turn and ignores process-level fallback in domain mode", async () => {
    const toolsA = makeTools(root, new NodeObservationStore());
    const toolsB = makeTools(root, new NodeObservationStore());
    assert.equal((await toolsA.get_node.execute!({ node_id: "x" })).success, true);

    // Even if the process store contains the exact current snapshot, another
    // turn must not borrow it in domain mode.
    NodeObservationGate.processStore.observe(recordNodeObservation(await svc.getNodeObservation("user1", "x")));
    const leaked = await toolsB.update_status.execute!({ node_id: "x", new_status: "need_review" });
    assert.equal(leaked.success, false);
    assert.ok((leaked.display ?? "").includes("NOT_OBSERVED"), leaked.display);

    const ok = await toolsA.update_status.execute!({ node_id: "x", new_status: "need_review" });
    assert.equal(ok.success, true, ok.display);
  });

  it("add_relation validates C for both endpoints and refreshes both", async () => {
    const tools = makeTools(root, new NodeObservationStore());
    assert.equal((await tools.get_node.execute!({ node_id: "x" })).success, true);
    const missingTarget = await tools.add_relation.execute!({ source_id: "x", target_id: "y" });
    assert.equal(missingTarget.success, false);
    assert.ok((missingTarget.display ?? "").includes("NOT_OBSERVED"), missingTarget.display);

    assert.equal((await tools.get_node.execute!({ node_id: "y" })).success, true);
    const ok = await tools.add_relation.execute!({ source_id: "x", target_id: "y" });
    assert.equal(ok.success, true, ok.display);
    const x = await svc.readNode("user1", "x");
    const y = await svc.readNode("user1", "y");
    assert.ok(x.relations.includes("y"));
    assert.ok(y.relations.includes("x"));
  });

  it("move_node validates structure and refreshes the moved node's observation", async () => {
    const tools = makeTools(root, new NodeObservationStore());
    assert.equal((await tools.get_node.execute!({ node_id: "x" })).success, true);

    // External move changes S(X) between read and write.
    await svc.moveNode("user1", "x", "chinese");
    const stale = await tools.move_node.execute!({ node_id: "x", new_parent_id: "math" });
    assert.equal(stale.success, false);
    assert.ok((stale.display ?? "").includes("STALE_VERSION"), stale.display);
    assert.equal((await svc.readNode("user1", "x")).parent, "chinese");

    assert.equal((await tools.get_node.execute!({ node_id: "x" })).success, true);
    const moved = await tools.move_node.execute!({ node_id: "x", new_parent_id: "math" });
    assert.equal(moved.success, true, moved.display);
    assert.equal((await svc.readNode("user1", "x")).parent, "math");

    // Tool write refreshed only the moved node's observation; another move is allowed.
    const movedAgain = await tools.move_node.execute!({ node_id: "x", new_parent_id: "chinese" });
    assert.equal(movedAgain.success, true, movedAgain.display);
    assert.equal((await svc.readNode("user1", "x")).parent, "chinese");
  });

  it("update_node requires a fresh C observation and refreshes after its own write", async () => {
    const tools = makeTools(root, new NodeObservationStore());
    const noObs = await tools.update_node.execute!({ node_id: "x", label: "改名前" });
    assert.equal(noObs.success, false);
    assert.ok((noObs.display ?? "").includes("NOT_OBSERVED"), noObs.display);
    assert.equal((await svc.readNode("user1", "x")).label, "节点X");

    assert.equal((await tools.get_node.execute!({ node_id: "x" })).success, true);
    const ok = await tools.update_node.execute!({ node_id: "x", label: "改名成功" });
    assert.equal(ok.success, true, ok.display);
    assert.equal((await svc.readNode("user1", "x")).label, "改名成功");

    // Own write refreshed the observation, so a follow-up update is allowed.
    const second = await tools.update_node.execute!({ node_id: "x", add_tags: ["标签一"] });
    assert.equal(second.success, true, second.display);

    // External C(X) change invalidates the observation.
    await svc.updateMasteryFields("user1", "x", { last_topic: "外部主题" });
    const stale = await tools.update_node.execute!({ node_id: "x", label: "不应写入" });
    assert.equal(stale.success, false);
    assert.ok((stale.display ?? "").includes("STALE_VERSION"), stale.display);
    assert.notEqual((await svc.readNode("user1", "x")).label, "不应写入");
  });

  it("update_node writes metadata and HTML page together in one domain transaction", async () => {
    const tools = makeTools(root, new NodeObservationStore());
    assert.equal((await tools.get_node.execute!({ node_id: "x" })).success, true);
    const res = await tools.update_node.execute!({
      node_id: "x",
      label: "带页面节点",
      html: "<p>页面正文内容</p>",
      html_filename: "x-page",
    });
    assert.equal(res.success, true, res.display);
    const node = await svc.readNode("user1", "x");
    assert.equal(node.label, "带页面节点");
    assert.ok(node.html_files.includes("x-page.html"));
    const html = await fse.readFile(
      path.join(root, "user1", "nodes", "x", "x-page.html"),
      "utf-8",
    );
    assert.ok(html.includes("页面正文内容"));
  });

  it("add_intermediate_node writes intermediate node, children, parent and HTML atomically in domain mode", async () => {
    await svc.addNode("user1", "math", { id: "ia-a", label: "子A" });
    await svc.addNode("user1", "math", { id: "ia-b", label: "子B" });
    const tools = makeTools(root, new NodeObservationStore());
    const res = await tools.add_intermediate_node.execute!({
      parent_id: "math",
      child_ids: ["ia-a", "ia-b"],
      intermediate_node_id: "ia-mid",
      intermediate_node_label: "中间层",
      html: "<p>中间页内容</p>",
      html_filename: "ia-mid-page",
    });
    assert.equal(res.success, true, res.display);
    const mid = await svc.readNode("user1", "ia-mid");
    assert.deepEqual(mid.children, ["ia-a", "ia-b"]);
    assert.ok(mid.html_files.includes("ia-mid-page.html"));
    const parent = await svc.readNode("user1", "math");
    assert.ok(parent.children.includes("ia-mid"));
    assert.equal(parent.children.includes("ia-a"), false);
    assert.equal(parent.children.includes("ia-b"), false);
    assert.equal((await svc.readNode("user1", "ia-a")).parent, "ia-mid");
    assert.equal((await svc.readNode("user1", "ia-b")).parent, "ia-mid");
    const html = await fse.readFile(
      path.join(root, "user1", "nodes", "ia-mid", "ia-mid-page.html"),
      "utf-8",
    );
    assert.ok(html.includes("中间页内容"));
  });

  it("delete_node requires fresh structure and refuses to delete after an external move", async () => {
    const tools = makeTools(root, new NodeObservationStore());
    assert.equal((await tools.get_node.execute!({ node_id: "x" })).success, true);
    await svc.moveNode("user1", "x", "chinese");
    const stale = await tools.delete_node.execute!({ node_id: "x", force: true });
    assert.equal(stale.success, false);
    assert.ok((stale.display ?? "").includes("STALE_VERSION"), stale.display);
    assert.ok(await fse.pathExists(path.join(root, "user1", "nodes", "x")));

    assert.equal((await tools.get_node.execute!({ node_id: "x" })).success, true);
    const deleted = await tools.delete_node.execute!({ node_id: "x", force: true });
    assert.equal(deleted.success, true, deleted.display);
    assert.equal(await fse.pathExists(path.join(root, "user1", "nodes", "x")), false);
    assert.ok(await fse.pathExists(path.join(root, "user1", "nodes", "_trash", "x")));
  });

  it("delete + recreate with identical bytes still fails identity check and requires re-read", async () => {
    const tools = makeTools(root, new NodeObservationStore());
    assert.equal((await tools.get_node.execute!({ node_id: "x" })).success, true);
    await svc.deleteNode("user1", "x");
    await svc.addNode("user1", "math", { id: "x", label: "节点X" });
    const stale = await tools.update_status.execute!({ node_id: "x", new_status: "need_review" });
    assert.equal(stale.success, false);
    assert.ok((stale.display ?? "").includes("STALE_VERSION"), stale.display);
    assert.equal((await svc.readNode("user1", "x")).status, "unvisited");

    assert.equal((await tools.get_node.execute!({ node_id: "x" })).success, true);
    const ok = await tools.update_status.execute!({ node_id: "x", new_status: "need_review" });
    assert.equal(ok.success, true, ok.display);
  });
});
