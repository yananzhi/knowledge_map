/**
 * 计划导入文案三语齐全（子任务 2 · I18–I19）。
 *
 * 同 `i18n-plan-export-keys.test.ts` 的理由：本仓库已有"新 key 只加一种语言、
 * 靠 defaultValue 兜底冒生 key"的坏例子，导入这批文案必须三语同提交。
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

/** 纯文本 key（含 parentFallback，漏任一语言都会静默回退） */
const PLAIN_KEYS = ["titlePlan", "parentLabelPlan", "parentFallback"] as const;
/** 带插值占位的 key 及其占位符 */
const INTERPOLATED: Array<{ key: string; placeholders: string[] }> = [
  { key: "previewPlan", placeholders: ["goal", "conceptCount", "appCount", "extCount", "status"] },
  { key: "previewPlanPages", placeholders: ["pageCount", "container"] },
  { key: "importedPlan", placeholders: ["goal", "pages", "renamed", "dead"] },
  { key: "deadLinksWarn", placeholders: ["count"] },
];

function imp(dict: Record<string, unknown>): Record<string, unknown> {
  return (dict.import ?? {}) as Record<string, unknown>;
}

describe("i18n 计划导入文案三语齐全", () => {
  for (const { name, dict } of LANGS) {
    for (const key of PLAIN_KEYS) {
      it(`${name} 含 import.${key} 且非空`, () => {
        const v = imp(dict)[key];
        expect(typeof v, `${name}.import.${key} 应为字符串`).toBe("string");
        expect((v as string).length, `${name}.import.${key} 不应为空`).toBeGreaterThan(0);
      });
    }
  }

  for (const { name, dict } of LANGS) {
    for (const { key, placeholders } of INTERPOLATED) {
      it(`${name} 含 import.${key} 且带全部占位符`, () => {
        const v = imp(dict)[key];
        expect(typeof v, `${name}.import.${key} 应为字符串`).toBe("string");
        for (const p of placeholders) {
          expect(v as string, `${name}.import.${key} 应含 {{${p}}} 占位`).toContain(`{{${p}}}`);
        }
      });
    }
  }

  it("三语的占位符集合完全一致（少一个就会在那种语言下显示原始占位符）", () => {
    for (const { key, placeholders } of INTERPOLATED) {
      const expected = [...placeholders].sort().join(",");
      for (const { name, dict } of LANGS) {
        const found = [...(imp(dict)[key] as string).matchAll(/\{\{(\w+)\}\}/g)]
          .map((m) => m[1]!)
          .sort()
          .join(",");
        expect(found, `${name}.import.${key} 的占位符应与其它语言一致`).toBe(expected);
      }
    }
  });

  it("计划导入文案与既有子树导入文案不是同一串（防复制粘贴漏改）", () => {
    for (const { name, dict } of LANGS) {
      expect(imp(dict).titlePlan, `${name} 计划标题不应等于子树标题`).not.toBe(imp(dict).title);
      expect(imp(dict).parentLabelPlan, `${name} 计划父下拉标签不应等于子树标签`).not.toBe(imp(dict).parentLabel);
    }
  });

  it("I20 每个占位符在同一条文案里只出现一次（重复会渲染两遍/漏插值）", () => {
    for (const { name, dict } of LANGS) {
      for (const { key, placeholders } of INTERPOLATED) {
        const text = imp(dict)[key] as string;
        for (const p of placeholders) {
          const count = [...text.matchAll(new RegExp(`\\{\\{${p}\\}\\}`, "g"))].length;
          expect(count, `${name}.import.${key} 的 {{${p}}} 应恰好出现一次`).toBe(1);
        }
      }
    }
  });
});
