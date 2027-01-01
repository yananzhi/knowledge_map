import { describe, it, beforeEach, afterEach } from "vitest";
import assert from "node:assert/strict";
import {
  confirmMapSwitch,
  getCurrentMapId,
  registerMapSwitchGuard,
  rewriteLegacyApiUrlForMap,
  setCurrentMapId,
} from "./map-scope.js";

describe("map-scope（前端旧地址 → 显式地图地址）", () => {
  afterEach(() => setCurrentMapId(null));

  it("地图级资源改写到显式地图地址", () => {
    assert.equal(
      rewriteLegacyApiUrlForMap("/api/map/default/stats", "map-a"),
      "/api/users/default/maps/map-a/map/stats",
    );
    assert.equal(
      rewriteLegacyApiUrlForMap("/api/pages/default/function/intro.html", "map-a"),
      "/api/users/default/maps/map-a/pages/function/intro.html",
    );
    assert.equal(
      rewriteLegacyApiUrlForMap("/api/chat/default/sessions?s=1", "map-a"),
      "/api/users/default/maps/map-a/chat/sessions?s=1",
    );
  });

  it("保留绝对地址的 origin（Electron）", () => {
    assert.equal(
      rewriteLegacyApiUrlForMap("http://localhost:3001/api/map/default", "map-b"),
      "http://localhost:3001/api/users/default/maps/map-b/map",
    );
  });

  it("调试批次控制单独改写", () => {
    assert.equal(
      rewriteLegacyApiUrlForMap("/api/debug/batch-control/default/b1/pause", "map-a"),
      "/api/users/default/maps/map-a/debug/batch-control/b1/pause",
    );
  });

  it("共享设置 / 非地图资源不改写", () => {
    for (const url of [
      "/api/config/default",
      "/api/skills/default",
      "/api/dependency-graph/default",
      "/api/users/default/maps",
      "/api/health",
    ]) {
      assert.equal(rewriteLegacyApiUrlForMap(url, "map-a"), url);
    }
  });

  it("已显式地址与无当前地图时原样返回", () => {
    const explicit = "/api/users/default/maps/map-b/map";
    assert.equal(rewriteLegacyApiUrlForMap(explicit, "map-a"), explicit);
    assert.equal(rewriteLegacyApiUrlForMap("/api/map/default", null), "/api/map/default");
  });

  it("setCurrentMapId 是唯一开关", () => {
    setCurrentMapId("map-a");
    assert.equal(getCurrentMapId(), "map-a");
    setCurrentMapId(null);
    assert.equal(getCurrentMapId(), null);
  });

  it("confirmMapSwitch 支持异步守卫并短路拒绝", async () => {
    let secondCalled = false;
    const off1 = registerMapSwitchGuard(async () => false);
    const off2 = registerMapSwitchGuard(() => {
      secondCalled = true;
      return true;
    });
    try {
      assert.equal(await confirmMapSwitch(), false);
      assert.equal(secondCalled, false);
    } finally {
      off1();
      off2();
    }

    const offOk = registerMapSwitchGuard(async () => true);
    try {
      assert.equal(await confirmMapSwitch(), true);
    } finally {
      offOk();
    }
  });
});
