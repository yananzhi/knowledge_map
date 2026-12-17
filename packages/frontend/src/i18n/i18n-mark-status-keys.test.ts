/**
 * i18n parity for the knowledge-map「标记状态」submenu.
 *
 * 本仓库多次踩过"新 key 只加一种语言、另两种靠 defaultValue 兜底"的坑，
 * 故按既有 i18n-*-keys.test.ts 惯例，三语 key 必须同时存在且非空。
 */
import { describe, it, expect } from "vitest";
import zhCN from "./zh-CN.json";
import enUS from "./en-US.json";
import zhTW from "./zh-TW.json";

const DICTS = [
  { name: "zh-CN", dict: zhCN as Record<string, unknown> },
  { name: "en-US", dict: enUS as Record<string, unknown> },
  { name: "zh-TW", dict: zhTW as Record<string, unknown> },
];

function mapSection(dict: Record<string, unknown>): Record<string, unknown> {
  return (dict.map ?? {}) as Record<string, unknown>;
}

describe("i18n 标记状态文案三语齐全", () => {
  it("map.markStatus 三语齐全且非空", () => {
    for (const { name, dict } of DICTS) {
      const value = mapSection(dict).markStatus;
      expect(typeof value, `${name}.map.markStatus`).toBe("string");
      expect(String(value).length, `${name}.map.markStatus`).toBeGreaterThan(0);
    }
  });

  it("二级项复用的三个状态标签三语齐全", () => {
    for (const { name, dict } of DICTS) {
      for (const key of ["statusMastered", "statusNeedReview", "statusUnvisited"]) {
        const value = mapSection(dict)[key];
        expect(typeof value, `${name}.map.${key}`).toBe("string");
        expect(String(value).length, `${name}.map.${key}`).toBeGreaterThan(0);
      }
    }
  });
});
