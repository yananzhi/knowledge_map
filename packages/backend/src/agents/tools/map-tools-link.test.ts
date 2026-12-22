import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../../_test-utils.js";
import assert from "node:assert/strict";
import path from "node:path";
import { createAgentTools } from "../tools.js";
import { MapService } from "../../services/map-service.js";
import { pinCompatConcurrencyMode } from "../../_test-compat-mode.js";

pinCompatConcurrencyMode();

const TEST_DIR = path.join(process.cwd(), "data-test-map-tools-link");

function makeTools() {
  return createAgentTools("user1", TEST_DIR);
}

async function buildBase(tools: ReturnType<typeof makeTools>): Promise<void> {
  const r1 = await tools.create_node.execute!({
    node_id: "math-density",
    node_label: "密度",
    parent_id: "math",
  });
  assert.equal(r1.success, true, r1.display);
  const r2 = await tools.create_node.execute!({
    node_id: "physics-solid-pressure",
    node_label: "固体压强",
    parent_id: "physics",
  });
  assert.equal(r2.success, true, r2.display);
}

describe("agent create_link_node", () => {
  let tools: ReturnType<typeof makeTools>;
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    const svc = new MapService(TEST_DIR);
    await svc.initUser("user1", [
      { id: "math", label: "数学" },
      { id: "physics", label: "物理" },
    ]);
    tools = makeTools();
    await buildBase(tools);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("成功建 link：树上多子节点，代理到目标页", async () => {
    const r = await tools.create_link_node.execute!({
      parent_id: "physics-solid-pressure",
      target_id: "math-density",
      label: "前置：密度",
    });
    assert.equal(r.success, true, r.display);
    assert.ok((r.updated_nodes ?? []).length >= 1);
    const svc = new MapService(TEST_DIR);
    const full = await svc.readFullMap("user1");
    const linkId = (r.updated_nodes ?? [])[0];
    assert.equal(full.nodes[linkId].is_link, true);
    assert.equal(full.nodes[linkId].link_target, "math-density");
  });

  it("目标不存在 → error", async () => {
    const r = await tools.create_link_node.execute!({
      parent_id: "physics-solid-pressure",
      target_id: "no-such-node",
      label: "x",
    });
    assert.equal(r.success, false);
  });

  it("link-to-link → error", async () => {
    const ok = await tools.create_link_node.execute!({
      parent_id: "physics-solid-pressure",
      target_id: "math-density",
      label: "前置：密度",
      link_id: "density-link",
    });
    assert.equal(ok.success, true, ok.display);
    const r = await tools.create_link_node.execute!({
      parent_id: "math",
      target_id: "density-link",
      label: "套娃",
    });
    assert.equal(r.success, false);
  });
});

describe("merge_nodes：指向源节点的软链接跟到合并节点（不断链）", () => {
  let tools: ReturnType<typeof makeTools>;
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    const svc = new MapService(TEST_DIR);
    await svc.initUser("user1", [
      { id: "math", label: "数学" },
      { id: "physics", label: "物理" },
    ]);
    tools = makeTools();
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("finalizeMerge 后 link_target 指向合并节点", async () => {
    const { planMerge, createMergedNode, finalizeMerge } = await import("./map-merge.js");
    const svc = new MapService(TEST_DIR);
    for (const [id, label] of [["math-a", "甲"], ["math-b", "乙"]] as Array<[string, string]>) {
      const r = await tools.create_node.execute!({ node_id: id, node_label: label, parent_id: "math" });
      assert.equal(r.success, true, r.display);
    }
    const link = await tools.create_link_node.execute!({
      parent_id: "physics",
      target_id: "math-a",
      label: "前置：甲",
      link_id: "link-to-a",
    });
    assert.equal(link.success, true, link.display);

    const req = { node_ids: ["math-a", "math-b"], merged_node_id: "math-merged", merged_node_label: "合并" };
    const planned = await planMerge(svc, "user1", req);
    assert.equal(planned.ok, true);
    if (!planned.ok) return;
    await createMergedNode(svc, "user1", req, planned.plan);
    await finalizeMerge(svc, "user1", req, planned.plan);

    const after = await svc.readNode("user1", "link-to-a");
    assert.equal(after.link_target, "math-merged", "合并后引用跟到合并节点，不悬空");
    const full = await svc.readFullMap("user1");
    assert.equal(full.nodes["link-to-a"].has_html, full.nodes["math-merged"].has_html);
  });
});

describe("agent delete_node 两步确认", () => {
  let tools: ReturnType<typeof makeTools>;
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    const svc = new MapService(TEST_DIR);
    await svc.initUser("user1", [
      { id: "math", label: "数学" },
      { id: "physics", label: "物理" },
    ]);
    tools = makeTools();
    await buildBase(tools);
    const ok = await tools.create_link_node.execute!({
      parent_id: "physics-solid-pressure",
      target_id: "math-density",
      label: "前置：密度",
      link_id: "density-link",
    });
    assert.equal(ok.success, true, ok.display);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("删 link：只删自身，target 还在", async () => {
    const r = await tools.delete_node.execute!({ node_id: "density-link" });
    assert.equal(r.success, true, r.display);
    const svc = new MapService(TEST_DIR);
    assert.ok(await svc.readNode("user1", "math-density"));
  });

  it("删有引用真节点：先回引用清单，再 force 连带", async () => {
    const first = await tools.delete_node.execute!({ node_id: "math-density" });
    assert.equal(first.success, false, "dry-run 应失败并提示确认");
    assert.ok((first.display ?? "").includes("前置引用") || (first.display ?? "").includes("引用"));
    const referrers = (first.data as { referrers?: Array<{ linkId: string }> } | undefined)?.referrers ?? [];
    assert.equal(referrers.length, 1);
    assert.equal(referrers[0].linkId, "density-link");

    const second = await tools.delete_node.execute!({ node_id: "math-density", force: true });
    assert.equal(second.success, true, second.display);
    const svc = new MapService(TEST_DIR);
    const full = await svc.readFullMap("user1");
    assert.ok(!("math-density" in full.nodes));
    assert.ok(!("density-link" in full.nodes));
  });

  it("force 传名单：覆盖全部才删（与服务层差量语义一致）", async () => {
    const first = await tools.delete_node.execute!({ node_id: "math-density" });
    const referrers = (first.data as { referrers?: Array<{ linkId: string }> } | undefined)?.referrers ?? [];
    const second = await tools.delete_node.execute!({
      node_id: "math-density",
      force: referrers.map((r) => r.linkId),
    });
    assert.equal(second.success, true, second.display);
  });
});

describe("agent create_node prerequisite_names（前置自动建 link）", () => {
  let tools: ReturnType<typeof makeTools>;
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    const svc = new MapService(TEST_DIR);
    await svc.initUser("user1", [
      { id: "math", label: "数学" },
      { id: "physics", label: "物理" },
    ]);
    tools = makeTools();
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("命中已存在 → 建 link；未命中英文名 → 建普通节点；中文未命中 → 跳过不炸", async () => {
    const base = await tools.create_node.execute!({
      node_id: "math-density",
      node_label: "密度",
      parent_id: "math",
    });
    assert.equal(base.success, true, base.display);

    const r = await tools.create_node.execute!({
      node_id: "physics-solid-pressure",
      node_label: "固体压强",
      parent_id: "physics",
      prerequisite_names: ["密度", "osmosis", "正比例"],
    });
    assert.equal(r.success, true, r.display);

    const svc = new MapService(TEST_DIR);
    const full = await svc.readFullMap("user1");
    const pressure = full.nodes["physics-solid-pressure"];
    assert.ok(pressure);
    // 命中：link
    const linkChild = pressure.children.find((c) => full.nodes[c]?.is_link);
    assert.ok(linkChild, "应有 link 子节点");
    assert.equal(full.nodes[linkChild as string].link_target, "math-density");
    // 未命中英文名：普通节点（id 派生自原名）
    assert.ok(full.nodes["osmosis"], "未命中英文名前置应建成普通节点");
    assert.equal(full.nodes["osmosis"].is_link ?? false, false);
    // 中文未命中：无法派生合法 id，跳过（整单仍成功）
    assert.ok(!("n4vocab" in full.nodes));
  });
});
