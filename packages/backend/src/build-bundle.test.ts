/**
 * Tests for the esbuild bundle build script.
 *
 * Verifies that:
 * 1. The build:bundle script produces the expected output files
 * 2. The bundled file is valid JavaScript (can be parsed by Node)
 * 3. The bundle is minified (variable names are shortened)
 * 4. The companion check-unrendered-latex.js is copied
 * 5. The bundle size is reasonable
 *
 * These tests run against the dist-bundle/ output, which must be built first
 * via `npm run build:bundle`. If the bundle does not exist, all tests are
 * skipped (this is expected during normal `npm test` which only runs tsc).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
const distBundleDir = path.join(projectRoot, "dist-bundle");
const bundleFile = path.join(distBundleDir, "backend.js");
const latexCheckFile = path.join(distBundleDir, "check-unrendered-latex.js");

// Skip entire suite if bundle hasn't been built yet
const bundleExists = fs.existsSync(bundleFile);

describe("build:bundle output", { skip: !bundleExists }, () => {
  it("should produce dist-bundle/backend.js", () => {
    assert.ok(fs.existsSync(bundleFile), `Expected ${bundleFile} to exist`);
  });

  it("should produce dist-bundle/check-unrendered-latex.js", () => {
    assert.ok(
      fs.existsSync(latexCheckFile),
      `Expected ${latexCheckFile} to exist`,
    );
  });

  it("should produce a file with reasonable size (0.5–22 MiB)", () => {
    const stat = fs.statSync(bundleFile);
    const sizeMiB = stat.size / 1024 / 1024;
    assert.ok(
      sizeMiB >= 0.5,
      `Bundle too small (${sizeMiB.toFixed(2)} MiB), may be empty or broken`,
    );
    // The 2.1.0 heavy build is about 20.2 MiB with Playwright external.
    // Allow for obfuscation variance while still catching inlined browser tooling.
    assert.ok(
      sizeMiB <= 22,
      `Bundle too large (${sizeMiB.toFixed(2)} MiB), check for accidentally inlined dev deps`,
    );
  });

  it("should start with the ESM banner (createRequire)", () => {
    const content = fs.readFileSync(bundleFile, "utf-8");
    assert.ok(
      content.startsWith('import{createRequire}from"module"'),
      "Bundle should start with the ESM createRequire banner",
    );
  });

  it("should be minified (most variable names are shortened)", () => {
    const content = fs.readFileSync(bundleFile, "utf-8");
    // Check that some known source-level identifiers that are NOT exported
    // are shortened by minification. Exported names may be preserved.
    const nonExportedIdentifiers = [
      "validateHtmlWithPlaywright",
      "startPeriodicCleanup",
      "consecutiveHealthFailures",
      "gracefulShutdown",
    ];
    for (const id of nonExportedIdentifiers) {
      assert.ok(
        !content.includes(id),
        `Minified bundle should not contain non-exported identifier "${id}"`,
      );
    }
  });

  it("should not contain source map reference", () => {
    const content = fs.readFileSync(bundleFile, "utf-8");
    assert.ok(
      !content.includes("sourceMappingURL"),
      "Bundle should not contain source map reference",
    );
  });

  it("should be parseable as JavaScript (no syntax errors)", () => {
    // Authoritative syntax check: `node --check` parses the file as ESM without
    // executing it. This is the same check build-bundle.ts runs before shipping
    // (see scripts/build-bundle.ts step 4), so the test fails fast in CI if a
    // bad bundle ever lands.
    //
    // Do NOT replace this with a brace-counting heuristic. javascript-obfuscator
    // (heavy level: RC4 string array + control-flow flattening) emits string
    // literals and dead-code blocks whose `{`/`}` characters inside strings are
    // not balanced, so a raw `/\{/g` count is off by ~18 and flakes. `node --check`
    // is the only correct arbiter of "is this valid JS".
    const content = fs.readFileSync(bundleFile, "utf-8");
    assert.ok(content.length > 1000, "Bundle should have substantial content");
    const check = spawnSync("node", ["--check", bundleFile], { encoding: "utf8" });
    assert.equal(
      check.status,
      0,
      `Bundle should pass 'node --check' (syntax valid). stderr:\n${check.stderr ?? "(none)"}`,
    );
  });

  it("should not include playwright in the bundle (marked external)", () => {
    const content = fs.readFileSync(bundleFile, "utf-8");
    // Playwright should be an external import, not inlined
    // The bundle should have an import statement for playwright, not its code
    const hasPlaywrightImport =
      content.includes('from"playwright"') ||
      content.includes('from"playwright-core"');
    // If playwright is external, it will appear as an import, not as inlined code.
    // Check that the bulk of playwright-core is NOT inlined by looking for
    // a distinctive playwright internal string that would only appear if inlined.
    assert.ok(
      !content.includes("chromium-bidi"),
      "Playwright internals should not be inlined (chromium-bidi is a playwright dep)",
    );
  });
});
