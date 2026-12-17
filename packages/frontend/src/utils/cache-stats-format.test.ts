/**
 * TC-M7-9：缓存数字格式化（展示纪律：n/a、不凑 100%、紧凑 K/M）。
 * ChatPanel 状态栏/footer 与 Debug Section 共用同一函数。
 */
import { describe, it, expect } from "vitest";
import {
  formatCompact,
  formatHitRate,
  formatExactTokens,
  formatTokensPerSecond,
  formatDuration,
} from "./cache-stats-format.js";

describe("M7 TC-M7-9：缓存数字格式化", () => {
  it("999/1000 不显示 100%（截断非四舍五入）", () => {
    expect(formatHitRate(999 / 1000)).toBe("99.9%");
    expect(formatHitRate(0.99999)).toBe("99.9%");
  });

  it("恰 1 显示 100%；null 显示 —", () => {
    expect(formatHitRate(1)).toBe("100%");
    expect(formatHitRate(null)).toBe("—");
    expect(formatHitRate(0)).toBe("0%");
    expect(formatHitRate(0.5)).toBe("50%");
  });

  it("紧凑 K/M：999 原样，1000→1.0K，14208→14.2K", () => {
    expect(formatCompact(999)).toBe("999");
    expect(formatCompact(1000)).toBe("1.0K");
    expect(formatCompact(14208)).toBe("14.2K");
    expect(formatCompact(2_500_000)).toBe("2.5M");
    expect(formatCompact(0)).toBe("0");
  });
});

describe("M12 TC-M12-10：三新增格式化函数", () => {
  it("formatExactTokens：千分位逗号；非法/负数 → —", () => {
    expect(formatExactTokens(1234567)).toBe("1,234,567");
    expect(formatExactTokens(999)).toBe("999");
    expect(formatExactTokens(0)).toBe("0");
    expect(formatExactTokens(-1)).toBe("—");
    expect(formatExactTokens(Number.NaN)).toBe("—");
  });

  it("formatTokensPerSecond：<10 一位小数，≥10 取整", () => {
    expect(formatTokensPerSecond(45.2)).toBe("45");
    expect(formatTokensPerSecond(9.4)).toBe("9.4");
    expect(formatTokensPerSecond(9.44)).toBe("9.4");
    expect(formatTokensPerSecond(-1)).toBe("—");
    expect(formatTokensPerSecond(Number.NaN)).toBe("—");
  });

  it("formatDuration：<60s 小数秒，≥60s 分秒", () => {
    expect(formatDuration(45200)).toBe("45.2s");
    expect(formatDuration(162000)).toBe("2m42s");
    expect(formatDuration(0)).toBe("0s");
    expect(formatDuration(-5)).toBe("—");
    expect(formatDuration(Number.NaN)).toBe("—");
  });
});
