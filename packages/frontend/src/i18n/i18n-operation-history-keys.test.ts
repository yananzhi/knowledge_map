/**
 * 操作记录文案三语齐全（P2-2b）。
 *
 * 按既有 i18n-*-keys.test.ts 惯例，三语 key 必须同时存在且非空。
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
  "title",
  "empty",
  "loading",
  "detailTitle",
  "back",
  "typeLabel",
  "routeLabel",
  "statusLabel",
  "idMapLabel",
  "summaryLabel",
  "snapshotLabel",
  "errorLabel",
  "previewUndo",
  "confirmUndo",
  "undoSuccess",
  "typeCopy",
  "typeMove",
  "typeZipImport",
  "typeDirectoryImport",
  "typeCopyUndo",
  "typeMoveUndo",
  "typeCreateMap",
  "statusCompleted",
  "statusFailed",
  "statusCancelled",
  "statusPrepared",
  "statusCommitting",
] as const;

function section(dict: Record<string, unknown>): Record<string, unknown> {
  return (dict.operationHistory ?? {}) as Record<string, unknown>;
}

describe("i18n 操作记录文案三语齐全", () => {
  for (const { name, dict } of LANGS) {
    for (const key of KEYS) {
      it(`${name} 含 operationHistory.${key} 且非空、无占位`, () => {
        const v = section(dict)[key];
        expect(typeof v, `${name}.operationHistory.${key} 应为字符串`).toBe("string");
        expect((v as string).length, `${name}.operationHistory.${key} 不应为空`).toBeGreaterThan(0);
        expect(v as string, `${name}.${key} 不应含占位符`).not.toContain("{{");
      });
    }
  }

  for (const { name, dict } of LANGS) {
    it(`${name} operationHistory.route 带源/目标占位`, () => {
      const v = section(dict).route;
      expect(typeof v).toBe("string");
      expect(v as string).toContain("{{source}}");
      expect(v as string).toContain("{{target}}");
    });

    it(`${name} operationHistory.moreObjects 带 count 占位`, () => {
      const v = section(dict).moreObjects;
      expect(typeof v).toBe("string");
      expect(v as string).toContain("{{count}}");
    });
  }

  it("简繁英三语标题彼此不同（防复制粘贴漏改）", () => {
    expect(section(zhCN).title).not.toBe(section(zhTW).title);
    expect(section(zhCN).title).not.toBe(section(enUS).title);
  });
});
