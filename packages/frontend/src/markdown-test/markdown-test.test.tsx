import { describe, expect, it } from "vitest";
import { render, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import { BlockNoteEditor } from "@blocknote/core";
import { BlockNoteMarkdownAdapter } from "../components/NoteViewer/editor/note-editor-adapter.js";
import { noteEditorSchema } from "../components/NoteViewer/editor/note-editor-schema.js";
import { NoteEditorView } from "../components/NoteViewer/editor/NoteEditorView.js";
import { parseMarkdownSource } from "../components/NoteViewer/editor/markdown-codec.js";
import { canonicalizeBlocks } from "./canonical-blocks.js";
import { canonicalizeExpectedHtml } from "./canonical-html.js";
import { loadMarkdownTestCases, type MarkdownTestCase } from "./datasets.js";
import { knownDivergenceFor } from "./known-divergences.js";
import type { CanonicalBlock } from "./canonical-types.js";

interface CaseOutcome {
  readonly status: "pass" | "protected" | "skipped" | "fail";
  readonly message?: string;
}

function blockKinds(blocks: readonly CanonicalBlock[]): string[] {
  return blocks.map((block) => {
    if (block.kind === "heading") return `heading(${block.level})`;
    if (block.kind === "list") return block.ordered ? "ol" : "ul";
    if (block.kind === "unknown") return `unknown:${block.blockType}`;
    return block.kind;
  });
}

function firstDifference(expected: unknown, actual: unknown, path = "$"): string {
  if (Object.is(expected, actual)) return "";
  if (typeof expected !== typeof actual) return `${path}: ${typeof expected} !== ${typeof actual}`;
  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (expected.length !== actual.length) {
      return `${path}.length: ${expected.length} !== ${actual.length}\n  expected=${JSON.stringify(expected).slice(0, 1200)}\n  actual  =${JSON.stringify(actual).slice(0, 1200)}`;
    }
    for (let index = 0; index < expected.length; index += 1) {
      const difference = firstDifference(expected[index], actual[index], `${path}[${index}]`);
      if (difference) return difference;
    }
    return "";
  }
  if (typeof expected === "object" && expected !== null && typeof actual === "object" && actual !== null) {
    const expectedRecord = expected as Record<string, unknown>;
    const actualRecord = actual as Record<string, unknown>;
    const keys = new Set([...Object.keys(expectedRecord), ...Object.keys(actualRecord)]);
    for (const key of keys) {
      const difference = firstDifference(expectedRecord[key], actualRecord[key], `${path}.${key}`);
      if (difference) return difference;
    }
    return "";
  }
  return `${path}: ${JSON.stringify(expected)} !== ${JSON.stringify(actual)}`;
}

function runCase(testCase: MarkdownTestCase): CaseOutcome {
  let slices;
  try {
    slices = parseMarkdownSource(testCase.markdown).slices;
  } catch (error) {
    return { status: "fail", message: `parseMarkdownSource threw: ${error instanceof Error ? error.message : String(error)}` };
  }

  const protectedSlices = slices.filter((slice) => slice.protectedReason);
  let actual: CanonicalBlock[];
  try {
    const editor = BlockNoteEditor.create({ schema: noteEditorSchema });
    const adapter = new BlockNoteMarkdownAdapter(editor);
    adapter.loadMarkdown(testCase.markdown);
    actual = canonicalizeBlocks(editor.document);
  } catch (error) {
    return { status: "fail", message: `loadMarkdown threw: ${error instanceof Error ? error.stack ?? error.message : String(error)}` };
  }

  if (protectedSlices.length > 0) {
    const expectedProtected = protectedSlices.map((slice) => ({
      kind: "protectedMarkdown" as const,
      reason: slice.protectedReason ?? "",
      markdown: slice.markdown,
    }));
    const actualProtected = actual.filter((block) => block.kind === "protectedMarkdown");
    const difference = firstDifference(expectedProtected, actualProtected);
    if (difference) {
      return { status: "fail", message: `protected Markdown contract mismatch: ${difference}` };
    }
    return { status: "protected" };
  }

  if (testCase.expectedHtml.trim() === "<IGNORE>") {
    // cmark-gfm uses <IGNORE> for "must not crash" regression cases.
    return { status: "pass" };
  }

  const expected = canonicalizeExpectedHtml(testCase.expectedHtml);
  const difference = firstDifference(expected, actual);
  if (difference) {
    return {
      status: "fail",
      message: [
        `markdown=${JSON.stringify(testCase.markdown.slice(0, 200))}`,
        `expected=${JSON.stringify(blockKinds(expected))}`,
        `actual  =${JSON.stringify(blockKinds(actual))}`,
        `diff: ${difference}`,
      ].join("\n  "),
    };
  }
  return { status: "pass" };
}

function formatFailure(testCase: MarkdownTestCase, message: string): string {
  const label = testCase.description
    ? `${testCase.id} [${testCase.section}] ${testCase.description.split("\n")[0]}`
    : `${testCase.id} [${testCase.section}]`;
  return `\n- ${label}\n  ${message}`;
}

const allCases = loadMarkdownTestCases();
const filter = process.env.KW_MARKDOWN_TEST_FILTER?.trim();
const datasetFilter = process.env.KW_MARKDOWN_TEST_DATASET?.trim();
const maxFailures = Number.parseInt(process.env.KW_MARKDOWN_TEST_MAX_FAILURES ?? "12", 10) || 12;
const selectedCases = allCases.filter((testCase) => {
  if (datasetFilter && testCase.dataset !== datasetFilter) return false;
  if (!filter) return true;
  return testCase.id.includes(filter) || testCase.section.includes(filter);
});

const groups = new Map<string, MarkdownTestCase[]>();
for (const testCase of selectedCases) {
  const key = `${testCase.dataset} :: ${testCase.file}`;
  const list = groups.get(key) ?? [];
  list.push(testCase);
  groups.set(key, list);
}

describe("Markdown Test", () => {
  it("renders representative Markdown through the real NoteEditorView DOM", async () => {
    const markdown = [
      "# 标题",
      "",
      "段落 **粗体**、*斜体*、~~删除线~~、`行内代码`、[链接](https://example.com) 与 $x^2$ 公式，以及 ![内联图](https://example.com/a.png \"图标题\") 结束。",
      "",
      "- [x] 已完成",
      "- [ ] 未完成",
      "",
      "| A | B |",
      "| :-- | --: |",
      "| 1 | 2 |",
      "",
      "```ts",
      "const x = 1;",
      "```",
      "",
      "以下是原始 HTML：",
      "",
      "<span>raw</span>",
      "",
      "> ## 引用标题",
      ">",
      "> 引用段落",
    ].join("\n");

    const { container, unmount } = render(<NoteEditorView markdown={markdown} />);
    try {
      await waitFor(() => {
        expect(container.querySelector("h1")).toHaveTextContent("标题");
      }, { timeout: 8000 });

      expect(container.querySelector("strong")).toHaveTextContent("粗体");
      expect(container.querySelector("em")).toHaveTextContent("斜体");
      const strike = [...container.querySelectorAll("s")].find((element) => element.textContent === "删除线");
      expect(strike).toBeDefined();
      expect(container.querySelector("p code")).toHaveTextContent("行内代码");
      expect(container.querySelector('a[href="https://example.com"]')).toHaveTextContent("链接");
      expect(container.querySelector('[data-note-inline-math] .katex')).not.toBeNull();
      const inlineImage = container.querySelector('[data-note-inline-image] img');
      expect(inlineImage).toHaveAttribute("src", "https://example.com/a.png");
      expect(inlineImage).toHaveAttribute("alt", "内联图");
      expect(inlineImage).toHaveAttribute("title", "图标题");

      const checkboxes = [...container.querySelectorAll('input[type="checkbox"]')];
      expect(checkboxes).toHaveLength(2);
      expect(checkboxes.filter((input) => input.hasAttribute("checked"))).toHaveLength(1);

      const cells = [...container.querySelectorAll("table th, table td")];
      expect(cells.map((cell) => cell.textContent)).toEqual(["A", "B", "1", "2"]);

      const codeBlock = container.querySelector('[data-content-type="codeBlock"]');
      expect(codeBlock).toHaveAttribute("data-language", "ts");
      expect(codeBlock?.querySelector("pre code")).toHaveTextContent("const x = 1;");

      expect(container.querySelector("[data-note-protected-markdown]")).toHaveTextContent("<span>raw</span>");

      const richQuote = container.querySelector('.bn-block-content[data-content-type="richQuote"]');
      expect(richQuote).not.toBeNull();
      const quoteContainer = richQuote?.closest(".bn-block");
      expect(quoteContainer?.querySelector("h2")).toHaveTextContent("引用标题");
      expect(quoteContainer?.querySelector("p")).toHaveTextContent("引用段落");
    } finally {
      unmount();
    }
  }, 20_000);

  for (const [groupName, cases] of groups) {
    it(`${groupName} (${cases.length} cases)`, () => {
      const failures: string[] = [];
      let passed = 0;
      let protectedCount = 0;
      let knownCount = 0;
      let skipped = 0;
      const failureBySection = new Map<string, number>();
      const knownByCategory = new Map<string, number>();

      for (const testCase of cases) {
        if (testCase.requiredOption) {
          skipped += 1;
          continue;
        }
        const outcome = runCase(testCase);
        if (outcome.status === "pass") passed += 1;
        else if (outcome.status === "protected") protectedCount += 1;
        else if (outcome.status === "skipped") skipped += 1;
        else {
          const known = knownDivergenceFor(testCase.id);
          if (known) {
            knownCount += 1;
            knownByCategory.set(known.category, (knownByCategory.get(known.category) ?? 0) + 1);
            continue;
          }
          const section = testCase.section || "(none)";
          failureBySection.set(section, (failureBySection.get(section) ?? 0) + 1);
          if (failures.length < maxFailures) {
            failures.push(formatFailure(testCase, outcome.message ?? "unknown failure"));
          }
        }
      }

      const failed = [...failureBySection.values()].reduce((sum, count) => sum + count, 0);
      console.log(`[Markdown Test] ${groupName}: pass=${passed} protected=${protectedCount} known=${knownCount} skip=${skipped} fail=${failed}`);
      if (knownByCategory.size > 0) {
        console.log(`[Markdown Test] known divergences: ${[...knownByCategory.entries()].map(([category, count]) => `${category}=${count}`).join(", ")}`);
      }
      if (failureBySection.size > 0) {
        console.log(`[Markdown Test] failures by section: ${[...failureBySection.entries()].map(([section, count]) => `${section}=${count}`).join(", ")}`);
      }
      expect(
        failed,
        `Markdown Test failures in ${groupName}: ${failed}\n${failures.join("\n")}`,
      ).toBe(0);
    }, 60_000);
  }
});
