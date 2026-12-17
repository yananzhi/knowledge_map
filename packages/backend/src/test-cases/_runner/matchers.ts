import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import type { SSEEvent } from "../../agents/agent-flow.js";

// ---------------------------------------------------------------------------
// Matcher types
// ---------------------------------------------------------------------------

export type Matcher =
  | string                       // exact match
  | "*not-null"                  // exists and is not null/undefined/""
  | "*empty"                     // empty array []
  | "*non-empty"                 // non-empty array or string
  | "*empty-or-missing"          // empty array or field absent
  | { contains: string }         // array contains element / string contains substring
  | { not_contains: string }    // string does NOT contain substring
  | { gte: number }              // number >=
  | { regex: string }            // regex match
  | { oneOf: string[] }          // one of the values
  | { contains_key: string };    // object contains a key

// ---------------------------------------------------------------------------
// Core: matchField
// ---------------------------------------------------------------------------

export function matchField(actual: unknown, matcher: Matcher): boolean {
  if (typeof matcher === "string") {
    if (matcher.startsWith("*")) {
      switch (matcher) {
        case "*not-null":
          return actual !== null && actual !== undefined && actual !== "";
        case "*empty":
          return Array.isArray(actual) && actual.length === 0;
        case "*non-empty":
          return (Array.isArray(actual) && actual.length > 0)
            || (typeof actual === "string" && actual.length > 0);
        case "*empty-or-missing":
          return actual === undefined
            || (Array.isArray(actual) && actual.length === 0);
        default:
          return false;
      }
    }
    // Exact string match
    return actual === matcher;
  }

  if (typeof matcher === "object" && matcher !== null) {
    if ("contains" in matcher) {
      if (Array.isArray(actual)) return actual.includes(matcher.contains);
      if (typeof actual === "string") return actual.includes(matcher.contains);
      return false;
    }
    if ("not_contains" in matcher) {
      if (typeof actual === "string") return !actual.includes(matcher.not_contains);
      return true;
    }
    if ("gte" in matcher) return typeof actual === "number" && actual >= matcher.gte;
    if ("regex" in matcher) {
      if (typeof actual !== "string") return false;
      return new RegExp(matcher.regex).test(actual);
    }
    if ("oneOf" in matcher) return matcher.oneOf.includes(actual as string);
    if ("contains_key" in matcher) {
      return typeof actual === "object" && actual !== null && matcher.contains_key in actual;
    }
  }

  return false;
}

// ---------------------------------------------------------------------------
// SSE event assertions
// ---------------------------------------------------------------------------

export function assertHasToolCall(
  events: SSEEvent[],
  toolName: string,
  expectedResult?: string,
): void {
  const toolEnds = events.filter(e => e.type === "tool_call_end") as any[];
  const match = toolEnds.find(e => e.result?.tool_name === toolName);
  assert.ok(match, `Expected tool_call_end for "${toolName}", found: [${toolEnds.map(e => e.result?.tool_name).join(", ")}]`);
  if (expectedResult) {
    assert.equal(match.result.result, expectedResult, `Tool ${toolName} result: expected ${expectedResult}, got ${match.result.result}`);
  }
}

export function assertNoEvent(events: SSEEvent[], type: string): void {
  const found = events.some(e => e.type === type);
  assert.ok(!found, `Expected no "${type}" event, but found one`);
}

export function assertNoToolCalls(events: SSEEvent[], toolNames: string[]): void {
  const toolEnds = events.filter(e => e.type === "tool_call_end") as any[];
  const calledTools = toolEnds.map(e => e.result?.tool_name);
  for (const name of toolNames) {
    assert.ok(!calledTools.includes(name), `Expected tool "${name}" NOT to be called, but it was`);
  }
}

// ---------------------------------------------------------------------------
// File system assertions
// ---------------------------------------------------------------------------

export async function assertFileExists(baseDir: string, relPath: string): Promise<void> {
  const fullPath = path.join(baseDir, relPath);
  const exists = await fse.pathExists(fullPath);
  assert.ok(exists, `Expected file to exist: ${fullPath}`);
}

export async function assertJsonFileFields(
  baseDir: string,
  relPath: string,
  fields: Record<string, Matcher>,
): Promise<void> {
  const fullPath = path.join(baseDir, relPath);
  const exists = await fse.pathExists(fullPath);
  assert.ok(exists, `Expected JSON file to exist: ${fullPath}`);

  const content = await fse.readJson(fullPath);
  for (const [field, matcher] of Object.entries(fields)) {
    // Support nested field paths like "pages.0.type"
    const actual = field.split(".").reduce((obj: any, key: string) => obj?.[key], content);
    const matched = matchField(actual, matcher);
    assert.ok(
      matched,
      `Field "${field}" mismatch in ${relPath}: expected ${JSON.stringify(matcher)}, got ${JSON.stringify(actual)}`,
    );
  }
}

export async function assertHtmlFileContains(
  baseDir: string,
  relPath: string,
  fragments: string[],
): Promise<void> {
  const fullPath = path.join(baseDir, relPath);
  const exists = await fse.pathExists(fullPath);
  assert.ok(exists, `Expected HTML file to exist: ${fullPath}`);

  const content = await fse.readFile(fullPath, "utf-8");
  for (const fragment of fragments) {
    assert.ok(
      content.includes(fragment),
      `HTML file ${relPath} should contain "${fragment}"`,
    );
  }
}

export async function assertHtmlFileNotContains(
  baseDir: string,
  relPath: string,
  forbiddenFragments: string[],
): Promise<void> {
  const fullPath = path.join(baseDir, relPath);
  const exists = await fse.pathExists(fullPath);
  assert.ok(exists, `Expected HTML file to exist: ${fullPath}`);

  const content = await fse.readFile(fullPath, "utf-8");
  for (const fragment of forbiddenFragments) {
    assert.ok(
      !content.includes(fragment),
      `HTML file ${relPath} should NOT contain "${fragment}"`,
    );
  }
}

export async function assertNoSubdirectory(
  baseDir: string,
  parentRelPath: string,
  subDirName: string,
): Promise<void> {
  const fullPath = path.join(baseDir, parentRelPath, subDirName);
  const exists = await fse.pathExists(fullPath);
  assert.ok(!exists, `Expected subdirectory "${subDirName}" NOT to exist under ${parentRelPath}, but it does`);
}

export async function assertDirectoryHasFiles(
  baseDir: string,
  relPath: string,
  minCount = 1,
): Promise<string[]> {
  const fullPath = path.join(baseDir, relPath);
  const exists = await fse.pathExists(fullPath);
  assert.ok(exists, `Expected directory to exist: ${fullPath}`);

  const files = await fse.readdir(fullPath);
  assert.ok(
    files.length >= minCount,
    `Expected at least ${minCount} file(s) in ${relPath}, found ${files.length}`,
  );
  return files;
}

// ---------------------------------------------------------------------------
// CaseExpected evaluation — auto-assert from case.json expected block
// ---------------------------------------------------------------------------

export interface DataAssertion {
  exists?: boolean;
  fields?: Record<string, Matcher>;
  contains_file_ext?: string;
  contains?: string[];
  not_contains?: string[];
}

export interface CaseExpected {
  sse_events?: string[];
  tool_calls?: Array<{ tool_name: string; result: string }>;
  data?: Record<string, DataAssertion>;
}

export async function assertCaseExpected(
  userDir: string,
  events: SSEEvent[],
  expected: CaseExpected,
): Promise<void> {
  // 1. SSE events check
  if (expected.sse_events) {
    const actualEventTypes: string[] = events.map(e => e.type);
    for (const eventType of expected.sse_events) {
      assert.ok(
        actualEventTypes.includes(eventType),
        `Expected SSE event "${eventType}", found: [${actualEventTypes.join(", ")}]`,
      );
    }
  }

  // 2. Tool calls check
  if (expected.tool_calls) {
    for (const tc of expected.tool_calls) {
      assertHasToolCall(events, tc.tool_name, tc.result);
    }
  }

  // 3. Data assertions
  if (expected.data) {
    for (const [relPath, assertion] of Object.entries(expected.data)) {
      const fullPath = path.join(userDir, relPath);

      // exists check
      if (assertion.exists !== undefined) {
        const exists = await fse.pathExists(fullPath);
        assert.ok(
          exists === assertion.exists,
          `Expected ${assertion.exists ? "" : "no "}file at ${relPath}, ${exists ? "but it exists" : "but it doesn't"}`,
        );
      }

      // fields check (for JSON files)
      if (assertion.fields) {
        await assertJsonFileFields(userDir, relPath, assertion.fields);
      }

      // contains check (for HTML/text files)
      if (assertion.contains) {
        await assertHtmlFileContains(userDir, relPath, assertion.contains);
      }

      // not_contains check (for HTML/text files)
      if (assertion.not_contains) {
        await assertHtmlFileNotContains(userDir, relPath, assertion.not_contains);
      }

      // contains_file_ext check (for directory entries)
      if (assertion.contains_file_ext) {
        const parentDir = path.dirname(relPath);
        const baseName = path.basename(relPath);
        const dirPath = path.join(userDir, parentDir);
        const entries = await fse.readdir(dirPath);
        const hasFile = entries.some(e => e.startsWith(baseName) && e.endsWith(`.${assertion.contains_file_ext}`));
        assert.ok(hasFile, `Expected file matching "${baseName}*.${assertion.contains_file_ext}" in ${parentDir}, found: [${entries.join(", ")}]`);
      }
    }
  }
}
