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
 * G4 — agent delete_node 与用户 batchPermanentDelete 清理范围对照
 *
 * 守护不变式 INV-6（级联清理完整性）。
 *
 * 两条删除路径是独立实现，且本就不等价：
 *  - agent delete_node 工具（tools.ts:1942）：moveToTrash 移入回收站（不永久删），
 *    仅限叶子节点，手写补 relations 清理。
 *  - 用户 batchPermanentDelete（map-service.ts:1257）：永久删除（bypass trash），
 *    删 explicit + 所有后代，内部自清理 relations。
 *
 * G1 已单测「relations 清理等价」。G4 视角是「全清理范围对照」：
 *   等价维度（两条路径都该做且结果一致）：
 *     1. parent.children 移除被删节点
 *     2. map.json root children 移除被删节点（若为 root-level）
 *     3. relations 清理（与 G1 呼应）
 *   不等价维度（设计差异，须显式守护，防止误改）：
 *     4. 节点目录去留：agent → 移到 _trash/；用户 → 彻底删除
 *     5. _trash.json 记录：agent → 有 entry；用户 → 无 entry
 *
 * 若未来有人把 agent 路径改成永久删，或把用户路径改成进 trash，
 * 第 4/5 维度的断言会失败，强制审视是否为有意改动。
 */
describe("G4: agent delete_node vs 用户 batchPermanentDelete 清理范围对照", () => {
  const TEST_DIR = path.join(process.cwd(), "data-test-g4-delete-parity");
  const USER_ID = "user1";
  const subjects = [
    { id: "math", label: "数学" },
    { id: "chinese", label: "语文" },
  ];

  // 每条路径用独立 service 实例（独立目录），避免 write lock 嵌套；照搬 G1 做法。
  // subjects 在各场景的 initUser 中复用。
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  /**
   * 在 subject 下建一个叶子节点。返回节点 ID。
   * 形状与 G1 / map-service.test.ts 保持一致。
   */
  async function addLeaf(
    mapSvc: MapService,
    uid: string,
    parentId: string,
    id: string,
    label: string,
  ): Promise<void> {
    await mapSvc.addNode(uid, parentId, {
      id,
      label,
      parent: parentId,
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
    });
  }

  /** 节点目录是否仍在原位（nodes/{id}） */
  async function nodeDirExists(mapSvc: MapService, uid: string, nodeId: string): Promise<boolean> {
    return fse.pathExists(path.join(mapSvc.dataDir, uid, "nodes", nodeId));
  }

  /** 节点目录是否在 _trash/ 下 */
  async function nodeInTrashDir(mapSvc: MapService, uid: string, nodeId: string): Promise<boolean> {
    return fse.pathExists(path.join(mapSvc.dataDir, uid, "nodes", "_trash", nodeId));
  }

  // ------------------------------------------------------------------
  // 场景 1：删 root-level 叶子节点，map.json root children 清理等价
  // ------------------------------------------------------------------
  it("删 root-level 叶子：两条路径都从 map.json root.children 移除被删节点（等价）", async () => {
    // initUser 后 math/chinese 都是 root-level 叶子（无 parent 字段，moveToTrash 走 else 分支更新 map.json）。
    // 删 math（叶子，agent 允许）。
    // 路径 A：agent delete_node 删 math
    const agentDir = path.join(process.cwd(), "data-test-g4-delete-parity-agent");
    await fse.remove(agentDir);
    const agentSvc = new MapService(agentDir);
    await agentSvc.initUser(USER_ID, subjects);

    const tools = createAgentTools(USER_ID, agentDir);
    const agentResult = await tools.delete_node.execute!({ node_id: "math" });
    assert.equal(agentResult.success, true, `agent delete_node 应成功: ${agentResult.display}`);

    const agentMap = await agentSvc.readMap(USER_ID);
    assert.ok(
      !agentMap.children.some((c) => c.id === "math"),
      `agent 路径: map.children 不应再含 math，实际: ${JSON.stringify(agentMap.children.map((c) => c.id))}`,
    );

    // 路径 B：用户 batchPermanentDelete 删 math
    const userDir = path.join(process.cwd(), "data-test-g4-delete-parity-user");
    await fse.remove(userDir);
    const userSvc = new MapService(userDir);
    await userSvc.initUser(USER_ID, subjects);

    const del = await userSvc.batchPermanentDelete(USER_ID, ["math"]);
    assert.equal(del.deletedCount, 1, `用户路径应删除 1 个节点，实际: ${del.deletedCount}`);

    const userMap = await userSvc.readMap(USER_ID);
    assert.ok(
      !userMap.children.some((c) => c.id === "math"),
      `用户路径: map.children 不应再含 math，实际: ${JSON.stringify(userMap.children.map((c) => c.id))}`,
    );

    // 等价性断言：两条路径后 map.children 的 id 集合应一致（都不含 math，都含 chinese）
    assert.deepEqual(
      agentMap.children.map((c) => c.id).sort(),
      userMap.children.map((c) => c.id).sort(),
      "两条路径后 map.children 的 id 集合应一致",
    );

    await fse.remove(agentDir);
    await fse.remove(userDir);
  });

  // ------------------------------------------------------------------
  // 场景 2：删非 root 叶子节点，parent.children 清理等价
  // ------------------------------------------------------------------
  it("删非 root 叶子：两条路径都从 parent.children 移除被删节点（等价）", async () => {
    // math → child-a（叶子）
    // 路径 A：agent
    const agentDir = path.join(process.cwd(), "data-test-g4-delete-parity-agent");
    await fse.remove(agentDir);
    const agentSvc = new MapService(agentDir);
    await agentSvc.initUser(USER_ID, subjects);
    await addLeaf(agentSvc, USER_ID, "math", "child-a", "子A");

    const tools = createAgentTools(USER_ID, agentDir);
    const agentResult = await tools.delete_node.execute!({ node_id: "child-a" });
    assert.equal(agentResult.success, true, `agent delete_node 应成功: ${agentResult.display}`);

    const agentParent = await agentSvc.readNode(USER_ID, "math");
    assert.ok(
      !agentParent.children.includes("child-a"),
      `agent 路径: math.children 不应再含 child-a，实际: ${JSON.stringify(agentParent.children)}`,
    );

    // 路径 B：用户
    const userDir = path.join(process.cwd(), "data-test-g4-delete-parity-user");
    await fse.remove(userDir);
    const userSvc = new MapService(userDir);
    await userSvc.initUser(USER_ID, subjects);
    await addLeaf(userSvc, USER_ID, "math", "child-a", "子A");

    const del = await userSvc.batchPermanentDelete(USER_ID, ["child-a"]);
    assert.equal(del.deletedCount, 1, `用户路径应删除 1 个节点，实际: ${del.deletedCount}`);

    const userParent = await userSvc.readNode(USER_ID, "math");
    assert.ok(
      !userParent.children.includes("child-a"),
      `用户路径: math.children 不应再含 child-a，实际: ${JSON.stringify(userParent.children)}`,
    );

    // 等价性：两条路径后 parent.children 完全一致
    assert.deepEqual(agentParent.children, userParent.children, "两条路径后 parent.children 应一致");

    await fse.remove(agentDir);
    await fse.remove(userDir);
  });

  // ------------------------------------------------------------------
  // 场景 3：relations 清理等价（G1 已单测，G4 在全范围对照里复述一条）
  // ------------------------------------------------------------------
  it("relations 清理：A.relations=[B]，删 B 后两条路径都从 A.relations 移除 B（等价，呼应 G1）", async () => {
    // 路径 A：agent
    const agentDir = path.join(process.cwd(), "data-test-g4-delete-parity-agent");
    await fse.remove(agentDir);
    const agentSvc = new MapService(agentDir);
    await agentSvc.initUser(USER_ID, subjects);
    await addLeaf(agentSvc, USER_ID, "math", "leaf-a", "A");
    await addLeaf(agentSvc, USER_ID, "math", "leaf-b", "B");
    const aNodeAgent = await agentSvc.readNode(USER_ID, "leaf-a");
    aNodeAgent.relations = ["leaf-b"];
    await agentSvc.writeNode(USER_ID, aNodeAgent);

    const tools = createAgentTools(USER_ID, agentDir);
    const agentResult = await tools.delete_node.execute!({ node_id: "leaf-b" });
    assert.equal(agentResult.success, true, `agent delete_node 应成功: ${agentResult.display}`);

    const aAfterAgent = await agentSvc.readNode(USER_ID, "leaf-a");
    assert.ok(
      !aAfterAgent.relations.includes("leaf-b"),
      `agent 路径: A.relations 不应再含 leaf-b，实际: ${JSON.stringify(aAfterAgent.relations)}`,
    );

    // 路径 B：用户
    const userDir = path.join(process.cwd(), "data-test-g4-delete-parity-user");
    await fse.remove(userDir);
    const userSvc = new MapService(userDir);
    await userSvc.initUser(USER_ID, subjects);
    await addLeaf(userSvc, USER_ID, "math", "leaf-a", "A");
    await addLeaf(userSvc, USER_ID, "math", "leaf-b", "B");
    const aNodeUser = await userSvc.readNode(USER_ID, "leaf-a");
    aNodeUser.relations = ["leaf-b"];
    await userSvc.writeNode(USER_ID, aNodeUser);

    const del = await userSvc.batchPermanentDelete(USER_ID, ["leaf-b"]);
    assert.equal(del.deletedCount, 1, `用户路径应删除 1 个节点，实际: ${del.deletedCount}`);

    const aAfterUser = await userSvc.readNode(USER_ID, "leaf-a");
    assert.ok(
      !aAfterUser.relations.includes("leaf-b"),
      `用户路径: A.relations 不应再含 leaf-b，实际: ${JSON.stringify(aAfterUser.relations)}`,
    );

    // 等价性：两条路径后 A.relations 完全一致
    assert.deepEqual(aAfterAgent.relations, aAfterUser.relations, "两条路径后 A.relations 应一致");

    await fse.remove(agentDir);
    await fse.remove(userDir);
  });

  // ------------------------------------------------------------------
  // 场景 4：显式守护设计差异——节点目录去留
  // ------------------------------------------------------------------
  it("设计差异守护：agent 路径节点目录移入 _trash/，用户路径节点目录彻底删除", async () => {
    // 路径 A：agent —— 节点目录应出现在 _trash/ 下，原位不存在
    const agentDir = path.join(process.cwd(), "data-test-g4-delete-parity-agent");
    await fse.remove(agentDir);
    const agentSvc = new MapService(agentDir);
    await agentSvc.initUser(USER_ID, subjects);
    await addLeaf(agentSvc, USER_ID, "math", "leaf-x", "X");

    const tools = createAgentTools(USER_ID, agentDir);
    const agentResult = await tools.delete_node.execute!({ node_id: "leaf-x" });
    assert.equal(agentResult.success, true, `agent delete_node 应成功: ${agentResult.display}`);

    assert.equal(
      await nodeDirExists(agentSvc, USER_ID, "leaf-x"),
      false,
      "agent 路径: 被删节点目录不应仍在原位 nodes/leaf-x",
    );
    assert.equal(
      await nodeInTrashDir(agentSvc, USER_ID, "leaf-x"),
      true,
      "agent 路径: 被删节点目录应在 _trash/leaf-x（设计差异：进回收站而非永久删）",
    );

    // 路径 B：用户 —— 节点目录原位不存在，_trash/ 下也不存在
    const userDir = path.join(process.cwd(), "data-test-g4-delete-parity-user");
    await fse.remove(userDir);
    const userSvc = new MapService(userDir);
    await userSvc.initUser(USER_ID, subjects);
    await addLeaf(userSvc, USER_ID, "math", "leaf-x", "X");

    const del = await userSvc.batchPermanentDelete(USER_ID, ["leaf-x"]);
    assert.equal(del.deletedCount, 1, `用户路径应删除 1 个节点，实际: ${del.deletedCount}`);

    assert.equal(
      await nodeDirExists(userSvc, USER_ID, "leaf-x"),
      false,
      "用户路径: 被删节点目录应已彻底删除（原位不存在）",
    );
    assert.equal(
      await nodeInTrashDir(userSvc, USER_ID, "leaf-x"),
      false,
      "用户路径: 被删节点目录不应出现在 _trash/（设计差异：永久删而非进回收站）",
    );

    await fse.remove(agentDir);
    await fse.remove(userDir);
  });

  // ------------------------------------------------------------------
  // 场景 5：显式守护设计差异——_trash.json 记录
  // ------------------------------------------------------------------
  it("设计差异守护：agent 路径记 _trash.json entry，用户路径不记", async () => {
    // 路径 A：agent —— _trash.json 应含被删节点 entry
    const agentDir = path.join(process.cwd(), "data-test-g4-delete-parity-agent");
    await fse.remove(agentDir);
    const agentSvc = new MapService(agentDir);
    await agentSvc.initUser(USER_ID, subjects);
    await addLeaf(agentSvc, USER_ID, "math", "leaf-y", "Y");

    const tools = createAgentTools(USER_ID, agentDir);
    const agentResult = await tools.delete_node.execute!({ node_id: "leaf-y" });
    assert.equal(agentResult.success, true, `agent delete_node 应成功: ${agentResult.display}`);

    const agentTrash = await agentSvc.readTrash(USER_ID);
    assert.ok(
      agentTrash.entries.some((e) => e.id === "leaf-y"),
      `agent 路径: _trash.json 应含 leaf-y entry（设计差异：进回收站须记元数据以便恢复），实际: ${JSON.stringify(agentTrash.entries)}`,
    );

    // 路径 B：用户 —— _trash.json 不应含被删节点 entry
    const userDir = path.join(process.cwd(), "data-test-g4-delete-parity-user");
    await fse.remove(userDir);
    const userSvc = new MapService(userDir);
    await userSvc.initUser(USER_ID, subjects);
    await addLeaf(userSvc, USER_ID, "math", "leaf-y", "Y");

    const del = await userSvc.batchPermanentDelete(USER_ID, ["leaf-y"]);
    assert.equal(del.deletedCount, 1, `用户路径应删除 1 个节点，实际: ${del.deletedCount}`);

    const userTrash = await userSvc.readTrash(USER_ID);
    assert.ok(
      !userTrash.entries.some((e) => e.id === "leaf-y"),
      `用户路径: _trash.json 不应含 leaf-y entry（设计差异：永久删不进回收站），实际: ${JSON.stringify(userTrash.entries)}`,
    );

    await fse.remove(agentDir);
    await fse.remove(userDir);
  });
});
