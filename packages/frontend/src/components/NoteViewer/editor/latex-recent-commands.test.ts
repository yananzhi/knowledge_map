import { beforeEach, describe, expect, it } from "vitest";
import {
  LATEX_RECENT_COMMANDS_STORAGE_KEY,
  MAX_RECENT_LATEX_COMMANDS,
  readRecentLatexCommands,
  recordLatexCommandUsage,
} from "./latex-recent-commands.js";

describe("latex recent commands storage", () => {
  beforeEach(() => localStorage.clear());

  it("persists most-recent-first order and deduplicates", () => {
    recordLatexCommandUsage("\\frac");
    recordLatexCommandUsage("\\sqrt");
    recordLatexCommandUsage("\\frac");

    expect(readRecentLatexCommands()).toEqual(["\\frac", "\\sqrt"]);
    expect(JSON.parse(localStorage.getItem(LATEX_RECENT_COMMANDS_STORAGE_KEY) ?? "null")).toEqual(["\\frac", "\\sqrt"]);
  });

  it("caps the recent list at MAX_RECENT_LATEX_COMMANDS", () => {
    for (let index = 0; index < MAX_RECENT_LATEX_COMMANDS + 10; index++) {
      recordLatexCommandUsage(`\\cmd${index}`);
    }
    const recent = readRecentLatexCommands();
    expect(recent).toHaveLength(MAX_RECENT_LATEX_COMMANDS);
    expect(recent[0]).toBe(`\\cmd${MAX_RECENT_LATEX_COMMANDS + 9}`);
    expect(recent[MAX_RECENT_LATEX_COMMANDS - 1]).toBe(`\\cmd${10}`);
  });

  it("ignores malformed storage contents", () => {
    localStorage.setItem(LATEX_RECENT_COMMANDS_STORAGE_KEY, "{oops");
    expect(readRecentLatexCommands()).toEqual([]);
    localStorage.setItem(LATEX_RECENT_COMMANDS_STORAGE_KEY, JSON.stringify(["plain", 42, null, "\\alpha", "\\alpha"]));
    expect(readRecentLatexCommands()).toEqual(["\\alpha"]);
  });

  it("tolerates storage failures", () => {
    const throwing = {
      getItem(): string | null {
        throw new Error("denied");
      },
      setItem(): void {
        throw new Error("quota");
      },
    };
    expect(readRecentLatexCommands(throwing)).toEqual([]);
    expect(recordLatexCommandUsage("\\alpha", throwing)).toEqual(["\\alpha"]);
  });
});