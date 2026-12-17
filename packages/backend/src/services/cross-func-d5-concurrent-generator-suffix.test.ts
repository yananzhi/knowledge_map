/**
 * 交叉功能测试 D5 — import 生成的 ID 与用户即将 Ctrl+V 粘贴的克隆 ID 撞
 *
 * 守护不变式 INV-1：所有途径产生的 Node ID 永远匹配 /^[a-z][a-z0-9]*(-[a-z][a-z0-9]*)*$/，
 * 且全局唯一（同一 user 下无两个节点共享同一 ID）。
 *
 * 风险点：
 *   clone (map-service.cloneSubtree) 和 import (share-service.forkSubtree) 是
 *   两条独立的"子树复制 + ID 冲突解决"路径。若两者并发生成 ID 时基于同一份
 *   readFullMap 快照，可能各自生成相同后缀（如都生成 math-n2），导致第二个
 *   生成器写入时撞上第一个尚未提交的产物（或覆盖、或 ID 冲突）。
 *
 * 守护目标：
 *   1. 串行执行（clone→import / import→clone）：第二个生成器看到第一个的写入，
 *      后缀递增（math-n2 → math-n3），不撞。
 *   2. 并发执行（Promise.all）：withWriteLock 串行化保证下，两个新 ID 不撞。
 *   3. 全程所有新 ID 合法（匹配 NODE_ID_RE）、互不重复、都落盘可读。
 *
 * 关键代码事实（已核对）：
 *   - cloneSubtree: readFullMap + resolveIdConflicts 都在 withWriteLock 内
 *     （map-service.ts line 493-514）。
 *   - forkSubtree: readFullMap + resolveConflicts 已移入 withWriteLock 内
 *     （share-service.ts），与 cloneSubtree 一致。
 *   - 因此并发 Promise.all([clone, fork]) 时，同一 user 的 per-user 写锁
 *     串行化两者，第二个进入锁的生成器能看到第一个的写入，后缀递增
 *     （math-n2 → math-n3），不撞同一后缀。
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

const TEST_DIR = path.join(process.cwd(), "data-test", "cross-func-d5-concurrent-suffix");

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
 * 在 subjectUnderTest 下建一个两层子树 parent → child，用于后续 clone / import。
 * 节点 ID 已合法。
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

/** 用 archiver 在内存中构造一个含给定节点的 ZIP。 */
async function buildZipFromNodes(
  nodes: Array<{ node: KnowledgeNode }>,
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
  for (const { node } of nodes) {
    const { mastery, last_topic, first_learn, last_review, ...nodeData } =
      node as KnowledgeNode & Record<string, unknown>;
    archive.append(JSON.stringify(nodeData, null, 2), {
      name: `nodes/${node.id}/node.json`,
    });
  }
  await archive.finalize();
  await new Promise<void>((resolve) => {
    if (sink.writableEnded) resolve();
    else sink.on("finish", () => resolve());
  });
  return Buffer.concat(chunks);
}

describe("D5: clone 与 import 生成器不撞同一后缀", () => {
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

  // --- 串行场景：withWriteLock 串行化保证第二个看到第一个的写入 ---

  it("串行 clone→import：第二个生成器看到第一个的写入，后缀递增不撞", async () => {
    await mapService.initUser("user1", SUBJECTS);
    const parentId = "math-algebra";
    const childId = "math-algebra-linear";
    await buildTwoLevelSubtree(mapService, "user1", "math", parentId, childId);

    // 先 clone 到 chinese：源节点 math-algebra 在 existingIds 中 → 生成 math-algebra-n2
    const cloneResult = await mapService.cloneSubtree("user1", parentId, "chinese");
    assert.equal(
      cloneResult.idMap[parentId],
      `${parentId}-n2`,
      `clone 应生成 -n2，实际: ${cloneResult.idMap[parentId]}`,
    );

    // 再 fork 含 math-algebra 的 ZIP 到 chinese：
    // 此时 readFullMap 已看到 clone 写入的 math-algebra-n2，应递增到 -n3
    const nodes = await Promise.all(
      [parentId, childId].map(async (id) => ({ node: await mapService.readNode("user1", id) })),
    );
    const zipBuffer = await buildZipFromNodes(nodes, parentId);
    const importResult = await shareService.forkSubtree("user1", zipBuffer, "chinese");

    assert.equal(
      importResult.id_map[parentId],
      `${parentId}-n3`,
      `串行 clone→import：import 应递增到 -n3（看到 clone 的 -n2），实际: ${importResult.id_map[parentId]}`,
    );
    assert.equal(
      importResult.id_map[childId],
      `${childId}-n3`,
      `子节点同理应递增到 -n3，实际: ${importResult.id_map[childId]}`,
    );

    // 两个新 ID 不同
    assert.notEqual(
      cloneResult.idMap[parentId],
      importResult.id_map[parentId],
      "clone 与 import 产出了相同的新 ID（撞后缀）",
    );

    // 所有新 ID 合法
    assertAllIdsValid(Object.values(cloneResult.idMap));
    assertAllIdsValid(Object.values(importResult.id_map));
  });

  it("串行 import→clone（反序）：第二个生成器看到第一个的写入，后缀递增不撞", async () => {
    await mapService.initUser("user1", SUBJECTS);
    const parentId = "math-geometry";
    const childId = "math-geometry-angle";
    await buildTwoLevelSubtree(mapService, "user1", "math", parentId, childId);

    // 先 import：源节点在 existingIds 中 → 生成 -n2
    const nodes = await Promise.all(
      [parentId, childId].map(async (id) => ({ node: await mapService.readNode("user1", id) })),
    );
    const zipBuffer = await buildZipFromNodes(nodes, parentId);
    const importResult = await shareService.forkSubtree("user1", zipBuffer, "chinese");
    assert.equal(
      importResult.id_map[parentId],
      `${parentId}-n2`,
      `import 应生成 -n2，实际: ${importResult.id_map[parentId]}`,
    );

    // 再 clone：readFullMap 在锁内，已看到 import 写入的 -n2 → 递增到 -n3
    const cloneResult = await mapService.cloneSubtree("user1", parentId, "chinese");
    assert.equal(
      cloneResult.idMap[parentId],
      `${parentId}-n3`,
      `串行 import→clone：clone 应递增到 -n3（看到 import 的 -n2），实际: ${cloneResult.idMap[parentId]}`,
    );
    assert.equal(
      cloneResult.idMap[childId],
      `${childId}-n3`,
      `子节点同理应递增到 -n3，实际: ${cloneResult.idMap[childId]}`,
    );

    assert.notEqual(
      cloneResult.idMap[parentId],
      importResult.id_map[parentId],
      "import 与 clone 产出了相同的新 ID（撞后缀）",
    );

    assertAllIdsValid(Object.values(cloneResult.idMap));
    assertAllIdsValid(Object.values(importResult.id_map));
  });

  it("串行 clone→import：两个新节点都落盘且结构完整", async () => {
    await mapService.initUser("user1", SUBJECTS);
    const parentId = "math-fraction";
    const childId = "math-fraction-add";
    await buildTwoLevelSubtree(mapService, "user1", "math", parentId, childId);

    const cloneResult = await mapService.cloneSubtree("user1", parentId, "chinese");
    const nodes = await Promise.all(
      [parentId, childId].map(async (id) => ({ node: await mapService.readNode("user1", id) })),
    );
    const zipBuffer = await buildZipFromNodes(nodes, parentId);
    const importResult = await shareService.forkSubtree("user1", zipBuffer, "chinese");

    const fullMap = await mapService.readFullMap("user1");
    const cloneNewParent = cloneResult.idMap[parentId];
    const importNewParent = importResult.id_map[parentId];

    // 落盘校验
    assert.ok(fullMap.nodes[cloneNewParent], "clone 父节点未落盘");
    assert.ok(fullMap.nodes[cloneResult.idMap[childId]], "clone 子节点未落盘");
    assert.ok(fullMap.nodes[importNewParent], "import 父节点未落盘");
    assert.ok(fullMap.nodes[importResult.id_map[childId]], "import 子节点未落盘");

    // 结构：父的 children 指向子
    assert.deepEqual(
      fullMap.nodes[cloneNewParent].children,
      [cloneResult.idMap[childId]],
      "clone 子树结构损坏",
    );
    assert.deepEqual(
      fullMap.nodes[importNewParent].children,
      [importResult.id_map[childId]],
      "import 子树结构损坏",
    );

    // 全局 ID 唯一性：四个新 ID 互不相同
    const newIds = [
      cloneResult.idMap[parentId],
      cloneResult.idMap[childId],
      importResult.id_map[parentId],
      importResult.id_map[childId],
    ];
    assert.equal(
      new Set(newIds).size,
      newIds.length,
      `四个新 ID 存在重复: ${JSON.stringify(newIds)}`,
    );
    assertAllIdsValid(newIds);
  });

  // --- 并发场景：withWriteLock 串行化验证 ---
  //
  // forkSubtree 的 readFullMap + resolveConflicts 已移入 withWriteLock 内，
  // 与 cloneSubtree 一样。因此 Promise.all([clone, fork]) 并发时，同一 user
  // 的 per-user 写锁串行化两者：第二个进入锁的生成器能看到第一个的写入，
  // 后缀递增（math-n2 → math-n3），不撞同一后缀。
  //
  // 并发下哪个先执行不确定（clone 拿 -n2、fork 拿 -n3，或反之），所以断言用
  // "两 ID 不等"而非具体哪个是 -n2。

  it("并发 Promise.all([clone, fork]) 不撞同一后缀（fork 锁内读快照）", async () => {
    await mapService.initUser("user1", SUBJECTS);
    const parentId = "math-derivative";
    const childId = "math-derivative-rule";
    await buildTwoLevelSubtree(mapService, "user1", "math", parentId, childId);

    // 预构 ZIP，避免 exportSubtree 的异步混入并发窗口
    const nodes = await Promise.all(
      [parentId, childId].map(async (id) => ({ node: await mapService.readNode("user1", id) })),
    );
    const zipBuffer = await buildZipFromNodes(nodes, parentId);

    // 并发发起 clone 与 import，都复制同一子树到 chinese
    const [cloneResult, importResult] = await Promise.all([
      mapService.cloneSubtree("user1", parentId, "chinese"),
      shareService.forkSubtree("user1", zipBuffer, "chinese"),
    ]);

    const cloneNewParent = cloneResult.idMap[parentId];
    const importNewParent = importResult.id_map[parentId];

    // 修复后：withWriteLock 串行化，两个新 ID 不撞后缀
    assert.notEqual(
      cloneNewParent,
      importNewParent,
      `并发 clone+fork 撞同一后缀：clone=${cloneNewParent}, import=${importNewParent}（应不同）`,
    );

    // 各自的后缀应为 -n2 和 -n3（顺序不确定，集合校验）
    const newSuffixes = new Set([cloneNewParent, importNewParent]);
    assert.ok(
      newSuffixes.has(`${parentId}-n2`) && newSuffixes.has(`${parentId}-n3`),
      `修复后预期生成 ${parentId}-n2 和 ${parentId}-n3，实际: clone=${cloneNewParent}, import=${importNewParent}`,
    );

    // 各自返回的 idMap 仍应是合法 ID
    assertAllIdsValid(Object.values(cloneResult.idMap));
    assertAllIdsValid(Object.values(importResult.id_map));
  });

  it("并发 Promise.all([clone, fork]) 后落盘状态：两个子树都完整落盘", async () => {
    await mapService.initUser("user1", SUBJECTS);
    const parentId = "math-integral";
    const childId = "math-integral-by-parts";
    await buildTwoLevelSubtree(mapService, "user1", "math", parentId, childId);

    const nodes = await Promise.all(
      [parentId, childId].map(async (id) => ({ node: await mapService.readNode("user1", id) })),
    );
    const zipBuffer = await buildZipFromNodes(nodes, parentId);

    const [cloneResult, importResult] = await Promise.all([
      mapService.cloneSubtree("user1", parentId, "chinese"),
      shareService.forkSubtree("user1", zipBuffer, "chinese"),
    ]);

    // 并发后读最终落盘状态
    const fullMap = await mapService.readFullMap("user1");
    const allNodeIds = Object.keys(fullMap.nodes);

    // 修复后：两个新 ID 不撞，都真实落盘
    const cloneNewParent = cloneResult.idMap[parentId];
    const cloneNewChild = cloneResult.idMap[childId];
    const importNewParent = importResult.id_map[parentId];
    const importNewChild = importResult.id_map[childId];

    // 两新父 ID 不撞
    assert.notEqual(
      cloneNewParent,
      importNewParent,
      `修复后两新父 ID 不应相同：clone=${cloneNewParent}, import=${importNewParent}`,
    );

    assert.ok(
      allNodeIds.includes(cloneNewParent),
      `clone 声明的新 ID ${cloneNewParent} 未落盘`,
    );
    assert.ok(
      allNodeIds.includes(importNewParent),
      `import 声明的新 ID ${importNewParent} 未落盘`,
    );

    // 子节点落盘校验
    assert.ok(
      allNodeIds.includes(cloneNewChild),
      `clone 子节点 ${cloneNewChild} 未落盘`,
    );
    assert.ok(
      allNodeIds.includes(importNewChild),
      `import 子节点 ${importNewChild} 未落盘`,
    );

    // 所有落盘 ID 合法
    assertAllIdsValid(allNodeIds);

    // 修复后：两 ID 不同，两个子树结构都应完整
    assert.deepEqual(
      fullMap.nodes[cloneNewParent].children,
      [cloneNewChild],
      "clone 子树结构损坏",
    );
    assert.deepEqual(
      fullMap.nodes[importNewParent].children,
      [importNewChild],
      "import 子树结构损坏",
    );
  });

  // --- ID 合法性总闸：无论串行/并发，所有新 ID 永远匹配 NODE_ID_RE ---

  it("ID 合法性：并发 clone+import 产生的全部新 ID 永远匹配 NODE_ID_RE", async () => {
    await mapService.initUser("user1", SUBJECTS);
    const parentId = "math-series";
    const childId = "math-series-convergence";
    await buildTwoLevelSubtree(mapService, "user1", "math", parentId, childId);

    const nodes = await Promise.all(
      [parentId, childId].map(async (id) => ({ node: await mapService.readNode("user1", id) })),
    );
    const zipBuffer = await buildZipFromNodes(nodes, parentId);

    const [cloneResult, importResult] = await Promise.all([
      mapService.cloneSubtree("user1", parentId, "chinese"),
      shareService.forkSubtree("user1", zipBuffer, "chinese"),
    ]);

    const allNewIds = [
      ...Object.values(cloneResult.idMap),
      ...Object.values(importResult.id_map),
    ];
    assertAllIdsValid(allNewIds);

    // 即使撞后缀，NODE_ID_RE 仍成立（-n2 是合法后缀）
    for (const id of allNewIds) {
      assert.ok(
        NODE_ID_RE.test(id),
        `ID "${id}" 不符合 NODE_ID_RE`,
      );
      assert.ok(
        !/[A-Z]/.test(id),
        `ID "${id}" 含大写，违反 NODE_ID_RE`,
      );
    }
  });
});
