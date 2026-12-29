import { describe, expect, it } from "vitest";
import { applyLatexCommandSuggestion, findLatexCommandToken } from "./latex-autocomplete.js";
import { getLatexCommand, type LatexCommandDefinition } from "./latex-commands.js";

function command(name: string): LatexCommandDefinition {
  const found = getLatexCommand(name);
  if (!found) throw new Error(`Missing catalog command: ${name}`);
  return found;
}

describe("findLatexCommandToken", () => {
  it("finds the command token ending at the caret", () => {
    expect(findLatexCommandToken("\\fr", 3)).toEqual({ start: 0, end: 3, query: "fr" });
    expect(findLatexCommandToken("x + \\frac", 9)).toEqual({ start: 4, end: 9, query: "frac" });
    expect(findLatexCommandToken("\\", 1)).toEqual({ start: 0, end: 1, query: "" });
  });

  it("only looks at text before the caret", () => {
    expect(findLatexCommandToken("\\frac{x}", 3)).toEqual({ start: 0, end: 3, query: "fr" });
    expect(findLatexCommandToken("\\alpha ", 7)).toBeNull();
    expect(findLatexCommandToken("\\alpha", 0)).toBeNull();
  });

  it("does not trigger on escaped backslashes or non-letter commands", () => {
    const escaped = `${"\\".repeat(2)}al`;
    expect(findLatexCommandToken(escaped, escaped.length)).toBeNull();
    const triple = `${"\\".repeat(3)}al`;
    expect(findLatexCommandToken(triple, triple.length)).toEqual({ start: 2, end: 5, query: "al" });
    expect(findLatexCommandToken("\\,", 2)).toBeNull();
    expect(findLatexCommandToken("abc", 3)).toBeNull();
    expect(findLatexCommandToken("\\alpha", 99)).toBeNull();
  });
});

describe("applyLatexCommandSuggestion", () => {
  it("inserts a parameter template and puts the caret inside the first {}", () => {
    const token = findLatexCommandToken("\\fr", 3)!;
    expect(applyLatexCommandSuggestion("\\fr", token, command("\\frac"))).toEqual({
      value: "\\frac{}{}",
      cursor: 6,
    });
  });

  it("replaces only the active token and keeps surrounding text", () => {
    const text = "a+\\fr+b";
    const token = findLatexCommandToken(text, 5)!;
    expect(applyLatexCommandSuggestion(text, token, command("\\frac"))).toEqual({
      value: "a+\\frac{}{}+b",
      cursor: 8,
    });
  });

  it("omits optional [ ] arguments (sqrt, xrightarrow, rule)", () => {
    const cases: Array<[string, string, string, number]> = [
      ["\\sqr", "\\sqrt", "\\sqrt{}", 6],
      ["\\xrightarrow", "\\xrightarrow", "\\xrightarrow{}", 13],
      ["\\rule", "\\rule", "\\rule{}{}", 6],
    ];
    for (const [typed, name, value, cursor] of cases) {
      const token = findLatexCommandToken(typed, typed.length)!;
      expect(applyLatexCommandSuggestion(typed, token, command(name))).toEqual({ value, cursor });
    }
  });

  it("adds a trailing space to word commands only when the next character would merge", () => {
    const token = findLatexCommandToken("\\al", 3)!;
    expect(applyLatexCommandSuggestion("\\al", token, command("\\alpha"))).toEqual({
      value: "\\alpha ",
      cursor: 7,
    });
    expect(applyLatexCommandSuggestion("\\al+1", token, command("\\alpha"))).toEqual({
      value: "\\alpha+1",
      cursor: 6,
    });
    expect(applyLatexCommandSuggestion("\\al {}", token, command("\\alpha"))).toEqual({
      value: "\\alpha {}",
      cursor: 6,
    });
    expect(applyLatexCommandSuggestion("{\\al}", findLatexCommandToken("{\\al}", 4)!, command("\\alpha"))).toEqual({
      value: "{\\alpha}",
      cursor: 7,
    });
    expect(applyLatexCommandSuggestion("\\alx", token, command("\\alpha"))).toEqual({
      value: "\\alpha x",
      cursor: 7,
    });
  });

  it("handles context-dependent commands per the agreed boundaries", () => {
    const leftToken = findLatexCommandToken("\\lef", 4)!;
    expect(applyLatexCommandSuggestion("\\lef", leftToken, command("\\left"))).toEqual({
      value: "\\left( \\right)",
      cursor: 7,
    });

    const biglToken = findLatexCommandToken("\\big", 4)!;
    expect(applyLatexCommandSuggestion("\\big", biglToken, command("\\bigl"))).toEqual({
      value: "\\bigl(",
      cursor: 6,
    });
    expect(applyLatexCommandSuggestion("\\big", biglToken, command("\\bigr"))).toEqual({
      value: "\\bigr)",
      cursor: 6,
    });
    expect(applyLatexCommandSuggestion("\\big", biglToken, command("\\bigm"))).toEqual({
      value: "\\bigm|",
      cursor: 6,
    });

    const beginToken = findLatexCommandToken("\\beg{matrix}", 4)!;
    expect(applyLatexCommandSuggestion("\\beg{matrix}", beginToken, command("\\begin"))).toEqual({
      value: "\\begin{matrix}",
      cursor: 6,
    });
    expect(applyLatexCommandSuggestion("\\en", findLatexCommandToken("\\en", 3)!, command("\\end"))).toEqual({
      value: "\\end",
      cursor: 4,
    });
    expect(applyLatexCommandSuggestion("\\html", findLatexCommandToken("\\html", 5)!, command("\\htmlData"))).toEqual({
      value: "\\htmlData",
      cursor: 9,
    });
  });

  it("keeps the caret inside non-math parameter templates", () => {
    const token = findLatexCommandToken("\\textcolor", 10)!;
    expect(applyLatexCommandSuggestion("\\textcolor", token, command("\\textcolor"))).toEqual({
      value: "\\textcolor{}{}",
      cursor: 11,
    });
    expect(applyLatexCommandSuggestion("\\", findLatexCommandToken("\\", 1)!, command("\\'"))).toEqual({
      value: "\\'{}",
      cursor: 3,
    });
  });
});