/**
 * R2 — 真实会员数据下 revision 轮询 + 全量 map 反复刷新不崩（INV-4a）
 *
 * 守护不变式：
 *  - INV-4a：真实数据下 revision 轮询反复触发全量 map 读取，不崩、不卡死、
 *    不 OOM、不 JSON 解析崩。操作后服务仍可响应下一个请求。
 *
 * 设计原则（R 主题）：唯一守护目标是「程序不崩」。不断言数据正确、不断言一致。
 *
 * 拆分说明：
 *  R2 原标 FE+E2E（revision 轮询 + 全量 map 刷新卡死前端）。这里拆出**后端部分**
 *  自动化——大 map 反复读取不崩（OOM/超时/JSON 解析崩是后端可测的风险）。
 *  前端"轮询拉大 map 的 UI 体感"在 jsdom 测不了真 FPS/内存，由 R8 半自动化脚本
 *  覆盖流畅度维度（见 packages/frontend/src/interactive/r8-render-perf.mjs）。
 *
 * 复用 R1/R3/R4 的 fixture 隔离范式（见 cross-func-r1-r3-r4-real-env-no-crash.test.ts）。
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { MapService } from "./map-service.js";
import { removeDirWithRetry } from "../_test-utils.js";

const FIXTURE = path.join(process.cwd(), "data-test", "fixtures", "real-env");
const TMP_DIR = path.join(process.cwd(), "data-test", "real-env-tmp-r2");
const USER_ID = "default";

/** 模拟 revision 轮询反复读取的轮次（前端轮询间隔约 3-10s，这里测连续读不崩） */
const POLL_ROUNDS = 10;

/**
 * 断言 fn 不抛未捕获异常、不卡死（带超时）。
 * R 主题超时给宽（真实数据操作慢）。
 */
async function expectNoCrash<T>(
  fn: () => Promise<T>,
  // 120s: 真实数据操作 + git commit 在 Windows 高并发 smoke 下偶发慢 6 倍。
  // 单跑本 suite 9.4s，并发下单操作可达 56s+，120s 留足余量且不掩盖真死锁。
  timeoutMs = 120000,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const result = await Promise.race([
      fn(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`expectNoCrash timeout after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
    return result as T;
  } catch (e) {
    assert.fail(`expected no crash but: ${(e as Error).message}`);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

describe("R2: 真实数据下 revision 轮询 + 全量 map 反复刷新不崩 (INV-4a)", () => {
  let mapService: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TMP_DIR);
    await fse.copy(FIXTURE, TMP_DIR);
    mapService = new MapService(TMP_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TMP_DIR);
  });

  it("readFullMap 反复读取 10 轮不崩、每轮返回相同节点数、不卡死", async () => {
    const start = Date.now();
    let lastNodeCount = 0;
    for (let i = 0; i < POLL_ROUNDS; i++) {
      const fullMap = await expectNoCrash(() => mapService.readFullMap(USER_ID));
      const nodeCount = Object.keys(fullMap.nodes).length;
      assert.ok(nodeCount > 100, `round ${i}: expected >100 nodes, got ${nodeCount}`);
      if (lastNodeCount > 0) {
        assert.equal(nodeCount, lastNodeCount, `round ${i}: node count drifted`);
      }
      lastNodeCount = nodeCount;
    }
    const elapsed = Date.now() - start;
    // 10 轮应在合理时间内完成（不卡死）。给宽上界，只守护不挂死。
    assert.ok(elapsed < 30000, `10 rounds took too long: ${elapsed}ms`);
  });

  it("readMap（轻量）反复读取 10 轮不崩、children 稳定", async () => {
    let lastChildCount = 0;
    for (let i = 0; i < POLL_ROUNDS; i++) {
      const map = await expectNoCrash(() => mapService.readMap(USER_ID));
      assert.equal(map.id, "root");
      assert.ok(map.children.length > 0, `round ${i}: empty children`);
      if (lastChildCount > 0) {
        assert.equal(map.children.length, lastChildCount, `round ${i}: children drifted`);
      }
      lastChildCount = map.children.length;
    }
  });

  it("revision 轮询模拟：交替 readMap（轻量轮询）+ readFullMap（变化时全量拉）不崩", async () => {
    // 模拟前端 useMapSyncPoller 的行为：轮询轻量 revision，变化时拉全量 map。
    // 这里没有真实 revision 接口，用 readMap 模拟轮询 + 间或 readFullMap 模拟变化刷新。
    for (let i = 0; i < POLL_ROUNDS; i++) {
      await expectNoCrash(() => mapService.readMap(USER_ID)); // 轻量轮询
      if (i % 3 === 0) {
        // 每 3 轮模拟一次"revision 变化 → 全量刷新"
        await expectNoCrash(() => mapService.readFullMap(USER_ID));
      }
    }
  });

  it("反复读取后服务仍可响应：再做一次小写操作不崩", async () => {
    // 反复读后，服务不应进入死状态——做一次小写（addNode）确认仍可响应。
    for (let i = 0; i < POLL_ROUNDS; i++) {
      await mapService.readFullMap(USER_ID);
    }
    await expectNoCrash(() =>
      mapService.addNode(USER_ID, "root", {
        id: "r2-probe-node",
        label: "R2探针",
        status: "unvisited",
        children: [],
        relations: [],
        level: "general",
        tags: [],
        node_type: "knowledge",
        html_files: [],
        guidance: null,
      }),
    );
    const node = await mapService.readNode(USER_ID, "r2-probe-node");
    assert.equal(node.label, "R2探针");
  });
});
