/**
 * R6 / R7 — 真实数据下子树导入/导出与批量删除不崩验证（INV-4a）
 *
 * 守护不变式：
 *  - INV-4a：真实数据（206 节点、math 子树 89 节点深 5 层）下，
 *    子树导出再导入（与现有大量节点 ID 冲突） / 批量删除大子树（级联删后代）
 *    都不崩、不卡死、服务仍可继续响应。
 *
 * 设计原则（R 主题核心）：
 *  唯一守护目标是「程序不崩」。数据对不对次要，**不崩是硬指标**。
 *  不断言数据正确、不断言一致。
 *
 * fixture（git tracked 共享资源，测试绝对不修改）：
 *  - 路径：data-test/fixtures/real-env/（686 文件，206 节点目录，map.json _version=7）
 *  - 最大子树：math（89 节点，深 5 层），其次 english（22）、chinese（17）
 *
 * 测试如何使用 fixture：
 *  beforeEach 把 fixture 复制到独立临时目录 TMP_DIR，MapService / ShareService
 *  实例化指向 TMP_DIR，userId="default"。fixture 本体绝不被写入。
 *
 * 复用 R1/R3/R4 的范式：
 *  - fixture 隔离（复制到 TMP_DIR）
 *  - expectNoCrash helper（try/catch + 超时，30s）
 *  - new MapService(TMP_DIR) + new ShareService(mapService)，userId="default"
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { MapService } from "./map-service.js";
import { ShareService } from "./share-service.js";
import { removeDirWithRetry } from "../_test-utils.js";

// ---------------------------------------------------------------------------
// fixture / 临时目录
// ---------------------------------------------------------------------------

const FIXTURE = path.join(process.cwd(), "data-test", "fixtures", "real-env");
const TMP_DIR = path.join(process.cwd(), "data-test", "real-env-tmp-r6-r7");
const USER_ID = "default";

/**
 * fixture 中最大的子树根：math（89 节点，深 5 层）。
 * 用于 R6（导出/导入冲突）与 R7（批量删除大子树）。
 * 导出 math 再 forkSubtree 到 root 下时，89 个子树 ID 全部已存在于 map 中
 * → 冲突解决在 206 节点规模上执行。
 */
const LARGE_SUBTREE_ROOT = "math";

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/**
 * 断言 fn 不抛未捕获异常、不卡死（带超时）。失败时 assert.fail。
 * 返回 fn 的返回值。
 *
 * R 主题超时给宽一点（120s 默认，大子树操作可能慢——89 节点级联删 / ID 冲突解决 +
 * git commit，Windows 高并发 smoke 下偶发慢 4-6 倍）。
 */
async function expectNoCrash<T>(
  fn: () => Promise<T>,
  timeoutMs = 120000,
): Promise<T> {
  try {
    const result = await Promise.race<T>([
      fn(),
      new Promise<T>((_, reject) =>
        setTimeout(
          () => reject(new Error(`timeout: operation hung after ${timeoutMs}ms`)),
          timeoutMs,
        ),
      ),
    ]);
    return result;
  } catch (e) {
    assert.fail(`expected no crash but: ${(e as Error).message}`);
  }
}

/**
 * 扫描 node.json 计算 nodeId 子树节点数（含自身）。
 * 用于 R7 选择真正「大」的子树，以及在断言里注明规模。
 */
async function countSubtree(dataDir: string, userId: string, rootId: string): Promise<number> {
  const nodesDir = path.join(dataDir, userId, "nodes");
  const nodeJson = await fse.readJson(path.join(nodesDir, rootId, "node.json"));
  const seen = new Set<string>();
  const visit = async (id: string): Promise<void> => {
    if (seen.has(id)) return;
    seen.add(id);
    const njPath = path.join(nodesDir, id, "node.json");
    if (!(await fse.pathExists(njPath))) return;
    const nj = await fse.readJson(njPath);
    for (const child of nj.children ?? []) {
      await visit(child);
    }
  };
  await visit(rootId);
  void nodeJson; // 仅确认根节点可读
  return seen.size;
}

// ---------------------------------------------------------------------------
// 公共夹具：复制 fixture 到 TMP_DIR
// ---------------------------------------------------------------------------

beforeEach(async () => {
  await removeDirWithRetry(TMP_DIR);
  await fse.copy(FIXTURE, TMP_DIR);
});

afterEach(async () => {
  await removeDirWithRetry(TMP_DIR);
});

// ---------------------------------------------------------------------------
// R6 — 真实数据下导出/导入子树（与现有大量节点 ID 冲突）不崩
// ---------------------------------------------------------------------------

describe("R6: 真实数据下子树导出再导入（ID 冲突）不崩 (INV-4a)", () => {
  it("exportSubtree(math) 不崩、返回 Buffer；forkSubtree 到 root 下（89 ID 与现有节点冲突）不崩、返回 ForkResult", async () => {
    const mapService = new MapService(TMP_DIR);
    const shareService = new ShareService(mapService);

    // 先确认 fixture 里 math 子树规模（用于断言冲突规模有意义）
    const subtreeSize = await countSubtree(TMP_DIR, USER_ID, LARGE_SUBTREE_ROOT);
    assert.ok(
      subtreeSize >= 20,
      `fixture 里 ${LARGE_SUBTREE_ROOT} 子树应较大（>=20 节点），实际 ${subtreeSize}；` +
        `若 fixture 结构变化需更新 R6 选型`,
    );

    // 1. 导出 math 子树 —— 不崩、返回 Buffer
    const zip = await expectNoCrash(() =>
      shareService.exportSubtree(USER_ID, LARGE_SUBTREE_ROOT),
    );
    assert.ok(Buffer.isBuffer(zip), "exportSubtree 应返回 Buffer");
    assert.ok(zip.length > 0, "导出 ZIP 应非空");

    // 2. 导入（forkSubtree）到 root 下 —— 89 个子树 ID 全部已存在于 map 中，
    //    冲突解决在 206 节点规模上执行。断言不崩、在超时内返回 ForkResult。
    const forkResult = await expectNoCrash(
      () => shareService.forkSubtree(USER_ID, zip, "root"),
      30000,
    );

    // ForkResult 结构性断言（不断言 ID 是否正确）
    assert.ok(typeof forkResult.imported_count === "number", "ForkResult.imported_count 应为 number");
    assert.ok(
      forkResult.imported_count >= 1,
      `ForkResult.imported_count 应 >= 1，实际 ${forkResult.imported_count}`,
    );

    // 3. 导入后服务仍可响应（再调 readFullMap 不崩）
    await expectNoCrash(() => mapService.readFullMap(USER_ID));

    // 不断言冲突 ID 是否被正确重命名——R 主题只守护「不崩」
    // （冲突解决可能慢或产生意外 ID，但程序不崩即达标）
  });
});

// ---------------------------------------------------------------------------
// R7 — 真实数据下批量删除一棵大子树不崩
// ---------------------------------------------------------------------------

describe("R7: 真实数据下批量删除大子树（级联删后代）不崩 (INV-4a)", () => {
  it("batchPermanentDelete(math) 级联删 89 节点不崩、返回 deletedCount > 0；删除后服务仍可响应", async () => {
    const mapService = new MapService(TMP_DIR);

    // 先确认 fixture 里 math 子树规模（用于断言删除规模有意义）
    const subtreeSize = await countSubtree(TMP_DIR, USER_ID, LARGE_SUBTREE_ROOT);
    assert.ok(
      subtreeSize >= 20,
      `fixture 里 ${LARGE_SUBTREE_ROOT} 子树应较大（>=20 节点），实际 ${subtreeSize}；` +
        `若 fixture 结构变化需更新 R7 选型`,
    );

    // 1. readFullMap 确认子树存在且规模（选真正「大」的子树）
    const fullMap = await expectNoCrash(() => mapService.readFullMap(USER_ID));
    assert.ok(
      fullMap.nodes[LARGE_SUBTREE_ROOT],
      `fixture 里应存在 ${LARGE_SUBTREE_ROOT} 节点`,
    );

    // 2. 批量删除整棵 math 子树（级联删所有后代）—— 不崩、在超时内返回
    const result = await expectNoCrash(
      () => mapService.batchPermanentDelete(USER_ID, [LARGE_SUBTREE_ROOT]),
      30000,
    );

    // 3. deletedCount > 0（级联删除应删了多个节点）
    assert.ok(
      result.deletedCount > 0,
      `deletedCount 应 > 0，实际 ${result.deletedCount}（子树规模 ${subtreeSize}）`,
    );
    assert.ok(
      result.cascadeCount >= 0,
      `cascadeCount 应 >= 0，实际 ${result.cascadeCount}`,
    );

    // 4. 删除后服务仍可响应：再调 readFullMap 不崩
    await expectNoCrash(() => mapService.readFullMap(USER_ID));

    // 不断言数据是否正确删除/残留——R 主题只守护「不崩 + 能继续响应」
  });
});
