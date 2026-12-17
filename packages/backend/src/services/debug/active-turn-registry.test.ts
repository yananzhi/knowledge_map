/**
 * 应用层中止通道 — ActiveTurnRegistry 单元测试（特性：前端发 abort → 后端必定停止）
 *
 * 守护维度（对应 plan/tmp/2026-08-12-chat-abort-application-channel.md）：
 *   R1 注册/注销生命周期、结束即删（D7③④）
 *   R2 abortByUserSession 命中 → controller.aborted（D2①）
 *   R3 无命中幂等 false（D2③ / G1 前半）
 *   R4 同一 session 多个活跃 turn 全部 abort（G2）
 *   R5 abortByTraceId 命中 / 未命中（D2②）
 *   R6 attachTraceId 后按 traceId 可查（D7③ D2②）
 *   G4 双通道同时：重复 abort 幂等（AbortController.abort() 二次调用无害）
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import { ActiveTurnRegistry } from "./active-turn-registry.js";
import assert from "node:assert/strict";

describe("ActiveTurnRegistry — 应用层显式中止通道的活跃 turn 注册表", () => {
  let registry: ActiveTurnRegistry;

  beforeEach(() => {
    registry = new ActiveTurnRegistry();
  });

  afterEach(() => {
    registry.clear();
  });

  it("R1: register 创建 entry，dispose 后从注册表移除", () => {
    const controller = new AbortController();
    const entry = registry.register({ userId: "u1", sessionId: "s1", controller });

    assert.equal(registry.snapshot().length, 1);
    assert.equal(entry.sessionId, "s1");
    assert.equal(entry.traceId, null);

    entry.dispose();
    assert.equal(registry.snapshot().length, 0, "dispose 后注册表应为空");
  });

  it("R2: abortByUserSession 命中 → controller 被 abort", () => {
    const controller = new AbortController();
    registry.register({ userId: "u1", sessionId: "s1", controller });

    const result = registry.abortByUserSession("u1", "s1");

    assert.equal(result.count, 1, "应命中 1 个活跃 turn");
    assert.equal(controller.signal.aborted, true, "controller 必须被 abort");
  });

  it("R3: abortByUserSession 未命中 → 幂等 no-op，返回 count 0", () => {
    registry.register({ userId: "u1", sessionId: "s1", controller: new AbortController() });

    const noTurn = registry.abortByUserSession("u1", "s2");
    assert.equal(noTurn.count, 0, "不同 session 不应命中");

    const noUser = registry.abortByUserSession("u2", "s1");
    assert.equal(noUser.count, 0, "不同 user 不应命中");

    const nothing = registry.abortByUserSession("u-x", "s-x");
    assert.equal(nothing.count, 0, "空注册表也不抛错");
  });

  it("R4: 同一 session 多个活跃 turn（在跑 + 排队）→ 全部 abort", () => {
    const running = new AbortController();
    const queued = new AbortController();
    registry.register({ userId: "u1", sessionId: "s1", controller: running });
    registry.register({ userId: "u1", sessionId: "s1", controller: queued });

    const result = registry.abortByUserSession("u1", "s1");

    assert.equal(result.count, 2, "两个活跃 turn 都应命中");
    assert.equal(running.signal.aborted, true);
    assert.equal(queued.signal.aborted, true);
  });

  it("R5: abortByTraceId 命中 / 未命中", () => {
    const controller = new AbortController();
    const entry = registry.register({ userId: "u1", sessionId: "s1", controller });
    entry.attachTraceId("tr_abc");

    const hit = registry.abortByTraceId("tr_abc");
    assert.equal(hit.count, 1);
    assert.equal(controller.signal.aborted, true);

    const miss = registry.abortByTraceId("tr_unknown");
    assert.equal(miss.count, 0);
  });

  it("R6: attachTraceId 后 entry.traceId 同步；未 attach 时按 traceId 查不到", () => {
    const controller = new AbortController();
    const entry = registry.register({ userId: "u1", sessionId: "s1", controller });

    assert.equal(entry.traceId, null, "注册时尚无 traceId（agent-flow start 事件前）");
    const miss = registry.abortByTraceId("tr_late");
    assert.equal(miss.count, 0, "尚无 traceId 时按 traceId abort 不应命中");

    entry.attachTraceId("tr_late");
    assert.equal(entry.traceId, "tr_late");
    const hit = registry.abortByTraceId("tr_late");
    assert.equal(hit.count, 1);
  });

  it("G4: 重复 abort 幂等 — abort 已 abort 的 turn 不抛错、count 保持合理", () => {
    const controller = new AbortController();
    registry.register({ userId: "u1", sessionId: "s1", controller });

    const first = registry.abortByUserSession("u1", "s1");
    const second = registry.abortByUserSession("u1", "s1");

    assert.equal(first.count, 1);
    // 第二次命中同一条目（entry 未 dispose，controller.abort() 幂等无害）
    assert.equal(second.count, 1);
    assert.equal(controller.signal.aborted, true);
  });

  it("G1: turn 已结束（dispose 后）再 abort → 不命中，不影响新 turn", () => {
    const oldController = new AbortController();
    const oldEntry = registry.register({ userId: "u1", sessionId: "s1", controller: oldController });
    oldEntry.dispose();

    const newController = new AbortController();
    registry.register({ userId: "u1", sessionId: "s1", controller: newController });

    const result = registry.abortByUserSession("u1", "s1");
    assert.equal(result.count, 1, "只命中新 entry");
    assert.equal(oldController.signal.aborted, false, "已结束的旧 turn 不被误杀");
    assert.equal(newController.signal.aborted, true);
  });

  describe("statusByUserSession — 多页面 turn 状态查询（D5）", () => {
    it("T1: 无任何活跃 turn → idle", () => {
      assert.equal(registry.statusByUserSession("u1", "s1"), "idle");
      assert.equal(registry.statusByUserSession("u1", "s-unknown"), "idle");
    });

    it("T2: 已注册未 markRunning → queued（排队中）", () => {
      registry.register({ userId: "u1", sessionId: "s1", controller: new AbortController() });
      assert.equal(registry.statusByUserSession("u1", "s1"), "queued");
    });

    it("T3: markRunning 后 → running", () => {
      const entry = registry.register({ userId: "u1", sessionId: "s1", controller: new AbortController() });
      entry.markRunning();
      assert.equal(registry.statusByUserSession("u1", "s1"), "running");
    });

    it("T4: dispose 后回到 idle；不同 user/session 不受影响", () => {
      const entry = registry.register({ userId: "u1", sessionId: "s1", controller: new AbortController() });
      registry.register({ userId: "u2", sessionId: "s2", controller: new AbortController() });
      entry.markRunning();
      entry.dispose();

      assert.equal(registry.statusByUserSession("u1", "s1"), "idle");
      assert.equal(registry.statusByUserSession("u2", "s2"), "queued", "其它 session 的 turn 不受 dispose 影响");
    });

    it("T5: markRunning 幂等；dispose 后 markRunning 不报错", () => {
      const entry = registry.register({ userId: "u1", sessionId: "s1", controller: new AbortController() });
      entry.markRunning();
      entry.markRunning();
      assert.equal(registry.statusByUserSession("u1", "s1"), "running");
      entry.dispose();
      entry.markRunning();
      assert.equal(registry.statusByUserSession("u1", "s1"), "idle");
    });
  });
});