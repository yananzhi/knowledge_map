import { describe, expect, it } from "vitest";
import zhCN from "./zh-CN.json";
import zhTW from "./zh-TW.json";
import enUS from "./en-US.json";

const LANGS: Array<{ name: string; dict: Record<string, unknown> }> = [
  { name: "zh-CN", dict: zhCN as Record<string, unknown> },
  { name: "zh-TW", dict: zhTW as Record<string, unknown> },
  { name: "en-US", dict: enUS as Record<string, unknown> },
];

const PLAIN_KEYS = [
  "saveConflictBanner",
  "remoteUpdated",
  "updatedToLatest",
  "viewMyChanges",
  "viewChanges",
  "reloadLatestPreservingDraft",
  "syncStopped",
  "conflictViewTitle",
  "conflictLocalVersion",
  "conflictRemoteVersion",
  "conflictBackToEditor",
  "conflictLoadLatest",
  "conflictCopyLocal",
  "conflictCopied",
  "conflictTabLocal",
  "conflictTabRemote",
  "conflictTabBase",
  "conflictViewRendered",
  "conflictViewSource",
  "conflictGroupConflict",
  "conflictGroupLocal",
  "conflictGroupRemote",
  "conflictNoOverlap",
  "conflictLabelBase",
  "conflictLabelLocal",
  "conflictLabelRemote",
  "conflictDeletedLocal",
  "conflictDeletedRemote",
  "conflictDeletedBase",
  "conflictLineRange",
  "conflictLoading",
  "conflictLoadFailed",
  "conflictMissingBase",
  "conflictKindConflict",
  "conflictKindLocal",
  "conflictKindRemote",
  "reloadLatestFailed",
] as const;

const INTERPOLATED: Readonly<Record<string, readonly string[]>> = {
  reloadLatestFailed: ["error"],
  conflictLocalVersion: ["revision"],
  conflictRemoteVersion: ["revision"],
  conflictGroupConflict: ["count"],
  conflictGroupLocal: ["count"],
  conflictGroupRemote: ["count"],
  conflictLineRange: ["range"],
  conflictLoadFailed: ["error"],
};

describe("i18n note conflict keys parity", () => {
  it("defines every new note conflict key in all three languages", () => {
    for (const lang of LANGS) {
      const note = (lang.dict.note ?? {}) as Record<string, unknown>;
      for (const key of PLAIN_KEYS) {
        expect(typeof note[key], `${lang.name} missing note.${key}`).toBe("string");
        expect((note[key] as string).trim().length, `${lang.name} empty note.${key}`).toBeGreaterThan(0);
      }
    }
  });

  it("keeps interpolation placeholders in every language", () => {
    for (const [key, placeholders] of Object.entries(INTERPOLATED)) {
      for (const lang of LANGS) {
        const note = (lang.dict.note ?? {}) as Record<string, unknown>;
        const value = String(note[key] ?? "");
        for (const placeholder of placeholders) {
          expect(value, `${lang.name} note.${key} missing {{${placeholder}}}`).toContain(`{{${placeholder}}}`);
        }
      }
    }
  });
});
