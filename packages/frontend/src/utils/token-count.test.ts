import { describe, it, expect } from "vitest";
import { parseTokenCount, formatTokenCount, isTokenCountDraft } from "./token-count.js";

describe("parseTokenCount", () => {
  it("解析纯数字与常见 K/M 简写", () => {
    expect(parseTokenCount("1000000")).toBe(1000000);
    expect(parseTokenCount("128K")).toBe(128000);
    expect(parseTokenCount("384k")).toBe(384000);
    expect(parseTokenCount("1M")).toBe(1000000);
    expect(parseTokenCount("1.5M")).toBe(1500000);
    expect(parseTokenCount("1.5K")).toBe(1500);
  });

  it("容忍空格、逗号和临时草稿符号", () => {
    expect(parseTokenCount(" 2 M ")).toBe(2000000);
    expect(parseTokenCount("1,000,000")).toBe(1000000);
    expect(parseTokenCount("1.0001m")).toBe(1000100);
  });

  it("空串表示清空，非法/非正整数返回 null", () => {
    expect(parseTokenCount("")).toBeUndefined();
    expect(parseTokenCount("   ")).toBeUndefined();
    expect(parseTokenCount("abc")).toBeNull();
    expect(parseTokenCount("1.2.3M")).toBeNull();
    expect(parseTokenCount("0")).toBeNull();
    expect(parseTokenCount("-5")).toBeNull();
    expect(parseTokenCount("1.5")).toBeNull();
    expect(parseTokenCount("1.2345K")).toBeNull();
    expect(parseTokenCount("1X")).toBeNull();
  });
});

describe("formatTokenCount", () => {
  it("整千/整百万/小数精度允许时输出紧凑写法", () => {
    expect(formatTokenCount(1000000)).toBe("1M");
    expect(formatTokenCount(384000)).toBe("384K");
    expect(formatTokenCount(1500000)).toBe("1.5M");
    expect(formatTokenCount(30000)).toBe("30K");
    expect(formatTokenCount(1000000000)).toBe("1B");
  });

  it("不能精确紧凑表示时保留原始数字", () => {
    expect(formatTokenCount(131072)).toBe("131072");
    expect(formatTokenCount(1048576)).toBe("1048576");
  });

  it("空值输出空串", () => {
    expect(formatTokenCount(undefined)).toBe("");
  });
});

describe("isTokenCountDraft", () => {
  it("允许数字/小数点/逗号/空格和一个可选后缀", () => {
    expect(isTokenCountDraft("")).toBe(true);
    expect(isTokenCountDraft("1.")).toBe(true);
    expect(isTokenCountDraft("1.5M")).toBe(true);
    expect(isTokenCountDraft("1,000 ")).toBe(true);
    expect(isTokenCountDraft("1mx")).toBe(false);
    expect(isTokenCountDraft("abc")).toBe(false);
    expect(isTokenCountDraft("-1")).toBe(false);
  });
});
