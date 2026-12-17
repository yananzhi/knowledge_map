import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { extractCacheUsage } from "./usage-cache.js";

describe("usage-cache: extractCacheUsage", () => {
  it("TC1: V2-flat 形状归一", () => {
    assert.deepEqual(
      extractCacheUsage({ inputTokens: 100, outputTokens: 20, totalTokens: 120, cachedInputTokens: 60 }),
      { cacheRead: 60, inputTotal: 100, source: "v2-flat" },
    );
  });

  it("TC1: V3-nested 形状归一", () => {
    assert.deepEqual(
      extractCacheUsage({
        inputTokens: { total: 100, noCache: 40, cacheRead: 60, cacheWrite: 0 },
        outputTokens: { total: 20, text: 20, reasoning: 0 },
        totalTokens: 120,
      }),
      { cacheRead: 60, inputTotal: 100, source: "v3-nested" },
    );
  });

  it("TC1: 零命中是有效值，不归 absent", () => {
    assert.deepEqual(
      extractCacheUsage({ inputTokens: 100, outputTokens: 20, totalTokens: 120, cachedInputTokens: 0 }),
      { cacheRead: 0, inputTotal: 100, source: "v2-flat" },
    );
  });

  it("TC2: 缺席 fail-open（不抛错，null 保留 key）", () => {
    const cases: unknown[] = [
      undefined,
      null,
      {},
      { inputTokens: undefined, outputTokens: 5 },
      { inputTokens: { total: undefined, cacheRead: undefined } },
      { inputTokens: "100" },
      { inputTokens: NaN, cachedInputTokens: Infinity },
    ];
    for (const c of cases) {
      const r = extractCacheUsage(c);
      assert.deepEqual(r, { cacheRead: null, inputTotal: null, source: "absent" });
      assert.ok(JSON.stringify(r).includes('"cacheRead":null'));
    }
  });
});
