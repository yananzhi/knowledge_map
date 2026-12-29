import { describe, expect, it, vi } from "vitest";
import katex from "katex";
import { LATEX_COMMAND_CATALOG } from "./latex-commands.generated.js";
import {
  MAX_LATEX_COMMAND_SUGGESTIONS,
  getLatexCommand,
  listLatexCommandSuggestions,
  renderLatexCommandPreview,
} from "./latex-commands.js";

const PREVIEW_OPTIONS = {
  throwOnError: true,
  trust: false,
  strict: "ignore",
  maxExpand: 1000,
  maxSize: 20,
};

describe("LaTeX command catalog", () => {
  it("contains one entry per public command name", () => {
    const names = LATEX_COMMAND_CATALOG.map((command) => command.name);
    expect(new Set(names).size).toBe(names.length);
    expect(LATEX_COMMAND_CATALOG.length).toBeGreaterThanOrEqual(1000);
    for (const name of names) {
      expect(name.startsWith("\\"), name).toBe(true);
    }
  });

  it("keeps each template, caret offset and preview sample in sync", () => {
    for (const command of LATEX_COMMAND_CATALOG) {
      expect(command.template.startsWith(command.name), command.name).toBe(true);
      expect(command.cursorOffset, command.name).toBeGreaterThanOrEqual(0);
      expect(command.cursorOffset, command.name).toBeLessThanOrEqual(command.template.length);
      expect(command.template.includes("["), `${command.name} should not insert optional [ ] arguments`).toBe(false);
      const firstSlot = command.template.indexOf("{}");
      if (firstSlot >= 0) {
        expect(command.template.slice(firstSlot, firstSlot + 2), command.name).toBe("{}");
        expect(command.cursorOffset, `${command.name} caret must land inside the first {}`).toBe(firstSlot + 1);
      }
      if (command.sample !== null) {
        expect(command.sample.split("{").length, command.name).toBe(command.template.split("{").length);
      }
    }
  });

  it("renders every preview sample with KaTeX (table-driven over the whole catalog)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let rendered = 0;
    try {
      for (const command of LATEX_COMMAND_CATALOG) {
        if (command.sample === null) continue;
        expect(() => katex.renderToString(command.sample as string, PREVIEW_OPTIONS), command.name).not.toThrow();
        rendered++;
      }
    } finally {
      warn.mockRestore();
    }
    expect(rendered).toBeGreaterThan(900);
  });

  it("implements the approved template boundaries", () => {
    expect(getLatexCommand("\\frac")).toMatchObject({ template: "\\frac{}{}", cursorOffset: 6 });
    expect(getLatexCommand("\\sqrt")).toMatchObject({ template: "\\sqrt{}", cursorOffset: 6, sample: "\\sqrt{x}" });
    expect(getLatexCommand("\\xrightarrow")).toMatchObject({ template: "\\xrightarrow{}", cursorOffset: 13 });
    expect(getLatexCommand("\\rule")).toMatchObject({ template: "\\rule{}{}", cursorOffset: 6 });
    expect(getLatexCommand("\\textcolor")).toMatchObject({
      template: "\\textcolor{}{}",
      cursorOffset: 11,
      sample: "\\textcolor{red}{x}",
    });
    expect(getLatexCommand("\\'")).toMatchObject({ template: "\\'{}", cursorOffset: 3, sample: "\\'{x}" });
    expect(getLatexCommand("\\left")).toMatchObject({ template: "\\left( \\right)", cursorOffset: 7, sample: "\\left(x\\right)" });
    expect(getLatexCommand("\\right")).toMatchObject({ template: "\\right", cursorOffset: 6, sample: null });
    expect(getLatexCommand("\\middle")).toMatchObject({ template: "\\middle", sample: null });
    expect(getLatexCommand("\\bigl")).toMatchObject({ template: "\\bigl(", cursorOffset: 6, sample: "\\bigl(" });
    expect(getLatexCommand("\\bigr")).toMatchObject({ template: "\\bigr)", cursorOffset: 6 });
    expect(getLatexCommand("\\bigm")).toMatchObject({ template: "\\bigm|", cursorOffset: 6 });
    expect(getLatexCommand("\\begin")).toMatchObject({ template: "\\begin", cursorOffset: 6, sample: null });
    expect(getLatexCommand("\\end")).toMatchObject({ template: "\\end", cursorOffset: 4, sample: null });
    expect(getLatexCommand("\\htmlData")).toMatchObject({ template: "\\htmlData", cursorOffset: 9, sample: null });
    expect(getLatexCommand("\\div")).toMatchObject({ template: "\\div", cursorOffset: 4, sample: "\\div" });
    expect(getLatexCommand("\\boxed")).toMatchObject({ template: "\\boxed{}", cursorOffset: 7, sample: "\\boxed{x}" });
    expect(getLatexCommand("\\def")).toMatchObject({ template: "\\def", sample: null });
  });

  it("renders previews through KaTeX and degrades gracefully without a sample", () => {
    const html = renderLatexCommandPreview("\\div");
    expect(html).toContain("katex");
    expect(html).toContain("÷");
    expect(renderLatexCommandPreview(null)).toBeNull();
    expect(renderLatexCommandPreview("\\frac{")).toBeNull();
  });
});

describe("listLatexCommandSuggestions", () => {
  it("matches by prefix", () => {
    const suggestions = listLatexCommandSuggestions("div", []);
    const names = suggestions.map((command) => command.name);
    expect(names).toContain("\\div");
    expect(names.every((name) => name.startsWith("\\div"))).toBe(true);
    expect(names).toHaveLength(Math.min(names.length, MAX_LATEX_COMMAND_SUGGESTIONS));
  });

  it("returns an empty list when nothing matches", () => {
    expect(listLatexCommandSuggestions("zzzznotacommand", [])).toEqual([]);
  });

  it("orders recently used commands first (most recent wins)", () => {
    const suggestions = listLatexCommandSuggestions("", ["\\sum", "\\frac", "\\alpha"]).map((command) => command.name);
    expect(suggestions.slice(0, 3)).toEqual(["\\sum", "\\frac", "\\alpha"]);
    expect(suggestions.length).toBe(MAX_LATEX_COMMAND_SUGGESTIONS);
  });

  it("ignores duplicate recent entries and still applies prefix filtering", () => {
    expect(listLatexCommandSuggestions("", ["\\frac", "\\frac"])[0]?.name).toBe("\\frac");
    const narrowed = listLatexCommandSuggestions("fr", ["\\sum"]).map((command) => command.name);
    expect(narrowed).toContain("\\frac");
    expect(narrowed).not.toContain("\\sum");
  });

  it("puts unused letter commands before unused symbol commands for a lone backslash", () => {
    const suggestions = listLatexCommandSuggestions("", []);
    expect(suggestions.length).toBe(MAX_LATEX_COMMAND_SUGGESTIONS);
    expect(suggestions.every((command) => /^\\[A-Za-z]+$/.test(command.name))).toBe(true);
  });

  it("respects the limit parameter", () => {
    expect(listLatexCommandSuggestions("f", [], 3)).toHaveLength(3);
    expect(listLatexCommandSuggestions("f", [], 0)).toEqual([]);
  });
});