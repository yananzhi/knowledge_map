import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DATASET_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "datasets");

export type MarkdownDatasetName =
  | "commonmark"
  | "gfm-spec"
  | "gfm-extensions"
  | "markdown-it"
  | "markdown-test-1.0";

export interface MarkdownTestCase {
  readonly id: string;
  readonly dataset: MarkdownDatasetName;
  readonly file: string;
  readonly section: string;
  readonly number?: number;
  readonly description?: string;
  readonly markdown: string;
  readonly expectedHtml: string;
  /** markdown-it fixture that depends on an option the Note editor does not enable. */
  readonly requiredOption?: "linkify" | "typographer";
}

function normalizeNewlines(value: string): string {
  return value.replace(/\r\n?/g, "\n");
}

function parseExampleFences(
  source: string,
  dataset: MarkdownDatasetName,
  file: string,
): MarkdownTestCase[] {
  const lines = normalizeNewlines(source).split("\n");
  const cases: MarkdownTestCase[] = [];
  let section = "";
  let exampleNumber = 0;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      section = heading[2]!.trim();
      continue;
    }

    const open = /^(`{3,}|~{3,})\s*example\s*$/.exec(line);
    if (!open) continue;
    const fence = open[1]!;
    const closePattern = new RegExp(`^${fence[0] === "`" ? "`" : "~"}{${fence.length},}\\s*$`);
    const body: string[] = [];
    let closed = false;
    for (index += 1; index < lines.length; index += 1) {
      const candidate = lines[index]!;
      if (closePattern.test(candidate)) {
        closed = true;
        break;
      }
      body.push(candidate);
    }
    if (!closed) {
      throw new Error(`Unclosed example fence in ${file} near line ${index + 1}`);
    }

    const content = body.join("\n");
    const contentLines = content.split("\n");
    const separatorIndex = contentLines.indexOf(".");
    if (separatorIndex < 0) {
      throw new Error(`Example without "." separator in ${file}`);
    }
    exampleNumber += 1;
    const normalizeSpecText = (value: string): string => value.replace(/→/g, "\t");
    const markdown = normalizeSpecText(contentLines.slice(0, separatorIndex).join("\n")) + "\n";
    const expectedHtml = normalizeSpecText(contentLines.slice(separatorIndex + 1).join("\n"));
    cases.push({
      id: file.replace(/\.txt$/, "") + `#${exampleNumber}`,
      dataset,
      file,
      section,
      number: exampleNumber,
      markdown,
      expectedHtml,
    });
  }

  return cases;
}

function parseDotFixtures(
  source: string,
  dataset: MarkdownDatasetName,
  file: string,
): MarkdownTestCase[] {
  const lines = normalizeNewlines(source).split("\n");
  const cases: MarkdownTestCase[] = [];
  let index = 0;

  const readUntilDot = (): string[] | null => {
    const collected: string[] = [];
    while (index < lines.length) {
      const line = lines[index]!;
      index += 1;
      if (line === ".") return collected;
      collected.push(line);
    }
    return null;
  };

  while (index < lines.length) {
    const descriptionLines = readUntilDot();
    if (!descriptionLines) break;
    const markdownLines = readUntilDot();
    if (!markdownLines) break;
    const htmlLines = readUntilDot();
    if (!htmlLines) break;

    const description = descriptionLines
      .filter((line) => !/^~{5,}$/.test(line))
      .join("\n")
      .trim();
    cases.push({
      id: file.replace(/\.txt$/, "") + `#${cases.length + 1}`,
      dataset,
      file,
      section: file,
      number: cases.length + 1,
      description: description || undefined,
      markdown: markdownLines.join("\n") + "\n",
      expectedHtml: htmlLines.join("\n"),
    });
  }

  return cases;
}

function loadCommonMark(): MarkdownTestCase[] {
  const file = "commonmark/spec.json";
  const raw = readFileSync(path.join(DATASET_ROOT, file), "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error("CommonMark spec.json is not an array");
  return parsed.map((item, index) => {
    const record = item as Record<string, unknown>;
    const markdown = String(record.markdown ?? "");
    const html = String(record.html ?? "");
    const example = typeof record.example === "number" ? record.example : index + 1;
    return {
      id: `commonmark/${example}`,
      dataset: "commonmark",
      file,
      section: String(record.section ?? ""),
      number: example,
      markdown,
      expectedHtml: html,
    };
  });
}

function loadGfm(file: "gfm/spec.txt" | "gfm/extensions.txt", dataset: MarkdownDatasetName): MarkdownTestCase[] {
  const raw = readFileSync(path.join(DATASET_ROOT, file), "utf8");
  return parseExampleFences(raw, dataset, file);
}

const MARKDOWN_IT_OPTIONS: Readonly<Record<string, "linkify" | "typographer" | undefined>> = {
  "linkify.txt": "linkify",
  "smartquotes.txt": "typographer",
  "typographer.txt": "typographer",
};

function loadMarkdownIt(): MarkdownTestCase[] {
  const cases: MarkdownTestCase[] = [];
  const commonmarkDir = path.join(DATASET_ROOT, "markdown-it", "commonmark");
  for (const entry of readdirSync(commonmarkDir).sort()) {
    if (!entry.endsWith(".txt") || entry === "bad.txt" || entry === "spec.txt") continue;
    const file = `markdown-it/commonmark/${entry}`;
    const raw = readFileSync(path.join(commonmarkDir, entry), "utf8");
    cases.push(...parseDotFixtures(raw, "markdown-it", file));
  }

  const specFile = "markdown-it/commonmark/spec.txt";
  const specRaw = readFileSync(path.join(commonmarkDir, "spec.txt"), "utf8");
  cases.push(...parseExampleFences(specRaw, "markdown-it", specFile));

  const fixturesDir = path.join(DATASET_ROOT, "markdown-it", "markdown-it");
  for (const entry of readdirSync(fixturesDir).sort()) {
    if (!entry.endsWith(".txt")) continue;
    const file = `markdown-it/markdown-it/${entry}`;
    const raw = readFileSync(path.join(fixturesDir, entry), "utf8");
    const option = MARKDOWN_IT_OPTIONS[entry];
    for (const testCase of parseDotFixtures(raw, "markdown-it", file)) {
      cases.push({
        ...testCase,
        section: entry.replace(/\.txt$/, ""),
        ...(option ? { requiredOption: option } : {}),
      });
    }
  }

  return cases;
}

function loadMarkdownTest10(): MarkdownTestCase[] {
  const directory = path.join(DATASET_ROOT, "markdown-test-1.0");
  const cases: MarkdownTestCase[] = [];
  for (const entry of readdirSync(directory).sort()) {
    if (!entry.endsWith(".text")) continue;
    const base = entry.slice(0, -".text".length);
    const markdown = normalizeNewlines(readFileSync(path.join(directory, entry), "utf8"));
    const expectedHtml = normalizeNewlines(readFileSync(path.join(directory, `${base}.html`), "utf8"));
    cases.push({
      id: `markdown-test-1.0/${base}`,
      dataset: "markdown-test-1.0",
      file: `markdown-test-1.0/${entry}`,
      section: base,
      markdown,
      expectedHtml,
    });
  }
  return cases;
}

let cachedCases: MarkdownTestCase[] | undefined;

export function loadMarkdownTestCases(): MarkdownTestCase[] {
  if (!cachedCases) {
    cachedCases = [
      ...loadCommonMark(),
      ...loadGfm("gfm/spec.txt", "gfm-spec"),
      ...loadGfm("gfm/extensions.txt", "gfm-extensions"),
      ...loadMarkdownIt(),
      ...loadMarkdownTest10(),
    ];
  }
  return cachedCases;
}

export function datasetRoot(): string {
  return DATASET_ROOT;
}
