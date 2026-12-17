#!/usr/bin/env node
/**
 * check-obfuscation.mjs - Verify that packaged code is obfuscated/minified.
 *
 * Checks:
 * 1. Electron dist files should NOT contain JSDoc comments
 * 2. Electron dist files should NOT contain long descriptive variable names
 * 3. Shared dist files should NOT contain JSDoc comments
 * 4. Backend bundle should be minified (no multi-line formatting)
 * 5. No .map files should exist in dist directories
 * 6. No sourceMappingURL references in JS files
 *
 * Exit code: 0 = pass, 1 = fail (with details)
 *
 * Usage: node scripts/check-obfuscation.mjs
 */

import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, extname, basename, sep } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const ROOT = join(__dirname, "..");

// ---- Helpers ----

// Files that are excluded from obfuscation checks
const EXCLUDED_FILES = new Set([
  "preload.js", // CJS, not processed by esbuild — comments are acceptable
  "main.cjs",   // Full CJS bundle — inlined deps may contain JSDoc-like patterns
]);

function shouldSkip(filePath) {
  const name = basename(filePath);
  if (EXCLUDED_FILES.has(name)) return true;
  // Skip test files — not shipped in production
  if (name.includes(".test.") || name.includes(".spec.")) return true;
  return false;
}

function walkDir(dir, ext = ".js") {
  if (!existsSync(dir)) return [];
  const results = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) results.push(...walkDir(full, ext));
    else if (extname(full) === ext) results.push(full);
  }
  return results;
}

// Make path relative to ROOT for cleaner output
function relPath(full) {
  return full.replace(ROOT + sep, "");
}

// ---- Checks ----
const errors = [];

// Check 1: No JSDoc comments in electron dist
const electronDist = join(ROOT, "packages", "electron", "dist");
for (const file of walkDir(electronDist)) {
  if (shouldSkip(file)) continue;
  const content = readFileSync(file, "utf-8");
  if (/\/\*\*[\s\S]*?\*\//g.test(content)) {
    errors.push(`[JSDoc] ${relPath(file)} contains JSDoc comments -- not minified`);
  }
}

// Check 2: No long descriptive function names in electron dist
// (minified code uses short names like "function a()", "function e()")
for (const file of walkDir(electronDist)) {
  if (shouldSkip(file)) continue;
  const content = readFileSync(file, "utf-8");
  // Match exported function/class names that are multi-word camelCase or long
  const longNames = content.match(
    /(?:export\s+(?:function|class|const|let|var)\s+)[A-Z][a-zA-Z]{15,}/g
  );
  if (longNames && longNames.length > 0) {
    errors.push(
      `[Naming] ${relPath(file)} has long identifiers: ${longNames.slice(0, 3).join(", ")}`
    );
  }
}

// Check 3: No JSDoc comments in shared dist
const sharedDist = join(ROOT, "packages", "shared", "dist");
for (const file of walkDir(sharedDist)) {
  if (shouldSkip(file)) continue;
  const content = readFileSync(file, "utf-8");
  if (/\/\*\*[\s\S]*?\*\//g.test(content)) {
    errors.push(`[JSDoc] ${relPath(file)} contains JSDoc comments -- not minified`);
  }
}

// Check 4: Backend bundle should be minified (single line or very long lines)
const backendBundle = join(ROOT, "packages", "backend", "dist-bundle", "backend.js");
if (existsSync(backendBundle)) {
  const content = readFileSync(backendBundle, "utf-8");
  const lines = content.split("\n");
  const avgLineLen = content.length / lines.length;
  if (avgLineLen < 200) {
    errors.push(
      `[Minify] ${relPath(backendBundle)} avg line length ${avgLineLen.toFixed(0)} < 200 -- may not be minified`
    );
  }
} else {
  errors.push(`[Missing] ${relPath(backendBundle)} does not exist -- run build:bundle first`);
}

// Check 5: No .map files (source maps should not be in dist)
// .d.ts files are kept for development type checking and filtered by electron-builder.yml
for (const dir of [
  join(ROOT, "packages", "electron", "dist"),
  join(ROOT, "packages", "shared", "dist"),
  join(ROOT, "packages", "backend", "dist-bundle"),
  join(ROOT, "packages", "frontend", "dist"),
]) {
  for (const file of walkDir(dir, ".map")) {
    errors.push(`[SourceMap] ${relPath(file)} exists -- should be excluded`);
  }
}

// Check 6: No sourceMappingURL references
for (const dir of [
  join(ROOT, "packages", "electron", "dist"),
  join(ROOT, "packages", "shared", "dist"),
  join(ROOT, "packages", "backend", "dist-bundle"),
]) {
  for (const file of walkDir(dir)) {
    if (shouldSkip(file)) continue;
    const content = readFileSync(file, "utf-8");
    if (content.includes("sourceMappingURL")) {
      errors.push(`[SourceMapRef] ${relPath(file)} references sourceMappingURL`);
    }
  }
}

// ---- Report ----
if (errors.length === 0) {
  console.log("[check-obfuscation] All checks passed -- code is properly obfuscated");
  process.exit(0);
} else {
  console.error(`[check-obfuscation] ${errors.length} check(s) failed:`);
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}
