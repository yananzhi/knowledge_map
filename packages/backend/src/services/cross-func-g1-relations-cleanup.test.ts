import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { MapService } from "./map-service.js";
import { createAgentTools } from "../agents/tools.js";
import { pinCompatConcurrencyMode } from "../_test-compat-mode.js";

pinCompatConcurrencyMode();

/**
 * G1 — 删除节点后 relations 级联清理（agent 路径 + 用户路径对照）
 *
 * 守护不变式 INV-6：删除节点后无悬空 relations 引用。
 *
 * 两条删除路径的 relations 清理是独立实现：
 *  - agent delete_node 工具：moveToTrash + 手写遍历幸存节点 filter relations
 *    （tools.ts:1969-1978）。agent 路径仅允许删除叶子节点。
 *  - 用户批量永久删除：batchPermanentDelete 内部自己清理 relations
 *    （map-service.ts:1332-1345）。可删子树。
 *
 * 两条路径在「删除叶子节点」场景下对 relations 的清理效果应当等价。
 * 若有人改 agent 工具时漏了那段手写清理，本测试应失败。
 */
describe("G1: 删除节点后 relations 级联清理（agent 路径 + 用户路径对照）", () => {
  const TEST_DIR = path.join(process.cwd(), "data-test-g1-relations-cleanup");
  const USER_ID = "user1";
  const subjects = [
    { id: "math", label: "数学" },
    { id: "chinese", label: "语文" },
  ];

  let service: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = new MapService(TEST_DIR);
    await service.initUser(USER_ID, subjects);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  /**
   * 在 subject 下创建三个叶子节点 a / b / c，并按入参建立双向 relations。
   * 返回建好的节点 ID 数组。
   */
  async function buildTriGraphWithRelations(
    mapSvc: MapService,
    edges: Array<[string, string]>,
  ): Promise<void> {
    const leafs = [
      { id: "math-a", label: "A" },
      { id: "math-b", label: "B" },
      { id: "math-c", label: "C" },
    ];
    for (const leaf of leafs) {
      await mapSvc.addNode(USER_ID, "math", {
        id: leaf.id,
        label: leaf.label,
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });
    }
    // add_relation 工具做双向关联；这里直接写节点，等价地双向 push。
    for (const [src, tgt] of edges) {
      const s = await mapSvc.readNode(USER_ID, src);
      if (!s.relations.includes(tgt)) s.relations.push(tgt);
      await mapSvc.writeNode(USER_ID, s);
      const t = await mapSvc.readNode(USER_ID, tgt);
      if (!t.relations.includes(src)) t.relations.push(src);
      await mapSvc.writeNode(USER_ID, t);
    }
  }

  it("agent 路径：删除被引用的叶子节点后，幸存节点 relations 中对该 ID 的引用被清除", async () => {
    // A <-> B, B <-> C, C <-> A
    await buildTriGraphWithRelations(service, [
      ["math-a", "math-b"],
      ["math-b", "math-c"],
      ["math-c", "math-a"],
    ]);

    const tools = createAgentTools(USER_ID, TEST_DIR);

    // 删除 B（叶子节点，agent 允许）
    const result = await tools.delete_node.execute!({ node_id: "math-b" });
    assert.equal(result.success, true, `delete_node 应成功: ${result.display}`);

    const a = await service.readNode(USER_ID, "math-a");
    const c = await service.readNode(USER_ID, "math-c");

    // A 不再引用 B
    assert.ok(
      !a.relations.includes("math-b"),
      `A.relations 不应再含 math-b，实际: ${JSON.stringify(a.relations)}`,
    );
    // C 不再引用 B
    assert.ok(
      !c.relations.includes("math-b"),
      `C.relations 不应再含 math-b，实际: ${JSON.stringify(c.relations)}`,
    );
    // 不误清其他 relation：A 仍引用 C，C 仍引用 A
    assert.ok(a.relations.includes("math-c"), `A.relations 应仍含 math-c，实际: ${JSON.stringify(a.relations)}`);
    assert.ok(c.relations.includes("math-a"), `C.relations 应仍含 math-a，实际: ${JSON.stringify(c.relations)}`);

    // B 已进 trash（节点目录不再存在）
    const bDirExists = await fse.pathExists(path.join(TEST_DIR, USER_ID, "nodes", "math-b"));
    assert.equal(bDirExists, false, "B 节点目录应已被移入回收站");
  });

  it("agent 路径：updated_nodes 包含被清理 relations 的幸存节点", async () => {
    await buildTriGraphWithRelations(service, [
      ["math-a", "math-b"],
      ["math-b", "math-c"],
    ]);

    const tools = createAgentTools(USER_ID, TEST_DIR);
    const result = await tools.delete_node.execute!({ node_id: "math-b" });
    assert.equal(result.success, true);

    const updated = (result as { updated_nodes?: string[] }).updated_nodes;
    assert.ok(Array.isArray(updated), "应返回 updated_nodes 数组");
    assert.ok(updated!.includes("math-b"), `updated_nodes 应含被删节点 math-b，实际: ${JSON.stringify(updated)}`);
    // A 和 C 都引用了 B，都应被列出
    assert.ok(updated!.includes("math-a"), `updated_nodes 应含 math-a，实际: ${JSON.stringify(updated)}`);
    assert.ok(updated!.includes("math-c"), `updated_nodes 应含 math-c，实际: ${JSON.stringify(updated)}`);
  });

  it("用户路径（batchPermanentDelete）对照：删除同一被引用叶子节点，relations 清理结果与 agent 路径一致", async () => {
    // 用独立 service 实例避免与上一个用例共享 lock
    const cmpDir = path.join(process.cwd(), "data-test-g1-relations-cleanup-cmp");
    await fse.remove(cmpDir);
    const cmp = new MapService(cmpDir);
    await cmp.initUser(USER_ID, subjects);
    await buildTriGraphWithRelationsOn(cmp, cmpDir, [
      ["math-a", "math-b"],
      ["math-b", "math-c"],
      ["math-c", "math-a"],
    ]);

    const del = await cmp.batchPermanentDelete(USER_ID, ["math-b"]);
    assert.equal(del.deletedCount, 1, `应删除 1 个节点，实际: ${del.deletedCount}`);

    const a = await cmp.readNode(USER_ID, "math-a");
    const c = await cmp.readNode(USER_ID, "math-c");
    assert.ok(!a.relations.includes("math-b"), `用户路径 A.relations 不应再含 math-b，实际: ${JSON.stringify(a.relations)}`);
    assert.ok(!c.relations.includes("math-b"), `用户路径 C.relations 不应再含 math-b，实际: ${JSON.stringify(c.relations)}`);
    assert.ok(a.relations.includes("math-c"), `用户路径 A.relations 应仍含 math-c，实际: ${JSON.stringify(a.relations)}`);
    assert.ok(c.relations.includes("math-a"), `用户路径 C.relations 应仍含 math-a，实际: ${JSON.stringify(c.relations)}`);

    await fse.remove(cmpDir);
  });

  it("多节点同时被引用：A.relations=[B,C,D]，删除 C 后 A.relations=[B,D]", async () => {
    // 建 4 个叶子节点 A B C D，A 同时关联 B、C、D（单向：只让 A 引用它们）
    const leafs = [
      { id: "math-a", label: "A" },
      { id: "math-b", label: "B" },
      { id: "math-c", label: "C" },
      { id: "math-d", label: "D" },
    ];
    for (const leaf of leafs) {
      await service.addNode(USER_ID, "math", {
        id: leaf.id,
        label: leaf.label,
        parent: "math",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
      });
    }
    const aNode = await service.readNode(USER_ID, "math-a");
    aNode.relations = ["math-b", "math-c", "math-d"];
    await service.writeNode(USER_ID, aNode);

    const tools = createAgentTools(USER_ID, TEST_DIR);
    const result = await tools.delete_node.execute!({ node_id: "math-c" });
    assert.equal(result.success, true, `delete_node 应成功: ${result.display}`);

    const a = await service.readNode(USER_ID, "math-a");
    assert.deepEqual(
      a.relations,
      ["math-b", "math-d"],
      `A.relations 删除 C 后应为 [B,D]，实际: ${JSON.stringify(a.relations)}`,
    );
  });

  it("无 relation 引用时清理是 no-op：删除无人引用的节点，其他节点 relations 不变", async () => {
    await buildTriGraphWithRelations(service, [["math-a", "math-c"]]);
    // B 不被任何节点引用，也不引用任何节点
    const bBefore = await service.readNode(USER_ID, "math-b");
    assert.deepEqual(bBefore.relations, []);

    const tools = createAgentTools(USER_ID, TEST_DIR);
    const result = await tools.delete_node.execute!({ node_id: "math-b" });
    assert.equal(result.success, true);

    const a = await service.readNode(USER_ID, "math-a");
    const c = await service.readNode(USER_ID, "math-c");
    assert.ok(a.relations.includes("math-c"), `A.relations 应仍含 math-c，实际: ${JSON.stringify(a.relations)}`);
    assert.ok(c.relations.includes("math-a"), `C.relations 应仍含 math-a，实际: ${JSON.stringify(c.relations)}`);

    // updated_nodes 只含被删节点本身（没有幸存节点被清理）
    const updated = (result as { updated_nodes?: string[] }).updated_nodes;
    assert.deepEqual(updated, ["math-b"], `无 relations 引用时 updated_nodes 应只含被删节点，实际: ${JSON.stringify(updated)}`);
  });

  it("被删节点自身也有 relations：B.relations=[C]，删 B 后 C 若引用 B 则被清，B 自身随trash移走", async () => {
    // A <-> B, B <-> C：B 既被 A 引用，也引用 C
    await buildTriGraphWithRelations(service, [
      ["math-a", "math-b"],
      ["math-b", "math-c"],
    ]);

    const bBefore = await service.readNode(USER_ID, "math-b");
    assert.ok(bBefore.relations.includes("math-c"), "前置：B 应引用 C");
    assert.ok(bBefore.relations.includes("math-a"), "前置：B 应引用 A");

    const tools = createAgentTools(USER_ID, TEST_DIR);
    const result = await tools.delete_node.execute!({ node_id: "math-b" });
    assert.equal(result.success, true);

    // 幸存节点 A、C 中对 B 的引用都应被清
    const a = await service.readNode(USER_ID, "math-a");
    const c = await service.readNode(USER_ID, "math-c");
    assert.ok(!a.relations.includes("math-b"), `A.relations 不应再含 math-b，实际: ${JSON.stringify(a.relations)}`);
    assert.ok(!c.relations.includes("math-b"), `C.relations 不应再含 math-b，实际: ${JSON.stringify(c.relations)}`);
    // B 自身的 relations 随其进 trash，不影响幸存节点（C 不因 B 曾引用它而受影响）
    assert.ok(c.relations.length === 0 || !c.relations.includes("math-b"), "C 不应再引用 B");
  });
});

/**
 * 对照用例的独立图构造（在独立目录的 service 上）。
 * 与 buildTriGraphWithRelations 同逻辑，只是作用于传入的 service/dir。
 */
async function buildTriGraphWithRelationsOn(
  mapSvc: MapService,
  _dir: string,
  edges: Array<[string, string]>,
): Promise<void> {
  const leafs = [
    { id: "math-a", label: "A" },
    { id: "math-b", label: "B" },
    { id: "math-c", label: "C" },
  ];
  for (const leaf of leafs) {
    await mapSvc.addNode("user1", "math", {
      id: leaf.id,
      label: leaf.label,
      parent: "math",
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
    });
  }
  for (const [src, tgt] of edges) {
    const s = await mapSvc.readNode("user1", src);
    if (!s.relations.includes(tgt)) s.relations.push(tgt);
    await mapSvc.writeNode("user1", s);
    const t = await mapSvc.readNode("user1", tgt);
    if (!t.relations.includes(src)) t.relations.push(src);
    await mapSvc.writeNode("user1", t);
  }
}
