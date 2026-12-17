/**
 * i18n parity for thinking effort dropdown (settings.thinkingEffort*).
 *
 * All three supported languages must define the keys SettingsPanel renders,
 * otherwise the UI shows raw key strings in that locale.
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

const KEYS = [
  "thinkingEffortLabel",
  "thinkingEffortHint",
  "thinkingEffortDefault",
  "thinkingEffortOmit",
  "thinkingEffortInvalid",
  "thinkingEffortResponsesOnly",
] as const;

function settings(dict: Record<string, unknown>): Record<string, unknown> {
  return (dict.settings ?? {}) as Record<string, unknown>;
}

describe("i18n 思考强度文案三语言齐全", () => {
  for (const { name, dict } of LANGS) {
    for (const key of KEYS) {
      it(`${name} 含 settings.${key} 且非空`, () => {
        const v = settings(dict)[key];
        expect(typeof v, `${name}.settings.${key} 应为字符串`).toBe("string");
        expect((v as string).length, `${name}.settings.${key} 不应为空`).toBeGreaterThan(0);
      });
    }
  }

  it("三语言 label 互不相同（避免复制漏翻）", () => {
    const labels = LANGS.map(({ dict }) => settings(dict).thinkingEffortLabel as string);
    expect(new Set(labels).size).toBe(3);
  });

  it("Default 模板含 {{value}} 插值位（三语言一致）", () => {
    for (const { name, dict } of LANGS) {
      const v = settings(dict).thinkingEffortDefault as string;
      expect(v.includes("{{value}}"), `${name}.thinkingEffortDefault 应含 {{value}}`).toBe(true);
    }
  });
});
