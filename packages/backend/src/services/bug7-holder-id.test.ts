/**
 * BUG-7 回归测试 — REST 编辑持锁期间 getLockHolder 返回 holderId
 *
 * 修复前：moveNode/cloneSubtree/batchPermanentDelete 内部 withWriteLock
 * 不传 holderId，持锁期间 getLockHolder 返回 null。chat turn 排队时
 * onWait 收到 holder=null，前端只能显示「其他操作正在进行」（无具体标识）。
 *
 * 修复后：这三个方法接受可选 holderId，route 层传 "rest-edit"。
 * 本测试验证 holderId 透传：withWriteLock(userId, fn, "rest-edit") 持锁期间
 * getLockHolder 返回 { sessionId: "rest-edit" }。moveNode 的透传由它委托
 * withWriteLock 覆盖（同一路径）。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { MapService } from "./map-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-bug7-holder-id");

describe("BUG-7: REST edit holderId is surfaced via getLockHolder", () => {
  let mapService: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
    mapService = new MapService(TEST_DIR);
    await mapService.initUser("user1", [{ id: "math", label: "数学" }]);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("withWriteLock(userId, fn, 'rest-edit') makes holder visible while held", async () => {
    let observedHolder: { sessionId: string } | null = null;
    let releaseGate!: () => void;
    const gate = new Promise<void>((r) => { releaseGate = r; });

    // Hold the lock with holderId="rest-edit", and observe the holder mid-flight.
    const holdP = mapService.withWriteLock("user1", async () => {
      observedHolder = mapService.getLockHolder("user1");
      await gate;
    }, "rest-edit");

    // Let the holder fn run far enough to sample getLockHolder, then release.
    await new Promise<void>((r) => setTimeout(r, 50));
    releaseGate();
    await holdP;

    assert.equal(observedHolder?.sessionId, "rest-edit",
      "getLockHolder must return the passed holderId ('rest-edit') while the lock is held");
    // After release, holder is cleared.
    assert.equal(mapService.getLockHolder("user1"), null,
      "getLockHolder must be null after the lock is released");
  });

  it("moveNode holderId surfaces a non-null holder during the move", async () => {
    // Build a child to move.
    await mapService.addNode("user1", "root", { id: "child", label: "子" });
    await mapService.addNode("user1", "root", { id: "target", label: "目标" });

    let observedHolder: { sessionId: string } | null = null;
    // Patch readFullMap (called inside moveNode) to sample the holder while
    // the move's write lock is held.
    const origReadFullMap = mapService.readFullMap.bind(mapService);
    (mapService as any).readFullMap = async function (userId: string) {
      const h = mapService.getLockHolder(userId);
      if (h && !observedHolder) observedHolder = h;
      return origReadFullMap(userId);
    };

    await mapService.moveNode("user1", "child", "target", "rest-edit");
    (mapService as any).readFullMap = origReadFullMap;

    assert.equal(observedHolder?.sessionId, "rest-edit",
      "moveNode('rest-edit') must surface a non-null holder during the move");
  });
});
