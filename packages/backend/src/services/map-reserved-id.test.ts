/**
 * map-reserved-id.test.ts — V1 Loop 实证：子 agent 建出 id="root" 的野节点并挂进地图树，
 * 与地图根 id 冲突。MapService.addNode 必须 fail-fast 拒绝保留 id。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { MapService } from "./map-service.js";
import { removeDirWithRetry } from "../_test-utils.js";

const TEST_DIR = path.join(process.cwd(), `data-test-map-reserved-${process.pid}`);

describe("MapService 保留 id  guard", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("addNode 拒绝 id='root'（与地图根冲突）", async () => {
    const svc = new MapService(TEST_DIR);
    await svc.initUser("u1", [{ id: "math", label: "数学" }]);
    await assert.rejects(
      () => svc.addNode("u1", "math", { id: "root", label: "root" }),
      /root/,
      'id="root" 应被拒绝',
    );
    // 拒绝后无残留目录
    const fse = (await import("fs-extra")).default;
    assert.equal(await fse.pathExists(path.join(TEST_DIR, "u1", "nodes", "root")), false);
  });

  it("parentId='root' 挂载仍合法（仅 node id 受限）", async () => {
    const svc = new MapService(TEST_DIR);
    await svc.initUser("u1", [{ id: "math", label: "数学" }]);
    await svc.addNode("u1", "root", { id: "top", label: "顶层" });
    const map = await svc.readMap("u1");
    assert.ok(map.children.some((c) => c.id === "top"));
  });
});
