import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  KNOWLEDGE_MAPS_DIR,
  isValidMapId,
} from "@knowledge-world/shared";
import {
  isPathInside,
  isValidOperationId,
  legacyUserDir,
  resolveDataSpace,
  resolveLayout,
  sharedSettingsScopeFor,
} from "./paths.js";
import { MapScopeError } from "./errors.js";

describe("knowledge-maps/paths", () => {
  const dataRoot = path.resolve("data-test-multi-map-paths");

  it("解析布局根为 DATA_DIR/_knowledge-maps", () => {
    const layout = resolveLayout(dataRoot);
    assert.equal(layout.dataRoot, dataRoot);
    assert.equal(layout.layoutRoot, path.join(dataRoot, KNOWLEDGE_MAPS_DIR));
  });

  it("数据空间路径落在 _knowledge-maps/<userId> 下", () => {
    const space = resolveDataSpace(resolveLayout(dataRoot), "default");
    assert.equal(space.spaceRoot, path.join(dataRoot, "_knowledge-maps", "default"));
    assert.equal(space.catalogPath, path.join(space.spaceRoot, "catalog.json"));
    assert.equal(space.settingsDir, path.join(space.spaceRoot, "settings"));
    assert.equal(space.settingsConfigPath, path.join(space.settingsDir, "config.json"));
    assert.equal(space.skillsDir, path.join(space.settingsDir, "skills"));
    assert.equal(space.dependencyGraphDir, path.join(space.settingsDir, "dependency-graph"));
    assert.equal(space.mapsDir, path.join(space.spaceRoot, "maps"));
    assert.equal(space.operationsDir, path.join(space.spaceRoot, "operations"));
    assert.equal(space.mapDirOf("map-math"), path.join(space.mapsDir, "map-math"));
    assert.equal(
      space.operationPathOf("op-abc"),
      path.join(space.operationsDir, "op-abc.json"),
    );
  });

  it("旧布局目录仍按 DATA_DIR/<userId> 解析（只给迁移/回退）", () => {
    assert.equal(legacyUserDir(dataRoot, "default"), path.join(dataRoot, "default"));
  });

  it("拒绝非法 userId / mapId / operationId（路径越界防线）", () => {
    const layout = resolveLayout(dataRoot);
    for (const bad of ["../evil", "a/b", "", "x".repeat(65), "user.id"]) {
      assert.throws(
        () => resolveDataSpace(layout, bad),
        (err: unknown) => err instanceof MapScopeError && err.code === "INVALID_REQUEST",
        `userId=${bad} 应被拒绝`,
      );
    }

    const space = resolveDataSpace(layout, "default");
    for (const bad of ["../x", "map", "map-", "map-Upper", "map-a/b", "Map-a"]) {
      assert.throws(
        () => space.mapDirOf(bad),
        (err: unknown) => err instanceof MapScopeError && err.code === "INVALID_REQUEST",
        `mapId=${bad} 应被拒绝`,
      );
    }

    for (const bad of ["../x", "op", "op-", "x".repeat(10)]) {
      assert.throws(
        () => space.operationPathOf(bad),
        (err: unknown) => err instanceof MapScopeError && err.code === "INVALID_REQUEST",
        `operationId=${bad} 应被拒绝`,
      );
    }
  });

  it("isValidOperationId 只接受服务端生成格式", () => {
    assert.equal(isValidOperationId("op-123"), true);
    assert.equal(isValidOperationId("op-abc-def"), true);
    assert.equal(isValidOperationId("op-"), false);
    assert.equal(isValidOperationId("op-ABC"), false);
  });

  it("地图 ID 与节点 ID 同族但固定 map- 前缀", () => {
    assert.equal(isValidMapId("map-math"), true);
    assert.equal(isValidMapId("map-functions-2"), false); // 段首必须是字母
    assert.equal(isValidMapId("map-functions-n2"), true);
    assert.equal(isValidMapId("math"), false);
  });

  it("isPathInside 拒绝越界与绝对路径逃逸", () => {
    const root = path.join(dataRoot, "root");
    assert.equal(isPathInside(root, path.join(root, "a", "b")), true);
    assert.equal(isPathInside(root, root), true);
    assert.equal(isPathInside(root, path.join(root, "..", "evil")), false);
    assert.equal(isPathInside(root, path.resolve("elsewhere")), false);
  });

  it("sharedSettingsScopeFor：V1 maps 根 → 数据空间 settings；旧布局原样", () => {
    const layout = resolveLayout(dataRoot);
    const space = resolveDataSpace(layout, "default");
    assert.deepEqual(sharedSettingsScopeFor(space.mapsDir, "map-a"), {
      dataDir: space.spaceRoot,
      dirKey: "settings",
    });
    assert.deepEqual(sharedSettingsScopeFor(dataRoot, "default"), {
      dataDir: path.resolve(dataRoot),
      dirKey: "default",
    });
  });
});
