import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { resolveEffectiveConcurrency } from "./real-concurrency.js";

describe("resolveEffectiveConcurrency (P0-4: 写盘模式默认串行)", () => {
  it("record（force-real-and-record）→ 默认串行 1", () => {
    assert.equal(resolveEffectiveConcurrency("real", "force-real-and-record", undefined), 1);
  });

  it("refresh（keyless 写 hash/sidecar）→ 也默认串行 1", () => {
    assert.equal(resolveEffectiveConcurrency("real", "refresh", undefined), 1);
  });

  it("mixed-cache-test → 不写盘，保持 node 默认并发（undefined）", () => {
    assert.equal(resolveEffectiveConcurrency("real", "mixed-cache-test", undefined), undefined);
  });

  it("only-cached / force-real → 不写盘，不干预并发", () => {
    assert.equal(resolveEffectiveConcurrency("real", "only-cached", undefined), undefined);
    assert.equal(resolveEffectiveConcurrency("real", "force-real", undefined), undefined);
  });

  it("mock 作用域即使带 record 模式也不干预（mock 不写录制）", () => {
    assert.equal(resolveEffectiveConcurrency("mock", "force-real-and-record", undefined), undefined);
  });

  it("显式传 --test-concurrency 时尊重用户（逃生门）", () => {
    assert.equal(resolveEffectiveConcurrency("real", "force-real-and-record", 4), 4);
    assert.equal(resolveEffectiveConcurrency("real", "mixed-cache-test", 2), 2);
  });

  it("显式传 0/负数也原样返回（不做静默纠正，避免掩盖误用）", () => {
    assert.equal(resolveEffectiveConcurrency("real", "force-real-and-record", 0), 0);
  });

  it("真机分流 scope（real:replay / real:live）同样受写盘串行保护", () => {
    // 回归：只认 scope === "real" 时，新 scope 会让 refresh 丢掉串行保护 → 并发写录制不保真
    assert.equal(resolveEffectiveConcurrency("real:replay", "refresh", undefined), 1);
    assert.equal(resolveEffectiveConcurrency("real:replay", "force-real-and-record", undefined), 1);
    assert.equal(resolveEffectiveConcurrency("real:live", "refresh", undefined), 1);
  });

  it("real:replay 的非写盘模式仍不干预并发", () => {
    assert.equal(resolveEffectiveConcurrency("real:replay", "only-cached", undefined), undefined);
    assert.equal(resolveEffectiveConcurrency("real:replay", "mixed-cache-test", undefined), undefined);
  });
});
