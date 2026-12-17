/**
 * Skill 开关/用量文案三语齐全（重构 S6）。
 *
 * 同 i18n-plan-import-keys.test.ts 的理由：新 key 必须三语同提交，
 * 靠 defaultValue 兜底冒生 key 的坏例子不再重演。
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

const BUILTINS = ["batch", "learning", "recap", "skill-author", "html-authoring", "quiz"] as const;

/** 纯文本 key */
const PLAIN_KEYS = [
  "actionCheck",
  "reviewTitle",
  "reviewCheckTitle",
  "reviewConflicts",
  "reviewUnexecutable",
  "reviewAmbiguities",
  "reviewForceSave",
  "reviewBackToEdit",
  "reviewChecking",
  "reviewNone",
  "reviewAction",
  "skipReviewSave",
  "directSave",
  "reviewFailed",
  "kindSystem",
  "kindOnDemand",
  "kindLabel",
  "kindQuestion",
  "kindSystemDesc",
  "kindOnDemandDesc",
  "nextStep",
  "reselectType",
  "instructionsHintSystem",
  "actionEnable",
  "actionDisable",
  "disabledBadge",
  "toggleSuccess",
  "usageWarn",
  "builtinSection",
  "builtinReadonly",
  ...BUILTINS.map((b) => `builtinEffect_${b}`),
  ...BUILTINS.map((b) => `builtinLabel_${b}`),
] as const;

/** 带插值占位的 key 及其占位符 */
const INTERPOLATED: Array<{ key: string; placeholders: string[] }> = [
  { key: "usageBar", placeholders: ["count", "countCap", "chars"] },
  { key: "lastChanged", placeholders: ["time"] },
  { key: "disableBuiltinTitle", placeholders: ["name"] },
  { key: "disableBuiltinBody", placeholders: ["effect"] },
];

function skills(dict: Record<string, unknown>): Record<string, unknown> {
  return ((dict.settings ?? {}) as Record<string, unknown>).skills as Record<string, unknown>;
}

describe("i18n Skill 开关/用量文案三语齐全", () => {
  for (const { name, dict } of LANGS) {
    for (const key of PLAIN_KEYS) {
      it(`${name} 含 settings.skills.${key} 且非空`, () => {
        const v = skills(dict)[key];
        expect(typeof v, `${name}.settings.skills.${key} 应为字符串`).toBe("string");
        expect((v as string).length, `${name}.settings.skills.${key} 不应为空`).toBeGreaterThan(0);
      });
    }
  }

  for (const { name, dict } of LANGS) {
    for (const { key, placeholders } of INTERPOLATED) {
      it(`${name} 含 settings.skills.${key} 且带全部占位符`, () => {
        const v = skills(dict)[key];
        expect(typeof v, `${name}.settings.skills.${key} 应为字符串`).toBe("string");
        for (const p of placeholders) {
          expect(v as string, `${name}.settings.skills.${key} 应含 {{${p}}} 占位`).toContain(`{{${p}}}`);
        }
      });
    }
  }

  it("三语的占位符集合完全一致（少一个就会在那种语言下显示原始占位符）", () => {
    for (const { key, placeholders } of INTERPOLATED) {
      const expected = [...placeholders].sort().join(",");
      for (const { name, dict } of LANGS) {
        const found = [...((skills(dict)[key] as string).matchAll(/\{\{(\w+)\}\}/g))]
          .map((m) => m[1])
          .sort()
          .join(",");
        expect(found, `${name}.settings.skills.${key} 占位符集合`).toBe(expected);
      }
    }
  });
});
