/**
 * i18n parity for ask timeout_mode (chat.askUser.noTimeoutHint).
 *
 * All three supported languages must define the key the AskUserCard renders,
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

function askUser(dict: Record<string, unknown>): Record<string, unknown> {
  return ((dict.chat ?? {}) as Record<string, unknown>).askUser as Record<string, unknown> ?? {};
}

describe("i18n ask不限时提示三语言齐全", () => {
  for (const { name, dict } of LANGS) {
    it(`${name} 含 chat.askUser.noTimeoutHint 且非空`, () => {
      const v = askUser(dict).noTimeoutHint;
      expect(typeof v, `${name}.chat.askUser.noTimeoutHint 应为字符串`).toBe("string");
      expect((v as string).length, `${name}.chat.askUser.noTimeoutHint 不应为空`).toBeGreaterThan(0);
    });
  }

  it("三语言文案互不相同（避免复制漏翻）", () => {
    const labels = LANGS.map(({ dict }) => askUser(dict).noTimeoutHint as string);
    expect(new Set(labels).size).toBe(3);
  });
});
