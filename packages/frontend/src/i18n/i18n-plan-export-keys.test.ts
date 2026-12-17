/**
 * 计划导出文案三语齐全（子任务 3 · F17/F18）。
 *
 * 为什么要单独立一条：本仓库已有坏例子（`learningPlans.itemStatus.*`、`learningPlans.status.generating`
 * 三语全缺、`learningPlans.section.extensions` 缺 zh-TW），靠 i18next 的 defaultValue 兜底，
 * 表现为切到某语言时界面冒生 key。新增文案必须三语同提交。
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

const KEYS = ["more", "exportPlan", "exportPlanWithPages"] as const;

function actions(dict: Record<string, unknown>): Record<string, unknown> {
  const learningPlans = (dict.learningPlans ?? {}) as Record<string, unknown>;
  return (learningPlans.action ?? {}) as Record<string, unknown>;
}

describe("i18n 计划导出文案三语齐全", () => {
  for (const { name, dict } of LANGS) {
    for (const key of KEYS) {
      it(`${name} 含 learningPlans.action.${key} 且非空`, () => {
        const v = actions(dict)[key];
        expect(typeof v, `${name}.learningPlans.action.${key} 应为字符串`).toBe("string");
        expect((v as string).length, `${name}.learningPlans.action.${key} 不应为空`).toBeGreaterThan(0);
      });
    }
  }

  it("三个 key 都不带插值占位（纯标签文案，误留 {{}} 会显示成原始占位符）", () => {
    for (const { name, dict } of LANGS) {
      for (const key of KEYS) {
        expect(actions(dict)[key] as string, `${name}.${key} 不应含占位符`).not.toContain("{{");
      }
    }
  });

  it("简繁英三语的「含页面」文案彼此不同（防复制粘贴漏改）", () => {
    expect(actions(zhCN)[ "exportPlanWithPages" ]).not.toBe(actions(zhTW)["exportPlanWithPages"]);
    expect(actions(zhCN)[ "exportPlanWithPages" ]).not.toBe(actions(enUS)["exportPlanWithPages"]);
  });

  it("「导出」与「导出（含页面）」在每种语言里都不是同一个字符串", () => {
    for (const { name, dict } of LANGS) {
      expect(actions(dict).exportPlan, `${name} 两项菜单文案不应相同`).not.toBe(actions(dict).exportPlanWithPages);
    }
  });
});

describe("i18n 计划导出降级/死链提示三语齐全", () => {
  function root(dict: Record<string, unknown>): Record<string, unknown> {
    return (dict.learningPlans ?? {}) as Record<string, unknown>;
  }

  for (const { name, dict } of LANGS) {
    it(`${name} 含 learningPlans.exportDegraded 且非空、无占位`, () => {
      const v = root(dict).exportDegraded;
      expect(typeof v).toBe("string");
      expect((v as string).length).toBeGreaterThan(0);
      expect(v as string).not.toContain("{{");
    });

    it(`${name} 含 learningPlans.exportPartialDead 且带 {{count}}`, () => {
      const v = root(dict).exportPartialDead;
      expect(typeof v).toBe("string");
      expect(v as string).toContain("{{count}}");
    });
  }
});
