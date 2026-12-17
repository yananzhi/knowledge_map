/**
 * D2 — 导出子树 → 删除原节点 → 再导入（ID 回填原位）
 *
 * 守护不变式：
 *  - INV-1：所有 Node ID 永远匹配 /^[a-z][a-z0-9]*(-[a-z][a-z0-9]*)*$/
 *  - INV-2：树结构一致性（parent↔children 双向一致、无悬挂引用）
 *
 * 核心行为（要在测试里明确守护）：
 *  "导出子树 → 删除原节点 → 再导入到原位父节点下" 时，
 *  原节点 ID 已不在 existingIds 中，resolveIdConflicts 不会加后缀，
 *  导入的节点用原 ID 回填原位，而不是新建带 -n2 后缀的 ID。
 *
 *  对照：若不删除原节点直接再导入，原 ID 仍在 existingIds 中，
 *  resolveIdConflicts 会加 -n2 后缀产生新 ID（这正是 D1 已守护的冲突路径）。
 *
 * 风险点：
 *  - resolveConflicts (share-service) 内部调 resolveIdConflicts (node-id-utils)。
 *    后者对不在 existingIds 中的候选 ID 保持原样——这是"回填原位"的语义来源。
 *    如果某天有人改成"导入总是加后缀"，本测试会失败，从而暴露行为变更。
 *  - batchPermanentDelete 级联删除后代；导出含多节点的子树后删除根，
 *    所有原 ID 都从 existingIds 移除，回填时父子关系应完整恢复。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import path from "node:path";
import { MapService } from "./map-service.js";
import { ShareService } from "./share-service.js";
import { NODE_ID_RE } from "./node-id-utils.js";

const TEST_DIR = path.join(process.cwd(), "data-test-d2-export-delete-reimport");

const SUBJECTS = [
  { id: "math", label: "数学" },
  { id: "chinese", label: "语文" },
] as const;

/** 断言所有 ID 都匹配 NODE_ID_RE。 */
function assertAllIdsValid(ids: Iterable<string>): void {
  for (const id of ids) {
    assert.ok(
      NODE_ID_RE.test(id),
      `ID "${id}" 不符合 NODE_ID_RE（含大写或段以数字开头）`,
    );
  }
}

/**
 * 构造一个两层子树：parent → child，两者 ID 均合法。
 * parent 挂在 subjectUnderTest 下。
 */
async function buildTwoLevelSubtree(
  mapService: MapService,
  userId: string,
  subjectUnderTest: string,
  parentId: string,
  childId: string,
): Promise<void> {
  await mapService.addNode(userId, subjectUnderTest, {
    id: parentId,
    label: "父节点",
    parent: subjectUnderTest,
    children: [childId],
    status: "unvisited",
    relations: [],
    tags: [],
    html_files: [],
    node_type: "knowledge",
    level: "general",
  });
  await mapService.addNode(userId, parentId, {
    id: childId,
    label: "子节点",
    parent: parentId,
    children: [],
    status: "unvisited",
    relations: [],
    tags: [],
    html_files: [],
    node_type: "knowledge",
    level: "general",
  });
}

/**
 * 校验 readFullMap 的树结构一致性（INV-2）：
 *  - 每个节点的 parent 指向存在的节点（或为 subject，subject 的 parent 为 undefined）
 *  - parent 的 children 包含本节点
 *  - 本节点的 children 都存在
 *  - 无悬挂引用
 */
function assertTreeConsistent(
  fullMap: {
    nodes: Record<
      string,
      { id: string; parent?: string; children: string[]; relations: string[] }
    >;
  },
  subjectIds: ReadonlySet<string>,
): void {
  const allIds = new Set(Object.keys(fullMap.nodes));
  for (const id of allIds) {
    const node = fullMap.nodes[id];
    // ID 合法
    assert.ok(NODE_ID_RE.test(id), `节点 ID "${id}" 不合法`);

    // subject 的 parent 为 undefined；非 subject 必须有 parent 且 parent 存在
    if (!subjectIds.has(id)) {
      assert.ok(node.parent, `非 subject 节点 "${id}" 缺少 parent`);
      assert.ok(
        node.parent && allIds.has(node.parent),
        `节点 "${id}" 的 parent "${node.parent ?? "<none>"}" 不在 nodes 中`,
      );
    }

    // 若有 parent（非 subject），parent 的 children 必须包含本节点
    if (node.parent && allIds.has(node.parent)) {
      const parent = fullMap.nodes[node.parent];
      assert.ok(
        parent.children.includes(id),
        `节点 "${id}" 不在其 parent "${node.parent}" 的 children 中`,
      );
    }

    // 本节点的 children 都必须存在
    for (const childId of node.children) {
      assert.ok(
        allIds.has(childId),
        `节点 "${id}" 的 child "${childId}" 不在 nodes 中（悬挂引用）`,
      );
      // child 的 parent 应回指本节点
      const child = fullMap.nodes[childId];
      assert.equal(
        child.parent,
        id,
        `child "${childId}" 的 parent 应为 "${id}"，实际为 "${child.parent ?? "<none>"}"`,
      );
    }

    // relations 必须都存在
    for (const relId of node.relations) {
      assert.ok(
        allIds.has(relId),
        `节点 "${id}" 的 relation "${relId}" 不在 nodes 中（悬挂引用）`,
      );
    }
  }
}

describe("D2: 导出子树 → 删除原节点 → 再导入（ID 回填原位）", () => {
  let mapService: MapService;
  let shareService: ShareService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    mapService = new MapService(TEST_DIR);
    shareService = new ShareService(mapService);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("导出→删除→导入回填原位：单节点子树，原 ID 不加后缀", async () => {
    await mapService.initUser("user1", SUBJECTS);

    const nodeId = "math-fraction";
    await mapService.addNode("user1", "math", {
      id: nodeId,
      label: "分数",
      parent: "math",
      children: [],
      status: "unvisited",
      relations: [],
      tags: [],
      html_files: [],
      node_type: "knowledge",
      level: "general",
    });

    // 导出 math-fraction 子树（单节点）
    const zip = await shareService.exportSubtree("user1", nodeId);

    // 永久删除 math-fraction（原位空出）
    const deleteResult = await mapService.batchPermanentDelete("user1", [nodeId]);
    assert.equal(deleteResult.deletedCount, 1, "应删除 1 个节点");

    // 再导入到 math 下
    const forkResult = await shareService.forkSubtree("user1", zip, "math");

    // 核心断言：原 ID 回填，不加后缀
    assert.equal(
      forkResult.id_map[nodeId],
      nodeId,
      `删除原节点后导入应回填原 ID "${nodeId}"，实际: ${forkResult.id_map[nodeId]}`,
    );
    assert.equal(forkResult.imported_count, 1);

    // 所有新 ID 合法（INV-1）
    assertAllIdsValid(Object.values(forkResult.id_map));

    // 落盘校验：节点存在、parent=math、label 一致
    const fullMap = await mapService.readFullMap("user1");
    assert.ok(fullMap.nodes[nodeId], "回填的节点未落盘");
    const restored = fullMap.nodes[nodeId];
    assert.equal(restored.parent, "math", "回填节点的 parent 应为 math");
    assert.equal(restored.label, "分数", "回填节点的 label 应与原节点一致");
    assert.deepEqual(restored.children, [], "回填节点的 children 应为空");

    // math 的 children 应包含 math-fraction
    const math = fullMap.nodes["math"];
    assert.ok(
      math.children.includes(nodeId),
      `math 的 children 应包含回填的 "${nodeId}"`,
    );

    // 树结构一致（INV-2）
    assertTreeConsistent(fullMap, new Set(["math", "chinese"]));
  });

  it("对照：导出→不删除→导入会加后缀（证明回填只在原节点被删时发生）", async () => {
    await mapService.initUser("user1", SUBJECTS);

    const nodeId = "math-fraction";
    await mapService.addNode("user1", "math", {
      id: nodeId,
      label: "分数",
      parent: "math",
      children: [],
      status: "unvisited",
      relations: [],
      tags: [],
      html_files: [],
      node_type: "knowledge",
      level: "general",
    });

    // 导出 math-fraction 子树
    const zip = await shareService.exportSubtree("user1", nodeId);

    // 不删除原节点，直接再导入到 math 下 → 原节点还在，冲突加 -n2
    const forkResult = await shareService.forkSubtree("user1", zip, "math");

    // 对照断言：原节点仍在 existingIds 中 → 加 -n2 后缀产生新 ID
    assert.equal(
      forkResult.id_map[nodeId],
      `${nodeId}-n2`,
      `原节点未删除时导入应加 -n2 后缀，实际: ${forkResult.id_map[nodeId]}`,
    );

    // 所有新 ID 合法（INV-1）
    assertAllIdsValid(Object.values(forkResult.id_map));

    // 落盘校验：原节点和新节点都在
    const fullMap = await mapService.readFullMap("user1");
    assert.ok(fullMap.nodes[nodeId], "原节点应仍在");
    assert.ok(fullMap.nodes[`${nodeId}-n2`], "带后缀的新节点应存在");
    assert.equal(
      fullMap.nodes[`${nodeId}-n2`].parent,
      "math",
      "新节点 parent 应为 math",
    );

    // math 的 children 应同时包含原节点和新节点
    const math = fullMap.nodes["math"];
    assert.ok(math.children.includes(nodeId), "math 应包含原节点");
    assert.ok(
      math.children.includes(`${nodeId}-n2`),
      "math 应包含带后缀的新节点",
    );

    // 树结构一致（INV-2）
    assertTreeConsistent(fullMap, new Set(["math", "chinese"]));
  });

  it("导出→删除→导入回填原位：含多节点的子树，父子关系完整恢复", async () => {
    await mapService.initUser("user1", SUBJECTS);

    const parentId = "math-fraction";
    const childId = "math-fraction-intro";
    await buildTwoLevelSubtree(mapService, "user1", "math", parentId, childId);

    // 导出 math-fraction 子树（含 math-fraction 和 math-fraction-intro 两个节点）
    const zip = await shareService.exportSubtree("user1", parentId);

    // 永久删除 math-fraction（级联删除 math-fraction-intro）
    const deleteResult = await mapService.batchPermanentDelete("user1", [parentId]);
    assert.equal(
      deleteResult.deletedCount,
      2,
      `应级联删除 2 个节点，实际: ${deleteResult.deletedCount}`,
    );

    // 再导入到 math 下
    const forkResult = await shareService.forkSubtree("user1", zip, "math");

    // 核心断言：两个原 ID 都回填，不加后缀
    assert.equal(
      forkResult.id_map[parentId],
      parentId,
      `父节点应回填原 ID "${parentId}"，实际: ${forkResult.id_map[parentId]}`,
    );
    assert.equal(
      forkResult.id_map[childId],
      childId,
      `子节点应回填原 ID "${childId}"，实际: ${forkResult.id_map[childId]}`,
    );
    assert.equal(forkResult.imported_count, 2);

    // 所有新 ID 合法（INV-1）
    assertAllIdsValid(Object.values(forkResult.id_map));

    // 落盘校验：父子关系完整恢复
    const fullMap = await mapService.readFullMap("user1");
    assert.ok(fullMap.nodes[parentId], "回填的父节点未落盘");
    assert.ok(fullMap.nodes[childId], "回填的子节点未落盘");

    const restoredParent = fullMap.nodes[parentId];
    const restoredChild = fullMap.nodes[childId];
    assert.equal(restoredParent.parent, "math", "父节点 parent 应为 math");
    assert.deepEqual(
      restoredParent.children,
      [childId],
      "父节点 children 应为 [childId]",
    );
    assert.equal(
      restoredChild.parent,
      parentId,
      "子节点 parent 应为 parentId",
    );
    assert.deepEqual(restoredChild.children, [], "子节点 children 应为空");

    // math 的 children 应包含回填的父节点
    const math = fullMap.nodes["math"];
    assert.ok(
      math.children.includes(parentId),
      `math 的 children 应包含回填的 "${parentId}"`,
    );

    // 树结构一致（INV-2）
    assertTreeConsistent(fullMap, new Set(["math", "chinese"]));
  });

  it("导出→删除→导入回填后树结构一致：三层子树 + relations", async () => {
    await mapService.initUser("user1", SUBJECTS);

    // 三层：math-algebra → math-algebra-linear → math-algebra-linear-map
    const grandparentId = "math-algebra";
    const parentId = "math-algebra-linear";
    const childId = "math-algebra-linear-map";

    await mapService.addNode("user1", "math", {
      id: grandparentId,
      label: "代数",
      parent: "math",
      children: [parentId],
      status: "unvisited",
      relations: [],
      tags: [],
      html_files: [],
      node_type: "knowledge",
      level: "general",
    });
    await mapService.addNode("user1", grandparentId, {
      id: parentId,
      label: "线性代数",
      parent: grandparentId,
      children: [childId],
      status: "unvisited",
      relations: [],
      tags: [],
      html_files: [],
      node_type: "knowledge",
      level: "general",
    });
    await mapService.addNode("user1", parentId, {
      id: childId,
      label: "映射",
      parent: parentId,
      children: [],
      status: "unvisited",
      relations: [grandparentId], // child 关联 grandparent
      tags: [],
      html_files: [],
      node_type: "knowledge",
      level: "general",
    });

    // 导出 grandparent 子树（含三层）
    const zip = await shareService.exportSubtree("user1", grandparentId);

    // 永久删除 grandparent（级联删除三层）
    const deleteResult = await mapService.batchPermanentDelete("user1", [grandparentId]);
    assert.equal(
      deleteResult.deletedCount,
      3,
      `应级联删除 3 个节点，实际: ${deleteResult.deletedCount}`,
    );

    // 删除后校验树结构一致（math 不应再引用 grandparent）
    const mapAfterDelete = await mapService.readFullMap("user1");
    const mathAfterDelete = mapAfterDelete.nodes["math"];
    assert.ok(
      !mathAfterDelete.children.includes(grandparentId),
      "删除后 math 不应再引用 grandparent",
    );

    // 再导入到 math 下
    const forkResult = await shareService.forkSubtree("user1", zip, "math");

    // 三个原 ID 都回填
    assert.equal(forkResult.id_map[grandparentId], grandparentId);
    assert.equal(forkResult.id_map[parentId], parentId);
    assert.equal(forkResult.id_map[childId], childId);
    assert.equal(forkResult.imported_count, 3);

    // 所有新 ID 合法（INV-1）
    assertAllIdsValid(Object.values(forkResult.id_map));

    // 落盘校验：三层父子关系 + relations 恢复
    const fullMap = await mapService.readFullMap("user1");
    const gp = fullMap.nodes[grandparentId];
    const p = fullMap.nodes[parentId];
    const c = fullMap.nodes[childId];

    assert.equal(gp.parent, "math");
    assert.deepEqual(gp.children, [parentId]);
    assert.equal(p.parent, grandparentId);
    assert.deepEqual(p.children, [childId]);
    assert.equal(c.parent, parentId);
    assert.deepEqual(c.children, []);
    // relations 应回填（grandparent 在包内，所以 relations 保留）
    assert.deepEqual(
      c.relations,
      [grandparentId],
      "child 的 relations 应回填为 grandparentId",
    );

    // math 的 children 应包含回填的 grandparent
    const math = fullMap.nodes["math"];
    assert.ok(
      math.children.includes(grandparentId),
      `math 的 children 应包含回填的 "${grandparentId}"`,
    );

    // 树结构一致（INV-2）
    assertTreeConsistent(fullMap, new Set(["math", "chinese"]));
  });

  it("回填原位后再次导入会冲突加后缀（回填 + 冲突组合）", async () => {
    await mapService.initUser("user1", SUBJECTS);

    const nodeId = "math-geometry";
    await mapService.addNode("user1", "math", {
      id: nodeId,
      label: "几何",
      parent: "math",
      children: [],
      status: "unvisited",
      relations: [],
      tags: [],
      html_files: [],
      node_type: "knowledge",
      level: "general",
    });

    const zip = await shareService.exportSubtree("user1", nodeId);

    // 删除原节点
    await mapService.batchPermanentDelete("user1", [nodeId]);

    // 第一次导入：回填原位
    const firstImport = await shareService.forkSubtree("user1", zip, "math");
    assert.equal(
      firstImport.id_map[nodeId],
      nodeId,
      "第一次导入（原位空）应回填原 ID",
    );

    // 第二次导入：原节点已回填存在，冲突加 -n2
    const secondImport = await shareService.forkSubtree("user1", zip, "math");
    assert.equal(
      secondImport.id_map[nodeId],
      `${nodeId}-n2`,
      "第二次导入（原位已占）应加 -n2 后缀",
    );

    // 所有新 ID 合法（INV-1）
    assertAllIdsValid(Object.values(firstImport.id_map));
    assertAllIdsValid(Object.values(secondImport.id_map));

    // 落盘校验：原位节点 + 后缀节点都在
    const fullMap = await mapService.readFullMap("user1");
    assert.ok(fullMap.nodes[nodeId], "回填的原位节点应存在");
    assert.ok(fullMap.nodes[`${nodeId}-n2`], "带后缀的新节点应存在");

    // 树结构一致（INV-2）
    assertTreeConsistent(fullMap, new Set(["math", "chinese"]));
  });
});
