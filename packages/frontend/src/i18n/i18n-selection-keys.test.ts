import { describe, it, expect } from "vitest";
import zhCN from "./zh-CN.json";
import zhTW from "./zh-TW.json";
import enUS from "./en-US.json";

const LANGS = [
  { name: "zh-CN", dict: zhCN as Record<string, unknown> },
  { name: "zh-TW", dict: zhTW as Record<string, unknown> },
  { name: "en-US", dict: enUS as Record<string, unknown> },
];

const KEYS = [
  "askAi",
  "menuLabel",
  "close",
  "sendToChat",
  "fillToChat",
  "removeFilled",
  "cardRequirement",
  "cardRequirementPlaceholder",
  "cardLimitReached",
  "managePrompts",
  "quickTitle",
  "manageButtonTitle",
  "fillShort",
  "sendShort",
  "expandFull",
  "collapse",
  "hintSend",
  "hintNewline",
  "emptyAdd",
  "inputPlaceholder",
  "defaultPrompt",
  "presetsLoading",
  "presetsLoadFailed",
  "noPresets",
  "truncated",
  "untitledPage",
  "questionIndex",
  "charRange",
  "viewportRatio",
  "manageTitle",
  "manageSubtitle",
  "manageTags",
  "manageAdd",
  "manageAddDisabled",
  "manageSave",
  "manageSaving",
  "manageCancel",
  "manageRestore",
  "manageSyncNote",
  "manageEditing",
  "manageCount",
  "manageMoveUp",
  "manageMoveDown",
  "manageLabelField",
  "manageLabelHint",
  "manageLabelPlaceholder",
  "managePromptField",
  "managePromptHint",
  "managePromptPlaceholder",
  "manageDelete",
  "manageInvalid",
  "manageSaveFailed",
  "managePreviewTitle",
  "managePreviewRef",
  "managePreviewEmptyLabel",
  "managePreviewEmptyPrompt",
  "manageEmptyTitle",
  "manageEmptyDesc",
  "manageEmptySaveHint",
  "manageDirty",
  "manageClean",
  "manageErrLabelRequired",
  "manageErrPromptRequired",
  "manageErrLabelDuplicate",
  "manageSummaryInvalid",
  "manageSummaryDuplicate",
  "manageUntitled",
  "manageMobileDesc",
  "manageEditTitle",
  "manageBackToList",
] as const;

function selection(dict: Record<string, unknown>): Record<string, unknown> {
  return (dict.selection ?? {}) as Record<string, unknown>;
}

describe("i18n selection menu keys", () => {
  for (const { name, dict } of LANGS) {
    it(`${name} has all selection keys`, () => {
      const sel = selection(dict);
      for (const key of KEYS) {
        expect(typeof sel[key], `${name}.selection.${key}`).toBe("string");
        expect((sel[key] as string).length).toBeGreaterThan(0);
      }
      const source = sel.source as Record<string, unknown>;
      for (const key of ["page", "note", "wrongbook", "wrongbookFallback"]) {
        expect(typeof source[key], `${name}.selection.source.${key}`).toBe("string");
      }
      const field = sel.field as Record<string, unknown>;
      for (const key of ["question", "answer", "explanation"]) {
        expect(typeof field[key], `${name}.selection.field.${key}`).toBe("string");
      }
    });
  }

  it("source templates keep the title placeholder", () => {
    for (const { name, dict } of LANGS) {
      const source = selection(dict).source as Record<string, string>;
      expect(source.page, `${name}.selection.source.page`).toContain("{{title}}");
      expect(source.note, `${name}.selection.source.note`).toContain("{{title}}");
      expect(source.wrongbook, `${name}.selection.source.wrongbook`).toContain("{{title}}");
    }
  });
});
