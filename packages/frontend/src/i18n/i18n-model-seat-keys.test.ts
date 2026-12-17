/**
 * i18n parity for chat model seat (chat.modelSeat.*).
 *
 * All three supported languages must define the keys ModelSeat renders,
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
  "triggerFallback",
  "modelSection",
  "effortSection",
  "followGlobal",
  "effortDefault",
  "effortOmit",
  "searchPlaceholder",
  "emptyModels",
  "errorUnavailable",
  "errorUnsupportedEffort",
  "errorStreamingLocked",
  "errorGeneric",
  "staleOverride",
  "visionStripped",
  "switched",
  "loading",
] as const;

function modelSeat(dict: Record<string, unknown>): Record<string, unknown> {
  const chat = (dict.chat ?? {}) as Record<string, unknown>;
  return (chat.modelSeat ?? {}) as Record<string, unknown>;
}

describe("i18n 模型选择器文案三语言齐全", () => {
  for (const { name, dict } of LANGS) {
    for (const key of KEYS) {
      it(`${name} 含 chat.modelSeat.${key} 且非空`, () => {
        const v = modelSeat(dict)[key];
        expect(typeof v, `${name}.modelSeat.${key} 应为字符串`).toBe("string");
        expect((v as string).length, `${name}.modelSeat.${key} 不应为空`).toBeGreaterThan(0);
      });
    }
  }

  it("三语言 triggerFallback 互不相同（避免复制漏翻）", () => {
    const labels = LANGS.map(({ dict }) => modelSeat(dict).triggerFallback as string);
    expect(new Set(labels).size).toBe(3);
  });

  it("插值位一致（followGlobal={{value}}，stale={{name}}，switched={{name}}{{effort}}）", () => {
    for (const { name, dict } of LANGS) {
      const ms = modelSeat(dict);
      expect((ms.followGlobal as string).includes("{{value}}"), `${name}.followGlobal`).toBe(true);
      expect((ms.effortDefault as string).includes("{{value}}"), `${name}.effortDefault`).toBe(true);
      expect((ms.staleOverride as string).includes("{{name}}"), `${name}.staleOverride`).toBe(true);
      const sw = ms.switched as string;
      expect(sw.includes("{{name}}") && sw.includes("{{effort}}"), `${name}.switched`).toBe(true);
    }
  });
});
