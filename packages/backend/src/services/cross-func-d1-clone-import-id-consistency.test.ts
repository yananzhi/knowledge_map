/**
 * D1 — clone 子树与 import 同一子树，ID 冲突解决策略一致
 *
 * 守护不变式 INV-1：所有途径产生的 Node ID 永远匹配 /^[a-z][a-z0-9]*(-[a-z][a-z0-9]*)*$/，
 * 每段以字母开头，允许段内含数字。
 *
 * 风险点：clone (map-service.cloneSubtree) 和 import (share-service.forkSubtree)
 * 都做"子树复制 + ID 冲突解决"，逻辑分叉在两处。clone 直接调
 * resolveIdConflicts；import 经过 resolveConflicts → sanitizeId 预处理 +
 * 可选 id_prefix，再调 resolveIdConflicts。本测试守护两条路径对同一组
 * 输入产出等价的 ID 映射，且所有新 ID 合法。
 *
 * 冲突场景构造方式：
 *  Node ID 在 readFullMap 中是全局唯一的（nodes Record 以 ID 为键），
 *  因此合法的冲突来源是"重复 clone / 重复 import 同一子树到同一目标"——
 *  第一次复制后产生的新 ID 与源 ID 共存，第二次复制时源 ID 再次冲突。
 *  不能用"预先放一个同 ID 的不同节点"构造冲突，因为那会破坏 ID 全局唯一
 *  不变量，导致 readFullMap 数据错乱。
 *
 * 设计判断点（无需用户介入，已写明）：
 *  - 当不传 id_prefix 且源 ID 本身合法时，import 的 sanitize 预处理是 no-op，
 *    两条路径输入 resolveIdConflicts 的候选 ID 完全一致，因此产出必须等价。
 *  - 当传 id_prefix 时，import 路径的候选 ID 会带前缀，与 clone 不等价是
 *    预期行为；本测试不覆盖该场景（它属于 import 独有特性，不是"分叉"）。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import path from "node:path";
import { Writable } from "node:stream";
import { MapService } from "./map-service.js";
import { ShareService } from "./share-service.js";
import { NODE_ID_RE } from "./node-id-utils.js";
import {
  CURRENT_DATA_VERSION,
  type ShareZipManifest,
  type KnowledgeNode,
} from "@knowledge-world/shared";
import { CURRENT_FORMAT_VERSION } from "./share-migrators.js";

const TEST_DIR = path.join(process.cwd(), "data-test-d1-clone-import");

const SUBJECTS = [
  { id: "math", label: "数学" },
  { id: "chinese", label: "语文" },
] as const;

/**
 * 构造一个两层子树：parent → child，两者都已合法的 node ID。
 * parent 挂在 subjectUnderTest 下，用于后续 clone / export。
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
 * 用 archiver 在内存中构造一个 ZIP，包含给定的节点列表。
 * 节点 ID 必须已是合法的（符合 NODE_ID_RE）。
 */
async function buildZipFromNodes(
  nodes: Array<{ node: KnowledgeNode; html?: Record<string, string> }>,
  rootId: string,
): Promise<Buffer> {
  const archiver = (await import("archiver")).default;
  const manifest: ShareZipManifest = {
    format_version: CURRENT_FORMAT_VERSION,
    data_version: CURRENT_DATA_VERSION,
    root_id: rootId,
    exported_at: "2025-01-01T00:00:00Z",
  };
  const archive = archiver("zip", { zlib: { level: 6 } });
  const chunks: Buffer[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _enc, cb) {
      chunks.push(chunk);
      cb();
    },
  });
  archive.pipe(sink);
  archive.append(JSON.stringify(manifest, null, 2), { name: "manifest.json" });
  for (const { node, html } of nodes) {
    // 写入时剥离 mastery 相关字段（node.json 从不包含 mastery）
    const { mastery, last_topic, first_learn, last_review, ...nodeData } =
      node as KnowledgeNode & Record<string, unknown>;
    archive.append(JSON.stringify(nodeData, null, 2), {
      name: `nodes/${node.id}/node.json`,
    });
    if (html) {
      for (const [fname, content] of Object.entries(html)) {
        archive.append(content, { name: `nodes/${node.id}/${fname}` });
      }
    }
  }
  await archive.finalize();
  await new Promise<void>((resolve) => {
    if (sink.writableEnded) resolve();
    else sink.on("finish", () => resolve());
  });
  return Buffer.concat(chunks);
}

describe("D1: clone vs import ID 冲突解决一致性", () => {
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

  it("基线等价：同一子树 clone 与 import 产出相同的新 ID 映射", async () => {
    // 两个独立用户，各自初始化相同 subjects，避免跨用户污染
    await mapService.initUser("userClone", SUBJECTS);
    await mapService.initUser("userImport", SUBJECTS);

    // 在 math 下各建一个两层子树 math-algebra → math-algebra-linear
    const parentId = "math-algebra";
    const childId = "math-algebra-linear";
    await buildTwoLevelSubtree(mapService, "userClone", "math", parentId, childId);
    await buildTwoLevelSubtree(mapService, "userImport", "math", parentId, childId);

    // 路径 A：clone 到 chinese 下
    const cloneResult = await mapService.cloneSubtree(
      "userClone",
      parentId,
      "chinese",
    );

    // 路径 B：先 export 子树，再 fork 到 chinese 下
    const zipBuffer = await shareService.exportSubtree("userImport", parentId);
    const importResult = await shareService.forkSubtree(
      "userImport",
      zipBuffer,
      "chinese",
    );

    // 核心断言：两条路径对同一组输入产出完全相同的 ID 映射
    assert.deepEqual(
      cloneResult.idMap,
      importResult.id_map,
      "clone 与 import 的 ID 映射不一致",
    );

    // 所有新 ID 必须合法
    assertAllIdsValid(Object.values(cloneResult.idMap));
    assertAllIdsValid(Object.values(importResult.id_map));

    // 源节点仍在 existingIds 中（挂载在 math 下未删除），所以第一次复制即
    // 与源 ID 冲突 → 生成 -n2 后缀。两条路径都应如此（这正是等价性的体现）。
    assert.equal(
      cloneResult.idMap[parentId],
      `${parentId}-n2`,
      `源节点仍存在时第一次 clone 应生成 -n2，实际: ${cloneResult.idMap[parentId]}`,
    );
    assert.equal(
      cloneResult.idMap[childId],
      `${childId}-n2`,
      `子节点同理应生成 -n2，实际: ${cloneResult.idMap[childId]}`,
    );
  });

  it("冲突场景等价：重复复制同一子树时，clone 与 import 后缀递增策略一致", async () => {
    await mapService.initUser("userClone", SUBJECTS);
    await mapService.initUser("userImport", SUBJECTS);

    const parentId = "math-fraction";
    const childId = "math-fraction-add";
    await buildTwoLevelSubtree(mapService, "userClone", "math", parentId, childId);
    await buildTwoLevelSubtree(mapService, "userImport", "math", parentId, childId);

    // 第一次复制到 chinese。
    // 源节点 math-fraction 本身在 existingIds 中（仍在 math 下），所以第一次即冲突 → -n2。
    await mapService.cloneSubtree("userClone", parentId, "chinese");
    const zipBufferFirst = await shareService.exportSubtree("userImport", parentId);
    await shareService.forkSubtree("userImport", zipBufferFirst, "chinese");

    // 第二次复制：已有 math-fraction-n2 占位，本次递增到 -n3
    const cloneResult = await mapService.cloneSubtree(
      "userClone",
      parentId,
      "chinese",
    );
    const zipBuffer = await shareService.exportSubtree("userImport", parentId);
    const importResult = await shareService.forkSubtree(
      "userImport",
      zipBuffer,
      "chinese",
    );

    // 两条路径的冲突解决后缀策略必须一致
    assert.deepEqual(
      cloneResult.idMap,
      importResult.id_map,
      "冲突场景下 clone 与 import 的 ID 映射不一致",
    );

    // 期望：父节点第二次冲突 → math-fraction-n3；子节点同理 → math-fraction-add-n3
    assert.equal(
      cloneResult.idMap[parentId],
      "math-fraction-n3",
      `父节点第二次冲突应生成 -n3 后缀，实际: ${cloneResult.idMap[parentId]}`,
    );
    assert.equal(
      cloneResult.idMap[childId],
      "math-fraction-add-n3",
      `子节点第二次冲突应生成 -n3 后缀，实际: ${cloneResult.idMap[childId]}`,
    );

    // 所有新 ID 必须合法（匹配 NODE_ID_RE）
    assertAllIdsValid(Object.values(cloneResult.idMap));
    assertAllIdsValid(Object.values(importResult.id_map));
  });

  it("递增后缀等价：连续三次复制同一子树，clone 与 import 后缀递增策略一致", async () => {
    await mapService.initUser("userClone", SUBJECTS);
    await mapService.initUser("userImport", SUBJECTS);

    const parentId = "math-geometry";
    const childId = "math-geometry-angle";
    await buildTwoLevelSubtree(mapService, "userClone", "math", parentId, childId);
    await buildTwoLevelSubtree(mapService, "userImport", "math", parentId, childId);

    // 第一次 + 第二次复制。
    // 源节点本身在 existingIds 中，第一次即冲突 → -n2；第二次 → -n3。
    await mapService.cloneSubtree("userClone", parentId, "chinese");
    await mapService.cloneSubtree("userClone", parentId, "chinese");
    const zip1 = await shareService.exportSubtree("userImport", parentId);
    await shareService.forkSubtree("userImport", zip1, "chinese");
    await shareService.forkSubtree("userImport", zip1, "chinese");

    // 第三次复制：应递增到 -n4
    const cloneResult = await mapService.cloneSubtree(
      "userClone",
      parentId,
      "chinese",
    );
    const zip2 = await shareService.exportSubtree("userImport", parentId);
    const importResult = await shareService.forkSubtree(
      "userImport",
      zip2,
      "chinese",
    );

    assert.deepEqual(
      cloneResult.idMap,
      importResult.id_map,
      "三次复制场景下 clone 与 import 的 ID 映射不一致",
    );

    assert.equal(
      cloneResult.idMap[parentId],
      "math-geometry-n4",
      `第三次复制父节点应生成 -n4 后缀，实际: ${cloneResult.idMap[parentId]}`,
    );
    assert.equal(
      cloneResult.idMap[childId],
      "math-geometry-angle-n4",
      `第三次复制子节点应生成 -n4 后缀，实际: ${cloneResult.idMap[childId]}`,
    );

    assertAllIdsValid(Object.values(cloneResult.idMap));
    assertAllIdsValid(Object.values(importResult.id_map));
  });

  it("ID 合法性：clone 连续复制产生的全部新 ID 永远匹配 NODE_ID_RE", async () => {
    await mapService.initUser("user1", SUBJECTS);
    const parentId = "math-calculus";
    const childId = "math-calculus-limit";
    await buildTwoLevelSubtree(mapService, "user1", "math", parentId, childId);

    // 连续 clone 两次到 chinese。
    // 注意：源节点 math-calculus 本身在 existingIds 中（仍在 math 下），
    // 所以第一次 clone 即冲突 → -n2；第二次 → -n3。
    const firstClone = await mapService.cloneSubtree("user1", parentId, "chinese");
    const secondClone = await mapService.cloneSubtree("user1", parentId, "chinese");

    assertAllIdsValid(Object.values(firstClone.idMap));
    assertAllIdsValid(Object.values(secondClone.idMap));

    assert.equal(firstClone.idMap[parentId], `${parentId}-n2`);
    assert.equal(firstClone.idMap[childId], `${childId}-n2`);
    assert.equal(secondClone.idMap[parentId], `${parentId}-n3`);
    assert.equal(secondClone.idMap[childId], `${childId}-n3`);
  });

  it("ID 合法性：import 连续复制产生的全部新 ID 永远匹配 NODE_ID_RE", async () => {
    await mapService.initUser("user1", SUBJECTS);
    const parentId = "math-statistics";
    const childId = "math-statistics-mean";
    await buildTwoLevelSubtree(mapService, "user1", "math", parentId, childId);

    // export 一次，fork 两次。
    // 源节点 math-statistics 在 existingIds 中，第一次 fork 即冲突 → -n2；第二次 → -n3。
    const nodes = await Promise.all(
      [parentId, childId].map(async (id) => {
        const node = await mapService.readNode("user1", id);
        return { node, html: {} as Record<string, string> };
      }),
    );
    const zipBuffer = await buildZipFromNodes(nodes, parentId);

    const firstImport = await shareService.forkSubtree("user1", zipBuffer, "chinese");
    const secondImport = await shareService.forkSubtree("user1", zipBuffer, "chinese");

    assertAllIdsValid(Object.values(firstImport.id_map));
    assertAllIdsValid(Object.values(secondImport.id_map));

    assert.equal(firstImport.id_map[parentId], `${parentId}-n2`);
    assert.equal(firstImport.id_map[childId], `${childId}-n2`);
    assert.equal(secondImport.id_map[parentId], `${parentId}-n3`);
    assert.equal(secondImport.id_map[childId], `${childId}-n3`);
  });

  it("clone 与 import 产生的新节点都实际落盘且可读", async () => {
    await mapService.initUser("userClone", SUBJECTS);
    await mapService.initUser("userImport", SUBJECTS);

    const parentId = "math-number";
    const childId = "math-number-integer";
    await buildTwoLevelSubtree(mapService, "userClone", "math", parentId, childId);
    await buildTwoLevelSubtree(mapService, "userImport", "math", parentId, childId);

    const cloneResult = await mapService.cloneSubtree(
      "userClone",
      parentId,
      "chinese",
    );
    const zipBuffer = await shareService.exportSubtree("userImport", parentId);
    const importResult = await shareService.forkSubtree(
      "userImport",
      zipBuffer,
      "chinese",
    );

    // clone 侧落盘校验
    const cloneFullMap = await mapService.readFullMap("userClone");
    const cloneNewParentId = cloneResult.idMap[parentId];
    assert.ok(cloneFullMap.nodes[cloneNewParentId], "clone 父节点未落盘");
    assert.ok(
      cloneFullMap.nodes[cloneResult.idMap[childId]],
      "clone 子节点未落盘",
    );

    // import 侧落盘校验
    const importFullMap = await mapService.readFullMap("userImport");
    const importNewParentId = importResult.id_map[parentId];
    assert.ok(importFullMap.nodes[importNewParentId], "import 父节点未落盘");
    assert.ok(
      importFullMap.nodes[importResult.id_map[childId]],
      "import 子节点未落盘",
    );

    // 校验子树结构一致：父的 children 指向子
    assert.deepEqual(
      cloneFullMap.nodes[cloneNewParentId].children,
      [cloneResult.idMap[childId]],
    );
    assert.deepEqual(
      importFullMap.nodes[importNewParentId].children,
      [importResult.id_map[childId]],
    );
  });
});
