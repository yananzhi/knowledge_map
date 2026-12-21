import { describe, expect, it } from "vitest";
import zhCN from "./zh-CN.json";
import zhTW from "./zh-TW.json";
import enUS from "./en-US.json";

const LANGS: Array<{ name: string; dict: Record<string, unknown> }> = [
  { name: "zh-CN", dict: zhCN as Record<string, unknown> },
  { name: "zh-TW", dict: zhTW as Record<string, unknown> },
  { name: "en-US", dict: enUS as Record<string, unknown> },
];

describe("i18n note standalone keys parity", () => {
  it("defines note.standaloneInvalidLink in all three languages", () => {
    for (const lang of LANGS) {
      const note = (lang.dict.note ?? {}) as Record<string, unknown>;
      const value = note.standaloneInvalidLink;
      expect(typeof value, `${lang.name} missing note.standaloneInvalidLink`).toBe("string");
      expect((value as string).trim().length, `${lang.name} empty note.standaloneInvalidLink`).toBeGreaterThan(0);
    }
  });
});
