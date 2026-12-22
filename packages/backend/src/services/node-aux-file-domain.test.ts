import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import os from "node:os";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "./map-service.js";
import { resetAllMapRuntimeStatesForTests } from "./concurrency/runtime-state.js";

const prevMode = process.env.KW_CONCURRENCY_MODE;

describe("node auxiliary file writes under the map gate", () => {
  let dir: string;
  let map: MapService;

  beforeEach(async () => {
    process.env.KW_CONCURRENCY_MODE = "domain";
    resetAllMapRuntimeStatesForTests();
    dir = await fse.mkdtemp(path.join(os.tmpdir(), "kw-node-aux-"));
    map = new MapService(dir);
    await map.initUser("u1", [{ id: "math", label: "数学" }]);
    await map.addNode("u1", "math", { id: "aux-node", label: "辅助文件测试" });
  });

  afterEach(async () => {
    if (prevMode === undefined) delete process.env.KW_CONCURRENCY_MODE;
    else process.env.KW_CONCURRENCY_MODE = prevMode;
    resetAllMapRuntimeStatesForTests();
    await removeDirWithRetry(dir);
  });

  it("writes nested aux files atomically for live nodes and rejects path traversal/missing nodes", async () => {
    const nodeDir = path.join(dir, "u1", "nodes", "aux-node");
    await map.writeNodeAuxFile("u1", "aux-node", "viz/_plan.json", '{"ok":true}\n');
    assert.equal(await fse.readFile(path.join(nodeDir, "viz", "_plan.json"), "utf8"), '{"ok":true}\n');

    await assert.rejects(
      () => map.writeNodeAuxFile("u1", "aux-node", "../escape.json", "x"),
      /illegal auxiliary node path/,
    );
    await assert.rejects(
      () => map.writeNodeAuxFile("u1", "missing-node", "viz/_plan.json", "x"),
      /不存在/,
    );
    assert.equal(await fse.pathExists(path.join(dir, "u1", "nodes", "missing-node")), false);

    assert.equal(await map.removeNodeAuxFile("u1", "aux-node", "viz/_plan.json"), true);
    assert.equal(await map.removeNodeAuxFile("u1", "aux-node", "viz/_plan.json"), false);

    await map.deleteNode("u1", "aux-node");
    await assert.rejects(
      () => map.writeNodeAuxFile("u1", "aux-node", "viz/_plan.json", "x"),
      /不存在/,
    );
    assert.equal(await fse.pathExists(nodeDir), false, "deleted node dir must not be resurrected");
    assert.equal(await map.removeNodeAuxFile("u1", "aux-node", "viz/_plan.json"), false);
  });
});
