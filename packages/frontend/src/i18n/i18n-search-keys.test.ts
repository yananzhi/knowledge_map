/**
 * i18n parity for the content-search fallback notices.
 *
 * `useLayoutState.handleSearchContentSelect` renders these two keys when a content hit's
 * file is unavailable. All three supported languages must define them, otherwise the UI
 * shows raw key strings in that locale.
 *
 * 见 plan/tmp/2026-09-19-content-search-open-file-design.md §6.2 的 F-24。
 */
import { describe, it, expect } from "vitest";
import zhCN from "./zh-CN.json";
import zhTW from "./zh-TW.json";
import enUS from "./en-US.json";

const LANGS: Array<{ name: string; dict: Record<string, unknown> }> = [
  { name: "zh-CN", dict: zhCN as Record<string, unknown> },
  { name: "zh-TW", dict: zhTW as Record<string, unknown> },
  { name: "en-US", dict: enUS as Record<string, unknown> },
];

const KEYS = ["openFallbackNotice", "noPageNotice"] as const;

function search(dict: Record<string, unknown>): Record<string, unknown> {
  return ((dict.search ?? {}) as Record<string, unknown>) ?? {};
}

describe("i18n 内容搜索降级文案三语言齐全", () => {
  for (const { name, dict } of LANGS) {
    for (const key of KEYS) {
      it(`${name} 含 search.${key} 且非空`, () => {
        const v = search(dict)[key];
        expect(typeof v, `${name}.search.${key} 应为字符串`).toBe("string");
        expect((v as string).length, `${name}.search.${key} 不应为空`).toBeGreaterThan(0);
      });
    }
  }

  it("fallback 文案必须带 {{file}} 占位（否则用户不知道是哪个文件不可用）", () => {
    for (const { name, dict } of LANGS) {
      const v = search(dict).openFallbackNotice as string;
      expect(v, `${name}.search.openFallbackNotice 应含 {{file}} 占位`).toContain("{{file}}");
    }
  });
});
