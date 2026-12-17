import { describe, expect, it } from "vitest";
import zhCN from "../../../i18n/zh-CN.json";
import enUS from "../../../i18n/en-US.json";
import zhTW from "../../../i18n/zh-TW.json";
import {
  NOTE_EDITOR_SHORTCUT_ROWS,
  NOTE_EDITOR_SLASH_KEYS,
  localizeNoteEditorSlashItems,
  toNoteEditorHelpCommands,
} from "./note-editor-help.js";

function valueAt(object: Record<string, unknown>, key: string): unknown {
  return key.split(".").reduce<unknown>((current, segment) => {
    if (typeof current !== "object" || current === null || !(segment in current)) return undefined;
    return (current as Record<string, unknown>)[segment];
  }, object);
}

describe("note editor command help", () => {
  it("localizes supported slash items, filters unsupported ones, and matches queries", () => {
    const items = [
      { key: "paragraph", title: "Paragraph", subtext: "Plain text", aliases: ["text"] },
      { key: "heading", title: "Heading 1", subtext: "Heading" },
      { key: "image", title: "Image", subtext: "Insert image" },
      { key: "emoji", title: "Emoji", subtext: "Insert emoji" },
    ];
    const translate = (key: string, fallback: string) => {
      const value = valueAt(zhCN as Record<string, unknown>, key);
      return typeof value === "string" ? value : fallback;
    };

    expect(localizeNoteEditorSlashItems(items, "", translate).map((item) => item.key)).toEqual([
      "paragraph",
      "heading",
    ]);

    const paragraph = localizeNoteEditorSlashItems(items, "正文", translate);
    expect(paragraph).toHaveLength(1);
    expect(paragraph[0]?.title).toBe("正文");
    expect(paragraph[0]?.subtext).toBe("普通正文段落");
    expect(paragraph[0]?.aliases).toContain("Paragraph");

    expect(localizeNoteEditorSlashItems(items, "heading", translate)[0]?.key).toBe("heading");
  });

  it("keeps every advertised command and shortcut translated in all locales", () => {
    for (const locale of [zhCN, zhTW, enUS] as Array<Record<string, unknown>>) {
      for (const key of NOTE_EDITOR_SLASH_KEYS) {
        expect(typeof valueAt(locale, `noteEditor.slash.${key}`)).toBe("string");
        expect(typeof valueAt(locale, `noteEditor.slashDesc.${key}`)).toBe("string");
      }
      for (const row of NOTE_EDITOR_SHORTCUT_ROWS) {
        expect(typeof valueAt(locale, row.labelKey)).toBe("string");
      }
    }
    expect(new Set(NOTE_EDITOR_SHORTCUT_ROWS.map((row) => row.id)).size)
      .toBe(NOTE_EDITOR_SHORTCUT_ROWS.length);
  });

  it("exposes command descriptions and shortcut badges to the help panel", () => {
    expect(toNoteEditorHelpCommands([
      { key: "heading", title: "标题 1", subtext: "一级标题", badge: "Ctrl+Alt+1" },
    ])).toEqual([{
      key: "heading",
      title: "标题 1",
      description: "一级标题",
      shortcut: "Ctrl+Alt+1",
    }]);
  });
});
