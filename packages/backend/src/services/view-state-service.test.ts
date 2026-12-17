import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import { ViewStateService } from "./view-state-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-view-state-service");

describe("ViewStateService", () => {
  let service: ViewStateService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
    service = new ViewStateService(TEST_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("缺失文件 → 返回默认空状态", async () => {
    const state = await service.readViewState("u1");
    assert.deepEqual(state.collapsedNodeIds, []);
    assert.equal(state.activeSessionId, undefined);
    assert.deepEqual(state.bySession, {});
  });

  it("损坏文件 → 返回默认空状态（不抛错）", async () => {
    await fse.ensureDir(path.join(TEST_DIR, "u1"));
    await fse.writeFile(path.join(TEST_DIR, "u1", "view-state.json"), "{not json");
    const state = await service.readViewState("u1");
    assert.deepEqual(state.bySession, {});
  });

  it("PUT 全局包 → 打服务端时间戳并持久化", async () => {
    const state = await service.putViewState("u1", {
      collapsedNodeIds: ["math"],
      activeSessionId: "s_1",
    });
    assert.deepEqual(state.collapsedNodeIds, ["math"]);
    assert.equal(state.activeSessionId, "s_1");
    assert.ok(state.globalUpdatedAt, "globalUpdatedAt 已打戳");

    const reread = await service.readViewState("u1");
    assert.deepEqual(reread.collapsedNodeIds, ["math"]);
    assert.equal(reread.globalUpdatedAt, state.globalUpdatedAt);
  });

  it("PUT 会话包 → 只推进该会话包，不碰全局包时间", async () => {
    await service.putViewState("u1", { collapsedNodeIds: [] });
    const before = await service.readViewState("u1");

    const after = await service.putViewState("u1", {
      sessionView: {
        sessionId: "s_1",
        selectedNodeId: "math-fraction",
        lastPage: {
          tabId: "page-1",
          title: "分数",
          url: "/api/pages/u1/math-fraction/intro.html",
          type: "page",
          nodeId: "math-fraction",
          htmlFile: "intro.html",
        },
        activeTabId: "page-1",
      },
    });
    assert.equal(after.bySession["s_1"]?.selectedNodeId, "math-fraction");
    assert.ok(after.bySession["s_1"]?.updatedAt, "会话包已打戳");
    assert.equal(after.globalUpdatedAt, before.globalUpdatedAt, "全局包时间戳不动");
  });

  it("activeSessionId=null → 清除指针", async () => {
    await service.putViewState("u1", { activeSessionId: "s_1" });
    const cleared = await service.putViewState("u1", { activeSessionId: null });
    assert.equal(cleared.activeSessionId, undefined);
  });

  it("clientId 随包落盘（多端定位用，不参与 LWW）", async () => {
    const state = await service.putViewState("u1", {
      clientId: "tab-xyz",
      collapsedNodeIds: ["a"],
      sessionView: { sessionId: "s_1", selectedNodeId: null, lastPage: null, activeTabId: "map" },
    });
    assert.equal(state.globalUpdatedBy, "tab-xyz");
    assert.equal(state.bySession["s_1"]?.updatedBy, "tab-xyz");
  });

  it("deleteSessionView → 只删目标会话包（幂等）", async () => {
    const put = (sid: string) =>
      service.putViewState("u1", {
        sessionView: { sessionId: sid, selectedNodeId: null, lastPage: null, activeTabId: "map" },
      });
    await put("s_1");
    await put("s_2");
    const after = await service.deleteSessionView("u1", "s_1");
    assert.equal(after.bySession["s_1"], undefined);
    assert.ok(after.bySession["s_2"], "其它会话包保留");
    const again = await service.deleteSessionView("u1", "s_1");
    assert.equal(again.bySession["s_1"], undefined);
  });
});
