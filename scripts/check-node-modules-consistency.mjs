#!/usr/bin/env node
// @ts-check
/**
 * check-node-modules-consistency.mjs — Verify that electron-builder.yml's
 * node_modules whitelist matches what the esbuild bundles actually need at
 * runtime.
 *
 * The esbuild bundles (main.cjs, backend.js) are single-file with `bundle:
 * true`, so they inline ALL dependencies EXCEPT those listed in each bundle's
 * `external` array. The packages in `external` are left as runtime
 * `require()` calls — those are the ONLY packages that must exist in the
 * shipped node_modules. Everything else is dead weight (already inlined).
 *
 * This script computes the "runtime-required" package set R from the external
 * lists (+ recursive dependencies) and compares it against either:
 *   - (default)      the whitelist declared in electron-builder.yml (config check)
 *   - (--packaged)   the packages actually copied into a packaged resources/ dir
 *
 * Usage:
 *   node scripts/check-node-modules-consistency.mjs                 # config check (fast, no build needed)
 *   node scripts/check-node-modules-consistency.mjs --print-whitelist  # emit YAML for electron-builder.yml
 *   node scripts/check-node-modules-consistency.mjs --packaged <resources-dir>  # check a built app
 *
 * Exit codes:
 *   0 = consistent (warnings about dead weight are non-fatal)
 *   1 = MISSING packages (runtime will crash — fatal)
 *
 * See plan/tmp/2026-07-06-node-modules-dead-weight.md for the root-cause analysis.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const PROJECT_ROOT = path.resolve(path.dirname(__filename), "..");

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/** Node.js built-in modules — never need to be in node_modules. */
const NODE_BUILTINS = new Set([
  "assert", "async_hooks", "buffer", "child_process", "cluster", "console",
  "constants", "crypto", "dgram", "diagnostics_channel", "dns", "domain",
  "events", "fs", "http", "http2", "https", "inspector", "module", "net",
  "os", "path", "perf_hooks", "process", "punycode", "querystring", "readline",
  "repl", "stream", "string_decoder", "sys", "timers", "tls", "trace_events",
  "tty", "url", "util", "v8", "vm", "wasi", "worker_threads", "zlib",
  "electron", // Electron runtime built-in
]);

/**
 * esbuild external entries that look like real runtime deps but are actually
 * dev-only / platform-optional / lazily-loaded and NEVER triggered in the
 * shipped product. They appear in `external` arrays but must NOT be in the
 * shipped node_modules.
 *
 * Rationale (from build-bundle.ts comments):
 *   - fsevents: macOS optional native dep of dev tooling (tsx/vite/playwright),
 *     Electron has its own fs.watch
 *
 * NOTE: playwright / playwright-core used to be dev-only. They are now SHIPPED
 * (resources/node_modules + resources/ms-playwright) because tests and the
 * packaged app must use the project-local browser runtime. Do not add them back.
 */
const DEV_ONLY_EXTERNALS = new Set([
  "fsevents",
]);

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

let errors = 0;
let warnings = 0;

const green = (s) => `\x1b[32m${s}\x1b[0m`;
const red = (s) => `\x1b[31m${s}\x1b[0m`;
const yellow = (s) => `\x1b[33m${s}\x1b[0m`;

function pass(msg) {
  console.log(`  ${green("PASS")}: ${msg}`);
}
function fail(msg) {
  errors++;
  console.log(`  ${red("FAIL")}: ${msg}`);
}
function warn(msg) {
  warnings++;
  console.log(`  ${yellow("WARN")}: ${msg}`);
}
function info(msg) {
  console.log(`  · ${msg}`);
}

// ---------------------------------------------------------------------------
// 1. Extract esbuild `external` arrays from build-bundle.ts files
// ---------------------------------------------------------------------------

/**
 * @param {string} buildBundlePath
 * @returns {string[]} list of bare package specifiers marked external
 */
function extractExternals(buildBundlePath) {
  const src = fs.readFileSync(buildBundlePath, "utf8");
  // Match `external: [ ... ]` — non-greedy, across newlines. Each build-bundle.ts
  // has exactly one such array for the main build call.
  const m = src.match(/external:\s*\[([\s\S]*?)\]/);
  if (!m) return [];
  const body = m[1];
  // Entries are quoted strings, possibly with trailing comments. Pull out
  // every quoted string — esbuild external accepts only string literals.
  const entries = [];
  for (const e of body.matchAll(/['"]([^'"]+)['"]/g)) {
    entries.push(e[1]);
  }
  return entries;
}

/**
 * @returns {{electron: string[], backend: string[]}}
 */
function getAllExternals() {
  const electronExt = extractExternals(
    path.join(PROJECT_ROOT, "packages/electron/scripts/build-bundle.ts"),
  );
  const backendExt = extractExternals(
    path.join(PROJECT_ROOT, "packages/backend/scripts/build-bundle.ts"),
  );
  return { electron: electronExt, backend: backendExt };
}

// ---------------------------------------------------------------------------
// 2. Compute runtime-required package set R (recursive dependencies)
// ---------------------------------------------------------------------------

/** @type {Map<string, any>} */
const pkgJsonCache = new Map();

/**
 * Read a package's package.json from the root node_modules, resolving @scope/name.
 * @param {string} name
 * @returns {any | null}
 */
function readPkgJson(name) {
  if (pkgJsonCache.has(name)) return pkgJsonCache.get(name);
  const p = path.join(PROJECT_ROOT, "node_modules", name, "package.json");
  let result = null;
  if (fs.existsSync(p)) {
    try {
      result = JSON.parse(fs.readFileSync(p, "utf8"));
    } catch {
      result = null;
    }
  }
  pkgJsonCache.set(name, result);
  return result;
}

/**
 * Compute the full runtime dependency subtree rooted at the external packages.
 * Walks `dependencies` (NOT devDependencies/peerDependencies/optionalDependencies).
 *
 * @param {string[]} externalRoots
 * @returns {{required: Set<string>, missing: string[]}}
 */
function computeRequiredSubtree(externalRoots) {
  /** @type {Set<string>} */
  const required = new Set();
  /** @type {string[]} */
  const missing = [];

  /**
   * @param {string} name
   * @param {Set<string>} stack  guard against cycles
   */
  function visit(name, stack) {
    if (required.has(name)) return;
    if (stack.has(name)) return; // cycle guard
    const nextStack = new Set(stack);
    nextStack.add(name);

    const pkg = readPkgJson(name);
    if (!pkg) {
      missing.push(name);
      return; // don't add to required — it's not installed
    }
    required.add(name);
    const deps = Object.keys(pkg.dependencies || {});
    for (const d of deps) visit(d, nextStack);
  }

  for (const root of externalRoots) {
    visit(root, new Set());
  }
  return { required, missing };
}

/**
 * Filter external lists to the REAL runtime deps: drop Node builtins and
 * dev-only externals.
 *
 * @param {{electron: string[], backend: string[]}} externals
 * @returns {string[]}
 */
function realRuntimeRoots(externals) {
  const all = [...externals.electron, ...externals.backend];
  /** @type {string[]} */
  const roots = [];
  for (const e of all) {
    const seg = e.split("/")[0];
    if (NODE_BUILTINS.has(seg)) continue;
    if (DEV_ONLY_EXTERNALS.has(e) || DEV_ONLY_EXTERNALS.has(seg)) continue;
    roots.push(e);
  }
  return [...new Set(roots)];
}

// ---------------------------------------------------------------------------
// 3. Parse electron-builder.yml extraResources whitelist
// ---------------------------------------------------------------------------

/**
 * Extract the set of packages declared under `extraResources` with
 * `from: node_modules/<pkg>`. We use simple line scanning rather than a full
 * YAML parser to avoid adding a yaml dependency (js-yaml is in node_modules
 * but not a direct dep of this script's host).
 *
 * @returns {Set<string>} declared package names
 */
function parseYamlWhitelist() {
  const ymlPath = path.join(PROJECT_ROOT, "packages/electron/electron-builder.yml");
  const src = fs.readFileSync(ymlPath, "utf8");
  /** @type {Set<string>} */
  const declared = new Set();
  // Match lines like `  - from: node_modules/argparse` (possibly with quotes)
  for (const m of src.matchAll(/^\s*-\s*from:\s*['"]?node_modules\/([^\s'"]+)['"]?\s*$/gm)) {
    // Normalize: only take top-level package (@scope/name or name)
    const full = m[1];
    const seg = full.split("/")[0];
    const pkg = seg.startsWith("@") ? full.split("/").slice(0, 2).join("/") : seg;
    declared.add(pkg);
  }
  return declared;
}

// ---------------------------------------------------------------------------
// 4. Scan a packaged resources/ dir for actually-copied node_modules packages
// ---------------------------------------------------------------------------

/**
 * @param {string} resourcesDir
 * @returns {Set<string>} package names present in resources/node_modules
 */
function scanPackagedNodeModules(resourcesDir) {
  const nmRoot = path.join(resourcesDir, "node_modules");
  /** @type {Set<string>} */
  const found = new Set();
  if (!fs.existsSync(nmRoot)) return found;
  for (const e of fs.readdirSync(nmRoot, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name.startsWith(".")) continue;
    if (e.name.startsWith("@")) {
      const scopeDir = path.join(nmRoot, e.name);
      for (const sub of fs.readdirSync(scopeDir, { withFileTypes: true })) {
        if (sub.isDirectory()) found.add(`${e.name}/${sub.name}`);
      }
      continue;
    }
    found.add(e.name);
  }
  return found;
}

// ---------------------------------------------------------------------------
// 5. --print-whitelist: emit YAML fragment for electron-builder.yml
// ---------------------------------------------------------------------------

/**
 * @param {Set<string>} required
 */
function printWhitelist(required) {
  // Sort: unscoped first (alpha), then @scope (alpha)
  const arr = [...required].sort((a, b) => {
    const aScoped = a.startsWith("@");
    const bScoped = b.startsWith("@");
    if (aScoped !== bScoped) return aScoped ? 1 : -1;
    return a.localeCompare(b);
  });
  console.log("# --- Third-party node_modules (WHITELIST, auto-generated) ---");
  console.log("# Only packages that the esbuild bundles leave as `external`.");
  console.log("# Regenerate: node scripts/check-node-modules-consistency.mjs --print-whitelist");
  for (const pkg of arr) {
    console.log(`- from: node_modules/${pkg}`);
    console.log(`  to: node_modules/${pkg}`);
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function main() {
  const args = process.argv.slice(2);
  const printWhitelistMode = args.includes("--print-whitelist");
  const packagedIdx = args.indexOf("--packaged");
  const packagedDir = packagedIdx >= 0 ? args[packagedIdx + 1] : null;

  // Step 1: externals + required subtree
  const externals = getAllExternals();
  const roots = realRuntimeRoots(externals);
  const { required, missing } = computeRequiredSubtree(roots);

  if (printWhitelistMode) {
    if (missing.length > 0) {
      console.error(red("ERROR: cannot print whitelist — these external roots are not installed in node_modules:"));
      for (const m of missing) console.error(`  ${m}`);
      process.exit(1);
    }
    printWhitelist(required);
    process.exit(0);
  }

  console.log("=====================================");
  console.log("  node_modules consistency check");
  console.log("=====================================");
  console.log("");
  console.log("[1/2] Compute runtime-required packages from esbuild external lists");
  info(`electron external: [${externals.electron.join(", ")}]`);
  info(`backend external:  [${externals.backend.join(", ")}]`);
  info(`real runtime roots (after dropping builtins + dev-only): [${roots.join(", ")}]`);
  if (missing.length > 0) {
    fail(`external root(s) not installed in node_modules (cannot compute subtree): ${missing.join(", ")}`);
  } else {
    pass(`runtime-required subtree: ${required.size} packages`);
  }

  console.log("");
  console.log("[2/2] Compare against " + (packagedDir ? "packaged output" : "electron-builder.yml whitelist"));

  if (packagedDir) {
    // --- Mode B: packaged output comparison ---
    if (!fs.existsSync(packagedDir)) {
      fail(`resources dir not found: ${packagedDir}`);
      summary();
      process.exit(1);
    }
    const actual = scanPackagedNodeModules(packagedDir);
    info(`packaged node_modules: ${actual.size} packages`);

    // Workspace packages (@knowledge-world/*) are copied by a SEPARATE
    // extraResources entry (from: packages/shared, to: node_modules/@knowledge-world/shared)
    // and are consumed by the backend bundle at runtime via the asar-unpacked
    // backend.js — they're NOT in the `required` subtree (which only recurses
    // third-party deps from the esbuild external list). Exclude them from the dead-weight
    // verdict so the report doesn't false-positive on the workspace package.
    const isWorkspacePkg = (/** @type {string} */ p) => p.startsWith("@knowledge-world/");

    const dead = [...actual].filter((p) => !required.has(p) && !isWorkspacePkg(p));
    const missingInPkg = [...required].filter((p) => !actual.has(p));

    if (dead.length === 0) {
      pass("no dead-weight packages in packaged node_modules");
    } else {
      warn(`${dead.length} dead-weight package(s) in packaged node_modules (already inlined into bundles):`);
      for (const p of dead.sort().slice(0, 30)) info(`  ${p}`);
      if (dead.length > 30) info(`  ... and ${dead.length - 30} more`);
    }
    if (missingInPkg.length === 0) {
      pass("all runtime-required packages present in packaged output");
    } else {
      fail(`${missingInPkg.length} MISSING package(s) in packaged output (runtime will crash):`);
      for (const p of missingInPkg.sort()) info(`  ${p}`);
    }
  } else {
    // --- Mode A: config (electron-builder.yml) comparison ---
    const declared = parseYamlWhitelist();
    info(`electron-builder.yml whitelist: ${declared.size} packages`);

    const extra = [...declared].filter((p) => !required.has(p));
    const missingInYml = [...required].filter((p) => !declared.has(p));

    if (extra.length === 0) {
      pass("no extra packages in whitelist beyond what's required");
    } else {
      warn(`${extra.length} package(s) in whitelist but not required (dead weight, remove):`);
      for (const p of extra.sort()) info(`  ${p}`);
    }
    if (missingInYml.length === 0) {
      pass("all runtime-required packages declared in whitelist");
    } else {
      fail(`${missingInYml.length} MISSING package(s) from whitelist (runtime will crash):`);
      for (const p of missingInYml.sort()) info(`  ${p}`);
    }
  }

  summary();
  process.exit(errors === 0 ? 0 : 1);
}

function summary() {
  console.log("");
  console.log("=====================================");
  if (errors === 0 && warnings === 0) {
    console.log(green(`ALL CONSISTENT: 0 errors, 0 warnings`));
  } else if (errors === 0) {
    console.log(yellow(`CONSISTENT (with warnings): 0 errors, ${warnings} warning(s)`));
  } else {
    console.log(red(`FAILED: ${errors} error(s), ${warnings} warning(s)`));
  }
  console.log("=====================================");
}

main();
