import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { MapService } from "./map-service.js";
import { removeDirWithRetry } from "../_test-utils.js";
import type { WrongBookFile } from "@knowledge-world/shared";

/**
 * G2 — 删除带 wrongbook 子节点的父节点后，错题本聚合/引用清理完整性
 *
 * 守护不变式 INV-6（级联清理完整性）：删除节点后无悬空引用，含 wrongbook 子节点。
 *
 * wrongbook 是 node_type="page:wrongbook" 的子节点，挂在知识节点下，目录内存
 * wrongbook.json。批量永久删除（batchPermanentDelete）会级联删后代 + 清理 relations。
 * 本测试守护：
 *  1. 删父节点 → wrongbook 子节点目录级联删除，wrongbook.json 不残留
 *  2. 删父节点 → 其他节点 relations 中对该 wrongbook 子节点的引用被清理
 *  3. 删后再重建 wrongbook 不会出现两份 wrongbook.json（无幽灵残留）
 *  4. 单独删 wrongbook 子节点（叶子）→ 父节点保留，children 不再含它，wrongbook.json 删除
 *
 * 关于"错题本聚合"：将多个 wrongbook 汇总展示的逻辑在前端，后端只负责存储与删除清理。
 * 后端可单测的聚合正确性 = 删除级联清理后无残留 wrongbook 节点/文件，故本测试聚焦于此。
 */
describe("G2: 删除 wrongbook 父节点后错题本聚合/引用清理", () => {
  const TEST_DIR = path.join(process.cwd(), "data-test-g2-wrongbook-cleanup");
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

  /** 构造一份含 2 条 entry 的合法 WrongBookFile。 */
  function sampleWrongbook(parentNodeId: string): WrongBookFile {
    return {
      _version: 1,
      parent_node_id: parentNodeId,
      entries: [
        {
          entry_id: "entry-frac-1",
          concept_category: "分数",
          concept: "通分",
          wrong_records: [
            {
              exam_node_id: "math-fraction",
              question_ref: "q1",
              user_answer: "3/4",
              correct_answer: "9/12",
              analysis: "未通分到同分母",
              wrong_at: "2026-06-01T00:00:00.000Z",
              question_text: "把 3/4 化为十二分之几",
              options: [],
            },
          ],
          wrong_count: 1,
          first_wrong_at: "2026-06-01T00:00:00.000Z",
          last_wrong_at: "2026-06-01T00:00:00.000Z",
          last_reviewed_at: null,
          status: "active",
          source_exam_nodes: ["math-fraction"],
        },
        {
          entry_id: "entry-dec-1",
          concept_category: "小数",
          concept: "小数转分数",
          wrong_records: [
            {
              exam_node_id: "math-fraction",
              question_ref: "q2",
              user_answer: "1/2",
              correct_answer: "3/8",
              analysis: "0.375 应为 3/8",
              wrong_at: "2026-06-02T00:00:00.000Z",
              question_text: "0.375 化为分数",
              options: [],
            },
          ],
          wrong_count: 1,
          first_wrong_at: "2026-06-02T00:00:00.000Z",
          last_wrong_at: "2026-06-02T00:00:00.000Z",
          last_reviewed_at: null,
          status: "active",
          source_exam_nodes: ["math-fraction"],
        },
      ],
    };
  }

  /** 在 parent 下建一个知识叶子节点（node_type 默认 knowledge）。 */
  async function addKnowledgeLeaf(
    id: string,
    label: string,
    parent: string,
  ): Promise<void> {
    await service.addNode(USER_ID, parent, {
      id,
      label,
      parent,
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
    });
  }

  it("删父知识节点级联删 wrongbook 子节点：wrongbook 节点目录与 wrongbook.json 均不残留", async () => {
    // math > math-fraction(知识) > math-fraction-wrongbook(page:wrongbook)
    await addKnowledgeLeaf("math-fraction", "分数", "math");
    const wbId = await service.createWrongbookNode(USER_ID, "math-fraction");
    await service.writeWrongbook(USER_ID, wbId, sampleWrongbook("math-fraction"));

    // 前置：wrongbook 节点与文件就位
    const wbDir = path.join(TEST_DIR, USER_ID, "nodes", wbId);
    const wbFile = path.join(wbDir, "wrongbook.json");
    assert.equal(await fse.pathExists(wbDir), true, "前置：wrongbook 节点目录存在");
    assert.equal(await fse.pathExists(wbFile), true, "前置：wrongbook.json 存在");

    const del = await service.batchPermanentDelete(USER_ID, ["math-fraction"]);
    // 显式删 1（math-fraction）+ 级联删 1（wrongbook 子节点）
    assert.equal(del.deletedCount, 2, `应删除 2 个节点（父+wrongbook），实际: ${del.deletedCount}`);
    assert.equal(del.cascadeCount, 1, `cascadeCount 应为 1，实际: ${del.cascadeCount}`);

    // wrongbook 节点目录与文件都不残留
    assert.equal(await fse.pathExists(wbDir), false, "wrongbook 节点目录应被级联删除");
    assert.equal(await fse.pathExists(wbFile), false, "wrongbook.json 应不残留");
    // 父节点目录也不残留
    const fracDir = path.join(TEST_DIR, USER_ID, "nodes", "math-fraction");
    assert.equal(await fse.pathExists(fracDir), false, "math-fraction 节点目录应被删除");

    // math.children 不再含 math-fraction
    const math = await service.readNode(USER_ID, "math");
    assert.ok(!math.children.includes("math-fraction"), `math.children 不应再含 math-fraction，实际: ${JSON.stringify(math.children)}`);
  });

  it("删父节点后，其他节点 relations 中对该 wrongbook 子节点的引用被清理", async () => {
    // math > math-fraction(知识, 带 wrongbook 子节点)
    // math > math-decimal(知识, relations 引用 math-fraction 的 wrongbook 子节点)
    await addKnowledgeLeaf("math-fraction", "分数", "math");
    await addKnowledgeLeaf("math-decimal", "小数", "math");
    const wbId = await service.createWrongbookNode(USER_ID, "math-fraction");
    await service.writeWrongbook(USER_ID, wbId, sampleWrongbook("math-fraction"));

    // 让 math-decimal 关联到 math-fraction 的 wrongbook 子节点
    const decimal = await service.readNode(USER_ID, "math-decimal");
    decimal.relations = [wbId];
    await service.writeNode(USER_ID, decimal);
    assert.ok(
      (await service.readNode(USER_ID, "math-decimal")).relations.includes(wbId),
      "前置：math-decimal 引用了 wrongbook 子节点",
    );

    // 删 math-fraction（级联删其 wrongbook 子节点）
    const del = await service.batchPermanentDelete(USER_ID, ["math-fraction"]);
    assert.equal(del.deletedCount, 2, `应删除 2 个节点，实际: ${del.deletedCount}`);

    // math-decimal 保留，但其 relations 不再含 wrongbook 子节点 ID
    const decimalAfter = await service.readNode(USER_ID, "math-decimal");
    assert.ok(
      !decimalAfter.relations.includes(wbId),
      `math-decimal.relations 不应再含 wrongbook 子节点 ${wbId}，实际: ${JSON.stringify(decimalAfter.relations)}`,
    );
    // math-decimal 自身未被误删
    const decimalDir = path.join(TEST_DIR, USER_ID, "nodes", "math-decimal");
    assert.equal(await fse.pathExists(decimalDir), true, "math-decimal 节点目录应保留");
  });

  it("删后再重建 wrongbook 不会出现两份 wrongbook.json（无幽灵残留）", async () => {
    await addKnowledgeLeaf("math-fraction", "分数", "math");
    const wbId1 = await service.createWrongbookNode(USER_ID, "math-fraction");
    await service.writeWrongbook(USER_ID, wbId1, sampleWrongbook("math-fraction"));

    // 删父节点
    await service.batchPermanentDelete(USER_ID, ["math-fraction"]);

    // 重新创建同结构：math > math-fraction > math-fraction-wrongbook
    await addKnowledgeLeaf("math-fraction", "分数", "math");
    const wbId2 = await service.createWrongbookNode(USER_ID, "math-fraction");
    await service.writeWrongbook(USER_ID, wbId2, sampleWrongbook("math-fraction"));

    // createWrongbookNode 是幂等的：同名父节点下应返回相同 ID
    assert.equal(wbId1, wbId2, "重建的 wrongbook 节点 ID 应与首次一致（幂等）");

    // wrongbook 节点目录下只有一份 wrongbook.json
    const wbDir = path.join(TEST_DIR, USER_ID, "nodes", wbId2);
    const wbFile = path.join(wbDir, "wrongbook.json");
    assert.equal(await fse.pathExists(wbFile), true, "wrongbook.json 应存在");
    const dirEntries = await fse.readdir(wbDir);
    const wrongbookFiles = dirEntries.filter((f) => f === "wrongbook.json");
    assert.equal(
      wrongbookFiles.length,
      1,
      `wrongbook.json 应只有一份，实际: ${JSON.stringify(dirEntries)}`,
    );

    // readWrongbook 能读到合法内容（非 null，且 entries 数量正确）
    const wb = await service.readWrongbook(USER_ID, wbId2);
    assert.ok(wb !== null, "readWrongbook 应返回非 null");
    assert.equal(wb.entries.length, 2, `wrongbook 应有 2 条 entry，实际: ${wb.entries.length}`);
    assert.equal(wb.parent_node_id, "math-fraction", "parent_node_id 应为 math-fraction");

    // findWrongbookChild 从 math-fraction 能找到 wrongbook 子节点（无幽灵导致重复）
    const found = await service.findWrongbookChild(USER_ID, "math-fraction");
    assert.equal(found, wbId2, "findWrongbookChild 应返回唯一 wrongbook 子节点，无幽灵重复");
  });

  it("单独删 wrongbook 子节点（叶子）：父节点保留，children 不再含它，wrongbook.json 删除", async () => {
    await addKnowledgeLeaf("math-fraction", "分数", "math");
    const wbId = await service.createWrongbookNode(USER_ID, "math-fraction");
    await service.writeWrongbook(USER_ID, wbId, sampleWrongbook("math-fraction"));

    // 前置：math-fraction.children 含 wrongbook 子节点
    const fracBefore = await service.readNode(USER_ID, "math-fraction");
    assert.ok(
      fracBefore.children.includes(wbId),
      `前置：math-fraction.children 应含 ${wbId}，实际: ${JSON.stringify(fracBefore.children)}`,
    );

    // 只删 wrongbook 子节点（叶子，无后代）
    const del = await service.batchPermanentDelete(USER_ID, [wbId]);
    assert.equal(del.deletedCount, 1, `应只删 1 个节点，实际: ${del.deletedCount}`);
    assert.equal(del.cascadeCount, 0, `cascadeCount 应为 0，实际: ${del.cascadeCount}`);

    // wrongbook 节点目录与文件删除
    const wbDir = path.join(TEST_DIR, USER_ID, "nodes", wbId);
    const wbFile = path.join(wbDir, "wrongbook.json");
    assert.equal(await fse.pathExists(wbDir), false, "wrongbook 节点目录应被删除");
    assert.equal(await fse.pathExists(wbFile), false, "wrongbook.json 应被删除");

    // 父节点 math-fraction 保留
    const fracDir = path.join(TEST_DIR, USER_ID, "nodes", "math-fraction");
    assert.equal(await fse.pathExists(fracDir), true, "math-fraction 节点目录应保留");

    // math-fraction.children 不再含 wrongbook 子节点
    const fracAfter = await service.readNode(USER_ID, "math-fraction");
    assert.ok(
      !fracAfter.children.includes(wbId),
      `math-fraction.children 不应再含 ${wbId}，实际: ${JSON.stringify(fracAfter.children)}`,
    );

    // findWrongbookChild 从 math-fraction 找不到 wrongbook 子节点
    const found = await service.findWrongbookChild(USER_ID, "math-fraction");
    assert.equal(found, null, "删 wrongbook 后 findWrongbookChild 应返回 null");
  });
});
