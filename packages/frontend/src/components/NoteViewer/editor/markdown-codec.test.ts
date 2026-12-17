import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { applyMarkdownSliceReplacements, parseMarkdownSource } from "./markdown-codec.js";

const testDirectory = path.dirname(fileURLToPath(import.meta.url));
const fixturePath = path.resolve(testDirectory, "../../../../e2e/fixtures/notes/math/note-roundtrip.md");

describe("Markdown source slices", () => {
  it("G01 preserves the original bytes without edits and limits a replacement to one source slice", async () => {
    const source = await readFile(fixturePath, "utf8");
    const document = parseMarkdownSource(source);

    expect(applyMarkdownSliceReplacements(document, [])).toBe(source);

    const target = document.slices.find((slice) => slice.markdown.includes("原文甲：底乘高"));
    expect(target).toBeDefined();
    if (!target) return;

    const replacement = "**原文甲：底乘高**";
    const updated = applyMarkdownSliceReplacements(document, [{ sliceId: target.id, markdown: replacement }]);
    expect(updated.slice(0, target.start)).toBe(source.slice(0, target.start));
    expect(updated.slice(target.start, target.start + replacement.length)).toBe(replacement);
    expect(updated.slice(target.start + replacement.length)).toBe(source.slice(target.end));
    expect(document.slices.some((slice) => slice.inlineMathFormulas?.includes("S=bh/2"))).toBe(true);
    expect(document.slices.some((slice) => slice.mathFormula === "S = \\frac{bh}{2}")).toBe(true);
    expect(document.slices.some((slice) => slice.protectedReason === "extension")).toBe(true);
  });

  it("G01 preserves CRLF, code whitespace, unknown syntax, and a missing final newline", () => {
    const source = "# 标题\r\n\r\n```text\r\n  缩进保持\r\n```\r\n\r\n:::callout\r\n原始扩展\r\n:::";
    const document = parseMarkdownSource(source);
    expect(applyMarkdownSliceReplacements(document, [])).toBe(source);

    const heading = document.slices.find((slice) => slice.nodeType === "heading");
    const code = document.slices.find((slice) => slice.nodeType === "code");
    const extension = document.slices.find((slice) => slice.protectedReason === "extension");
    expect(code?.markdown).toContain("  缩进保持");
    expect(extension?.markdown).toContain("原始扩展");
    expect(extension?.protectedReason).toBe("extension");
    expect(heading).toBeDefined();
    if (!heading) return;

    const updated = applyMarkdownSliceReplacements(document, [{ sliceId: heading.id, markdown: "## 标题" }]);
    expect(updated).toBe(source.replace("# 标题", "## 标题"));
    expect(updated.endsWith(":::")).toBe(true);
  });
  it("rejects duplicate and foreign slice replacements", async () => {
    const document = parseMarkdownSource(await readFile(fixturePath, "utf8"));
    const first = document.slices[0];
    expect(first).toBeDefined();
    if (!first) return;

    expect(() => applyMarkdownSliceReplacements(document, [
      { sliceId: first.id, markdown: "first" },
      { sliceId: first.id, markdown: "second" },
    ])).toThrow(/more than once/);
    expect(() => applyMarkdownSliceReplacements(document, [
      { sliceId: "foreign-slice", markdown: "unsafe" },
    ])).toThrow(/does not belong/);
  });
});