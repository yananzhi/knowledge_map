import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { MapService } from "../../../services/map-service.js";
import { removeDirWithRetry } from "../../../_test-utils.js";
import { makePhysicsOrderTools } from "./order-tool.js";

describe("精讲子节点顺序工具", () => {
  it("按完整子节点列表重排；漏项时拒绝且保留当前顺序", async () => {
    const dir = path.join(process.cwd(), `data-test-physics-order-${process.pid}-${Date.now()}`);
    const maps = new MapService(dir);
    try {
      await maps.initUser("u", [{ id: "physics", label: "物理" }]);
      await maps.addNode("u", "physics", { id: "gravity", label: "重力" });
      for (const id of ["gravity-direction", "gravity-concept", "gravity-size"]) await maps.addNode("u", "gravity", { id, label: id });
      const tool = makePhysicsOrderTools({ userId: "u", dataDir: dir, mapService: maps }).reorder_physics_children;
      const invalid = await tool.execute({ parent_id: "gravity", child_ids: ["gravity-concept", "gravity-size"] });
      assert.equal(invalid.success, false);
      assert.deepEqual((await maps.readNode("u", "gravity")).children, ["gravity-direction", "gravity-concept", "gravity-size"]);
      const valid = await tool.execute({ parent_id: "gravity", child_ids: ["gravity-concept", "gravity-direction", "gravity-size"] });
      assert.equal(valid.success, true);
      assert.deepEqual((await maps.readNode("u", "gravity")).children, ["gravity-concept", "gravity-direction", "gravity-size"]);
    } finally {
      await removeDirWithRetry(dir);
    }
  });
});
