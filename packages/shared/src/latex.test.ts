import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { collapseDoubleBackslashLatex } from "./latex.js";

describe("collapseDoubleBackslashLatex", () => {
  it("collapses over-escaped chat formula to single backslash", () => {
    // Actual chars: $C = 2 \\times \\pi \\times r$ (as emitted by the LLM on 2026-09-07)
    assert.equal(
      collapseDoubleBackslashLatex("$C = 2 \\\\times \\\\pi \\\\times r$"),
      "$C = 2 \\times \\pi \\times r$",
    );
    assert.equal(
      collapseDoubleBackslashLatex("$2 \\\\times 3.14 \\\\times 2 = 12.56$"),
      "$2 \\times 3.14 \\times 2 = 12.56$",
    );
  });

  it("leaves correct single-backslash commands untouched", () => {
    const input = "$C = \\pi \\times d$，$3.14 \\times 2 = 6.28$，$\\frac{1}{2}$";
    assert.equal(collapseDoubleBackslashLatex(input), input);
  });

  it("preserves a genuine LaTeX line break (double backslash not followed by a command)", () => {
    // Actual chars: $$a \\ b$$ — a real newline must survive
    const input = "$$a \\\\ b$$";
    assert.equal(collapseDoubleBackslashLatex(input), input);
  });

  it("leaves JS-style escapes and plain words untouched", () => {
    assert.equal(collapseDoubleBackslashLatex("line1\\nline2"), "line1\\nline2");
    // Actual chars: \\text — \\ followed by an English word is a newline + word, not a command
    assert.equal(collapseDoubleBackslashLatex("$$a \\\\text b$$"), "$$a \\\\text b$$");
  });

  it("handles empty and command-free input", () => {
    assert.equal(collapseDoubleBackslashLatex(""), "");
    assert.equal(collapseDoubleBackslashLatex("没有公式的纯文本"), "没有公式的纯文本");
  });

  it("BUG: collapses commands directly followed by digits", () => {
    // LaTeX command names terminate at non-letters: \\pi2 means \pi + 2
    assert.equal(collapseDoubleBackslashLatex("$\\\\pi2$"), "$\\pi2$");
    assert.equal(collapseDoubleBackslashLatex("$2\\\\times3$"), "$2\\times3$");
  });

  it("BUG: collapses commands in display math", () => {
    assert.equal(
      collapseDoubleBackslashLatex("$$C = 2 \\\\times \\\\pi \\\\times r$$"),
      "$$C = 2 \\times \\pi \\times r$$",
    );
  });
});
