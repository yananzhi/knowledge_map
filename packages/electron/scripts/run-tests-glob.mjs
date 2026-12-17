#!/usr/bin/env node
// run-tests-glob.mjs — Cross-version Node test runner that expands globs.
//
// Node v20's `node --test` does NOT support glob patterns (added in v21.0+).
// On Windows, cmd.exe doesn't expand globs either, so a literal glob pattern
// passed to `node --test` fails with "Could not find ..." on Node v20.
//
// This script expands the glob pattern itself (using a tiny recursive walker,
// no external deps) and passes concrete file paths to `node --test`,
// working identically on Node v20/v22/v24 and across shells.
//
// Usage (from package.json):
//   "test": "node scripts/run-tests-glob.mjs 'src/**/*.test.ts'"
//
// The first argument is the glob pattern (supports * and **); remaining args
// are forwarded to node --test. tsx is injected via --import so .ts files load.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** Recursively walk a directory, yielding file paths relative to root. */
function* walk(root, base = "") {
  const dir = base ? path.join(root, base) : root;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    const rel = base ? path.join(base, ent.name) : ent.name;
    if (ent.isDirectory()) {
      yield* walk(root, rel);
    } else if (ent.isFile()) {
      yield rel;
    }
  }
}

/** Match a file path against a glob pattern supporting * and **. */
function matchGlob(filePath, pattern) {
  // Normalize both to forward slashes for matching.
  const f = filePath.replace(/\\/g, "/");
  let p = pattern.replace(/\\/g, "/");
  // 1. Escape regex specials (except * and /, which we handle below).
  p = p.replace(/[.+^${}()|[\]]/g, "\\$&");
  // 2. Use placeholders to protect generated regex fragments from later replacements.
  const SEG = "\x01"; // **/ -> zero or more path segments
  const ANY = "\x02"; // ** -> .*
  const STAR = "\x03"; // * -> [^/]*
  p = p.replace(/\*\*\//g, SEG);
  p = p.replace(/\*\*/g, ANY);
  p = p.replace(/\*/g, STAR);
  p = p.replace(new RegExp(SEG, "g"), "(?:[^/]*/)*");
  p = p.replace(new RegExp(ANY, "g"), ".*");
  p = p.replace(new RegExp(STAR, "g"), "[^/]*");
  return new RegExp("^" + p + "$").test(f);
}

// Parse args: first positional = glob pattern (optional, defaults to src/**/*.test.ts),
// rest forwarded to node --test.
const args = process.argv.slice(2);
const pattern = args.find((a) => !a.startsWith("-")) || "src/**/*.test.ts";
const extraArgs = args.filter((a) => a !== pattern);
const cwd = process.cwd();

// Collect matching files by walking cwd.
const files = [];
for (const rel of walk(cwd)) {
  if (matchGlob(rel, pattern)) files.push(rel);
}

if (files.length === 0) {
  console.error(`No test files matched pattern: ${pattern}`);
  console.error(`  cwd: ${cwd}`);
  process.exit(1);
}

// Build the node --test command. tsx is injected via --import so .ts files load.
const nodeArgs = ["--import", "tsx", "--test", ...files, ...extraArgs];

const child = spawn(process.execPath, nodeArgs, {
  cwd,
  stdio: "inherit",
});

child.on("close", (code) => process.exit(code ?? 1));
child.on("error", (err) => {
  console.error(err);
  process.exit(1);
});
