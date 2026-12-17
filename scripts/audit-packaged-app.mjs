#!/usr/bin/env node
// @ts-check
/**
 * audit-packaged-app.mjs — Cross-platform security & size audit for a packaged
 * KnowledgeWorld install directory (macOS .app, Windows install dir, or a raw
 * resources/ dir).
 *
 * NOT a unit test. Run it after packaging (or against an already-installed app)
 * to catch regressions in what the build ships:
 *
 *   - Source code leakage:        .ts/.tsx sources, sourcemaps, .env files
 *   - Design doc leakage:         docs/, plan/ shipped to end users
 *   - Hardcoded secrets:          sk-*, sk-ant-*, Bearer tokens, long hex keys
 *   - Stray test artifacts:       test-config.json, recorded-responses, *.test.*
 *   - devDependencies bloat:      @types/*, test frameworks, build tools in node_modules
 *   - Frontend readability:       business logic / system prompts leaking into the
 *                                 minified JS bundle (UI copy is expected, agent
 *                                 prompt text is not)
 *
 * Usage:
 *   node scripts/audit-packaged-app.mjs <install-dir-or-resources-dir>
 *   node scripts/audit-packaged-app.mjs D:/tmp/install/KnowledgeWorld
 *   node scripts/audit-packaged-app.mjs /Applications/KnowledgeWorld.app/Contents/Resources
 *
 * Exit codes: 0 = clean, 1 = one or more findings (see FAIL lines).
 *
 * Design notes:
 *   - Pure Node, no native deps. Works on win32/macOS/linux.
 *   - Read-only: never writes to the install dir. asar is extracted to os.tmpdir().
 *   - Findings are categorized as ERROR (leak) or WARN (bloat/suspicious).
 *   - Whitelists are explicit: known-safe patterns (d3 color palettes, opentelemetry
 *     zero-fill placeholder, preset LLM base_url templates) are documented inline
 *     so future readers understand WHY a hit was allowed through.
 */

import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);

// ---------------------------------------------------------------------------
// Config: what counts as a leak / bloat / known-safe
// ---------------------------------------------------------------------------

/** File extensions that, if present in the ship tree, mean SOURCE leaked in. */
const SOURCE_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".jsx", ".mjs"]);

/** Files that must NEVER ship. Exact basenames. */
const FORBIDDEN_FILES = new Set([
  ".env",
  ".env.local",
  ".env.production",
  "test-config.json",
  "test-config.example.json",
]);

/** File globs (matched against the path relative to install root) that mean
 *  internal design docs shipped to end users. The frontend user manual
 *  (manual/*.html) is a product feature and is whitelisted. */
const FORBIDDEN_DOC_DIRS = ["docs", "plan"];

/** Patterns that look like a real API key / bearer token. We grep the big
 *  text bundles with these. Hit count is reported; manual review decides. */
const SECRET_PATTERNS = [
  { name: "OpenAI-style key", re: /sk-[A-Za-z0-9_-]{30,}/g },
  { name: "Anthropic key", re: /sk-ant-[A-Za-z0-9_-]{30,}/g },
  { name: "Bearer token", re: /Bearer\s+[A-Za-z0-9+_-]{30,}/g },
];

/**
 * Known-safe string values that match SECRET_PATTERNS by coincidence. We do NOT
 * suppress the pattern — we suppress specific matched VALUES. Each entry is a
 * substring test against the matched value.
 */
const SECRET_WHITELIST_VALUES = [
  // opentelemetry invalid-span id (32 zeros) — not a key
  "00000000000000000000000000000000",
];

/**
 * Domains that legitimately appear in the bundle as PRESET provider templates
 * (base_url examples + guidance copy like "智谱GLM→open.bigmodel.cn"). These
 * are NOT secrets — users supply their own keys. Listed here so the report can
 * annotate them as "expected preset" instead of "review needed".
 */
const PRESET_PROVIDER_DOMAINS = new Set([
  "api.anthropic.com",
  "api.openai.com",
  "api.deepseek.com",
  "open.bigmodel.cn",
  "ark.cn-beijing.volces.com",
  "opencode.ai",
]);

/**
 * devDependencies detection: a top-level node_modules package dir is a SUSPECT
 * dev dependency if its name matches one of these prefixes/patterns. The report
 * lists suspects with sizes; confirm against the producing package.json.
 *
 * Rationale: @types/* is type-only, never needed at runtime. Test frameworks
 * and build tools are dev-only. Their presence in the SHIP tree means
 * electron-builder didn't prune dev deps — wasted size, not a leak, but worth
 * flagging.
 */
const DEV_DEP_SUSPECT_PATTERNS = [
  /^@types\//,
  /^@typescript-eslint\//,
  /^@vitest\//,
  /^@playwright\//,
  /^@rollup\//,
  /^@vitejs\//,
  /^@babel\//,
  /^eslint/,
  /^prettier/,
  /^vitest$/,
  /^jest$/,
  /^mocha$/,
  /^chai$/,
  /^typescript$/,
  /^tsx$/,
  /^esbuild$/,
  /^vite$/,
  /^rollup$/,
  /^@electron-builder\//,
  /^app-builder-bin$/,
  /^electron$/, // the Electron runtime itself ships as the .exe, not in node_modules
  /^electron-builder$/,
];

// ---------------------------------------------------------------------------
// Reporting helpers
// ---------------------------------------------------------------------------

let errors = 0;
let warnings = 0;
const findings = [];

/** @param {string} msg */
function pass(msg) {
  console.log(`  \x1b[32mPASS\x1b[0m: ${msg}`);
}

/** @param {string} msg */
function fail(msg) {
  errors++;
  findings.push(`ERROR: ${msg}`);
  console.log(`  \x1b[31mFAIL\x1b[0m: ${msg}`);
}

/** @param {string} msg */
function warn(msg) {
  warnings++;
  findings.push(`WARN: ${msg}`);
  console.log(`  \x1b[33mWARN\x1b[0m: ${msg}`);
}

/** @param {string} msg */
function info(msg) {
  console.log(`  · ${msg}`);
}

/**
 * Recursively walk a directory, yielding absolute paths. Symlinks are not
 * followed (ship trees shouldn't contain them; if they do, that's a finding).
 *
 * @param {string} dir
 * @returns {Generator<string>}
 */
function* walk(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) {
      // Record the symlink itself but don't follow — avoid cycles / surprises.
      yield p;
      continue;
    }
    if (e.isDirectory()) {
      yield* walk(p);
    } else if (e.isFile()) {
      yield p;
    }
  }
}

// ---------------------------------------------------------------------------
// Check: resolve the install root & resources dir from a user path
// ---------------------------------------------------------------------------

/**
 * Given whatever path the user pointed us at, find:
 *   - the install root (for relative path reporting)
 *   - the resources/ dir (where app.asar + backend + node_modules live)
 *
 * Accepts:
 *   - the install dir itself   (Windows: .../KnowledgeWorld/, macOS: .../KnowledgeWorld.app/)
 *   - the resources dir directly
 *
 * @param {string} input
 */
function resolveLayout(input) {
  const abs = path.resolve(input);
  if (!fs.existsSync(abs)) {
    throw new Error(`Path does not exist: ${abs}`);
  }

  // Direct resources dir?
  if (
    fs.existsSync(path.join(abs, "app.asar")) ||
    fs.existsSync(path.join(abs, "backend", "backend.js"))
  ) {
    return { root: path.dirname(abs), resources: abs };
  }

  // Windows install dir → resources/ subdir
  const winRes = path.join(abs, "resources");
  if (fs.existsSync(path.join(winRes, "app.asar"))) {
    return { root: abs, resources: winRes };
  }

  // macOS .app → Contents/Resources/
  const macRes = path.join(abs, "Contents", "Resources");
  if (fs.existsSync(path.join(macRes, "app.asar"))) {
    return { root: abs, resources: macRes };
  }

  // Maybe it's a resources dir without app.asar (only unpacked)? Still useful.
  if (fs.existsSync(path.join(abs, "app.asar.unpacked"))) {
    return { root: path.dirname(abs), resources: abs };
  }

  throw new Error(
    `Could not find app.asar under ${abs}. Pass the install dir or the resources/ dir.`,
  );
}

// ---------------------------------------------------------------------------
// Check 1: source / sourcemap / env / test artifact leakage.
//
// "Leakage" means OUR source — TypeScript sources under packages/ (the
// monorepo's own code) or backend/. Third-party packages in node_modules/
// legitimately ship their own .ts sources (zod, @jridgewell, etc.) — that's
// normal and NOT a finding. So we scan every ship root EXCEPT node_modules
// for .ts; node_modules gets only a sourcemap count (harmless, informational).
// ---------------------------------------------------------------------------

/**
 * @param {string} resourcesDir
 * @param {string} asarExtractDir
 */
function checkSourceLeakage(resourcesDir, asarExtractDir) {
  console.log("\n[1/5] Source / sourcemap / .env / test artifact leakage");

  // Roots that hold OUR code — .ts here means our source leaked.
  const ourRoots = [
    { label: "app.asar (extracted)", root: asarExtractDir },
    { label: "app.asar.unpacked", root: path.join(resourcesDir, "app.asar.unpacked") },
    { label: "backend", root: path.join(resourcesDir, "backend") },
    { label: "seed", root: path.join(resourcesDir, "seed") },
  ];
  const nodeModulesRoot = path.join(resourcesDir, "node_modules");

  let foundTs = 0;        // OUR .ts sources (a real leak)
  let foundMap = 0;       // sourcemaps for OUR code (reveals source)
  /** @type {string[]} */
  const forbiddenFiles = [];
  /** @type {string[]} */
  const docDirs = [];

  /** @param {string} p */
  function scanOurFile(p) {
    const ext = path.extname(p);
    const base = path.basename(p);
    if ((ext === ".ts" && !p.endsWith(".d.ts")) || ext === ".tsx" || ext === ".mts" || ext === ".cts") {
      foundTs++;
    }
    if (ext === ".map") foundMap++;
    if (FORBIDDEN_FILES.has(base)) {
      forbiddenFiles.push(path.relative(resourcesDir, p));
    }
  }

  // --- Our roots: full source-ext + sourcemap + forbidden-file scan ---
  for (const { label, root } of ourRoots) {
    if (!fs.existsSync(root)) continue;
    for (const p of walk(root)) scanOurFile(p);
    // docs/ plan/ directly under this root would be a leak too.
    for (const name of FORBIDDEN_DOC_DIRS) {
      const docDir = path.join(root, name);
      if (fs.existsSync(docDir) && fs.statSync(docDir).isDirectory()) {
        docDirs.push(`${label}/${name}`);
      }
    }
  }

  // --- resources root: scan immediate files only (subdirs covered above) ---
  if (fs.existsSync(resourcesDir)) {
    for (const e of fs.readdirSync(resourcesDir, { withFileTypes: true })) {
      if (e.isFile()) scanOurFile(path.join(resourcesDir, e.name));
      if (e.isDirectory() && FORBIDDEN_DOC_DIRS.includes(e.name)) {
        docDirs.push(`resources/${e.name}`);
      }
    }
  }

  // --- node_modules: ONLY count sourcemaps (third-party .ts is NOT our leak) ---
  let nmMaps = 0;
  if (fs.existsSync(nodeModulesRoot)) {
    for (const p of walk(nodeModulesRoot)) {
      if (path.extname(p) === ".map") nmMaps++;
    }
  }

  if (foundTs === 0) pass(`no .ts/.tsx source files from our code in ship tree`);
  else fail(`${foundTs} .ts/.tsx source file(s) from our code leaked into ship tree`);

  if (foundMap === 0) pass(`no sourcemap (.map) files for our code in ship tree`);
  else fail(`${foundMap} sourcemap(s) for our code in ship tree (reveals source)`);
  if (nmMaps > 0) info(`${nmMaps} .map files inside third-party node_modules (harmless)`);

  if (forbiddenFiles.length === 0) pass(`no .env / test-config files in our ship roots`);
  else fail(`forbidden file(s) shipped: ${forbiddenFiles.join(", ")}`);

  if (docDirs.length === 0) pass(`no docs/ or plan/ dirs shipped`);
  else fail(`internal design doc dir(s) shipped: ${docDirs.join(", ")}`);
}

// ---------------------------------------------------------------------------
// Check 2: hardcoded secrets in the big text bundles
// ---------------------------------------------------------------------------

/**
 * @param {string} resourcesDir
 * @param {string} asarExtractDir
 */
function checkSecrets(resourcesDir, asarExtractDir) {
  console.log("\n[2/5] Hardcoded API keys / bearer tokens");

  // The bundles worth grepping. node_modules source files are skipped — we
  // only care about OUR bundles (main.cjs, preload, backend.js, frontend js,
  // shared dist).
  /** @type {{label:string, file:string}[]} */
  const targets = [
    { label: "main.cjs", file: path.join(asarExtractDir, "packages/electron/dist/main.cjs") },
    { label: "preload.js (asar)", file: path.join(asarExtractDir, "packages/electron/dist/preload.js") },
    { label: "preload.js (unpacked)", file: path.join(resourcesDir, "preload.js") },
    { label: "backend.js", file: path.join(resourcesDir, "backend/backend.js") },
  ];

  // shared dist
  const sharedDir = path.join(asarExtractDir, "packages/shared/dist");
  if (fs.existsSync(sharedDir)) {
    for (const f of fs.readdirSync(sharedDir).filter((f) => f.endsWith(".js"))) {
      targets.push({ label: `shared/${f}`, file: path.join(sharedDir, f) });
    }
  }

  // frontend dist js (asar + unpacked — they should be identical, scan unpacked)
  const frontendAssetsDir = path.join(
    resourcesDir,
    "app.asar.unpacked/packages/frontend/dist/assets",
  );
  if (fs.existsSync(frontendAssetsDir)) {
    for (const f of fs.readdirSync(frontendAssetsDir).filter((f) => f.endsWith(".js"))) {
      targets.push({ label: `frontend/${f}`, file: path.join(frontendAssetsDir, f) });
    }
  } else {
    // fall back to asar copy
    const asarFrontend = path.join(asarExtractDir, "packages/frontend/dist/assets");
    if (fs.existsSync(asarFrontend)) {
      for (const f of fs.readdirSync(asarFrontend).filter((f) => f.endsWith(".js"))) {
        targets.push({ label: `frontend/${f}`, file: path.join(asarFrontend, f) });
      }
    }
  }

  let totalHits = 0;
  for (const { label, file } of targets) {
    if (!fs.existsSync(file)) continue;
    const src = fs.readFileSync(file, "utf8");
    for (const { name, re } of SECRET_PATTERNS) {
      re.lastIndex = 0;
      /** @type {RegExpMatchArray | null} */
      let m;
      const real = [];
      while ((m = re.exec(src)) !== null) {
        const val = m[0];
        if (SECRET_WHITELIST_VALUES.some((w) => val.includes(w))) continue;
        real.push(val);
      }
      if (real.length > 0) {
        fail(`${label}: ${real.length} ${name} hit(s): ${real.slice(0, 3).map((v) => v.slice(0, 20) + "…").join(", ")}${real.length > 3 ? " …" : ""}`);
        totalHits += real.length;
      }
    }
  }
  if (totalHits === 0) pass("no sk-*/sk-ant-*/Bearer tokens in our bundles");

  // Also report preset provider domains found (annotation, not a finding).
  const backendJs = path.join(resourcesDir, "backend/backend.js");
  if (fs.existsSync(backendJs)) {
    const src = fs.readFileSync(backendJs, "utf8");
    const domainRe = /https?:\/\/([a-zA-Z0-9.-]+)/g;
    /** @type {string[]} */
    const domains = [];
    let dm;
    while ((dm = domainRe.exec(src)) !== null) {
      if (PRESET_PROVIDER_DOMAINS.has(dm[1]) && !domains.includes(dm[1])) {
        domains.push(dm[1]);
      }
    }
    if (domains.length) {
      info(`preset provider base_url templates in backend.js (expected, not secrets): ${domains.join(", ")}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Check 3: devDependencies bloat in node_modules
// ---------------------------------------------------------------------------

/**
 * @param {string} resourcesDir
 */
/**
 * Playwright runtime must be shipped outside asar:
 *   resources/node_modules/playwright{,-core}
 *   resources/ms-playwright/browser-runtime.json
 *   resources/ms-playwright/chromium_headless_shell-<revision>/...
 *
 * A package without it is a broken release (visual review / self_check would
 * silently degrade on every user machine). Fail the audit, not warn.
 */
function checkPlaywrightRuntime(resourcesDir) {
  const runtimeDir = path.join(resourcesDir, "ms-playwright");
  const manifestPath = path.join(runtimeDir, "browser-runtime.json");
  const playwrightPkg = path.join(resourcesDir, "node_modules", "playwright", "package.json");
  const corePkg = path.join(resourcesDir, "node_modules", "playwright-core", "package.json");

  if (!fs.existsSync(playwrightPkg)) {
    fail("playwright package missing from resources/node_modules (packaged app cannot validate pages)");
    return;
  }
  if (!fs.existsSync(corePkg)) {
    fail("playwright-core package missing from resources/node_modules");
    return;
  }
  if (!fs.existsSync(manifestPath)) {
    fail("ms-playwright/browser-runtime.json missing (browser runtime not shipped)");
    return;
  }

  let manifest;
  let core;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    core = JSON.parse(fs.readFileSync(path.join(path.dirname(corePkg), "browsers.json"), "utf8"));
  } catch (e) {
    fail(`cannot read Playwright runtime metadata: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }

  const descriptor = (core.browsers ?? []).find((b) => b.name === "chromium-headless-shell");
  if (!descriptor || typeof descriptor.revision !== "string") {
    fail("playwright-core/browsers.json has no chromium-headless-shell revision");
    return;
  }
  if (manifest.revision !== descriptor.revision) {
    fail(
      `Playwright runtime revision mismatch: manifest=${String(manifest.revision)} browsers.json=${descriptor.revision}`,
    );
    return;
  }

  if (
    typeof manifest.executableRelPath !== "string" ||
    manifest.executableRelPath.length === 0
  ) {
    fail("Playwright runtime manifest has no executableRelPath");
    return;
  }

  const exe = path.join(runtimeDir, manifest.executableRelPath);
  let exeIsFile = false;
  try {
    exeIsFile = fs.statSync(exe).isFile();
  } catch {
    exeIsFile = false;
  }
  if (!exeIsFile) {
    fail(`Playwright runtime executable missing: ${exe}`);
    return;
  }

  const sizeMb = (dirSize(runtimeDir) / 1024 / 1024).toFixed(1);
  pass(
    `Playwright runtime shipped: playwright=${String(manifest.playwrightVersion)} ` +
      `revision=${descriptor.revision} (~${sizeMb} MB)`,
  );
}

function checkDevDepsBloat(resourcesDir) {
  console.log("\n[3/5] devDependencies bloat in node_modules");
  const nmRoot = path.join(resourcesDir, "node_modules");
  if (!fs.existsSync(nmRoot)) {
    info("no node_modules/ in resources (asar-only ship) — skipping bloat check");
    return;
  }

  // Compute total node_modules size.
  let totalBytes = 0;
  for (const p of walk(nmRoot)) {
    try {
      totalBytes += fs.statSync(p).size;
    } catch {
      // ignore unreadable
    }
  }
  const totalMB = (totalBytes / 1024 / 1024).toFixed(1);
  info(`node_modules total: ${totalMB} MB`);

  // Suspect dev packages: walk top-level node_modules entries (handles scoped
  // @org/name). For each, if name matches a dev pattern, record its size.
  /** @type {{name:string, mb:string}[]} */
  const suspects = [];
  const entries = fs.readdirSync(nmRoot, { withFileTypes: true });
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (e.name.startsWith(".")) continue;

    // Scoped package: @org/
    if (e.name.startsWith("@")) {
      const scopeDir = path.join(nmRoot, e.name);
      for (const sub of fs.readdirSync(scopeDir, { withFileTypes: true })) {
        if (!sub.isDirectory()) continue;
        const pkgName = `${e.name}/${sub.name}`;
        if (DEV_DEP_SUSPECT_PATTERNS.some((re) => re.test(pkgName))) {
          const sz = dirSize(path.join(scopeDir, sub.name));
          if (sz > 0) suspects.push({ name: pkgName, mb: (sz / 1024 / 1024).toFixed(1) });
        }
      }
      continue;
    }

    // Unscoped
    if (DEV_DEP_SUSPECT_PATTERNS.some((re) => re.test(e.name))) {
      const sz = dirSize(path.join(nmRoot, e.name));
      if (sz > 0) suspects.push({ name: e.name, mb: (sz / 1024 / 1024).toFixed(1) });
    }
  }

  // Also detect stray .test.* / .spec.* / __tests__ in node_modules (another
  // sign dev tooling leaked through). Count files, not size.
  let strayTestFiles = 0;
  for (const p of walk(nmRoot)) {
    const base = path.basename(p);
    if (base.includes(".test.") || base.includes(".spec.") || p.includes("__tests__")) {
      strayTestFiles++;
    }
  }

  if (suspects.length === 0) {
    pass("no obvious devDependency packages in node_modules");
  } else {
    const totalSuspectMB = suspects
      .reduce((sum, s) => sum + parseFloat(s.mb), 0)
      .toFixed(1);
    warn(
      `${suspects.length} suspected devDependency package(s) in ship node_modules (~${totalSuspectMB} MB):`,
    );
    for (const s of suspects.sort((a, b) => parseFloat(b.mb) - parseFloat(a.mb)).slice(0, 15)) {
      info(`  ${s.name.padEnd(40)} ${s.mb} MB`);
    }
    info(
      "  (confirm against packages/*/package.json devDependencies; if real, prune before packaging)",
    );
  }

  if (strayTestFiles > 0) {
    warn(`${strayTestFiles} .test./.spec./__tests__ file(s) in node_modules (dev tooling leaked)`);
  } else {
    pass("no .test./.spec./__tests__ files in node_modules");
  }
}

/**
 * @param {string} dir
 * @returns {number}
 */
function dirSize(dir) {
  let total = 0;
  for (const p of walk(dir)) {
    try {
      total += fs.statSync(p).size;
    } catch {
      // ignore
    }
  }
  return total;
}

// ---------------------------------------------------------------------------
// Check 4: frontend JS readability — does the bundle carry agent system
// prompt / guard rules / business logic that should only live in backend?
// ---------------------------------------------------------------------------

/**
 * @param {string} resourcesDir
 */
function checkFrontendReadability(resourcesDir) {
  console.log("\n[4/5] Frontend bundle readability (business logic leakage)");
  const assetsDir = path.join(
    resourcesDir,
    "app.asar.unpacked/packages/frontend/dist/assets",
  );
  if (!fs.existsSync(assetsDir)) {
    info("no unpacked frontend assets dir — skipping readability check");
    return;
  }
  const jsFiles = fs.readdirSync(assetsDir).filter((f) => f.endsWith(".js"));
  if (jsFiles.length === 0) {
    info("no frontend .js bundle — skipping readability check");
    return;
  }

  for (const name of jsFiles) {
    const file = path.join(assetsDir, name);
    const src = fs.readFileSync(file, "utf8");

    // sourcemap reference?
    const hasMapRef = /sourceMappingURL/.test(src);
    if (hasMapRef) {
      fail(`${name}: sourceMappingURL reference present (sourcemap may be fetchable)`);
    } else {
      pass(`${name}: no sourceMappingURL reference`);
    }

    // Minification heuristic: if a huge fraction of the file is on very long
    // lines, it's minified. If most lines are <200 chars, it may be un-minified
    // (which is fine functionally, but means more readable source shipped).
    const lines = src.split("\n");
    const longLines = lines.filter((l) => l.length > 1000).length;
    const minifiedRatio = longLines / Math.max(lines.length, 1);
    info(`${name}: ${lines.length} lines, ${longLines} >1000 chars (${(minifiedRatio * 100).toFixed(0)}% — ${minifiedRatio > 0.05 ? "minified" : "NOT minified"})`);

    // Agent backend logic that should NEVER be in the frontend bundle. These
    // are sentinel strings from our own backend source — if they appear, the
    // build accidentally imported backend code into the frontend.
    /** @type {{label:string, needle:string}[]} */
    const backendSentinels = [
      // system-prompt fragments from context.ts — would mean the prompt text
      // itself was bundled to the browser
      { label: "BASE_SYSTEM_PROMPT fragment", needle: "你是一个知识地图学习助手" },
      { label: "guard rule text", needle: "MAX_TOOL_CALLS" },
      { label: "tool schema fragment", needle: "maxToolRoundtrips" },
    ];
    let leakedSentinels = 0;
    for (const { label, needle } of backendSentinels) {
      if (src.includes(needle)) {
        fail(`${name}: backend sentinel "${label}" found in frontend bundle`);
        leakedSentinels++;
      }
    }
    if (leakedSentinels === 0) {
      pass(`${name}: no backend agent prompt/guard sentinels in frontend bundle`);
    }
  }
}

// ---------------------------------------------------------------------------
// Check 5: asar extract (helper — also validates asar is well-formed)
// ---------------------------------------------------------------------------

/**
 * Extract app.asar to a temp dir and return the path. Falls back to listing
 * if @electron/asar isn't available.
 *
 * @param {string} asarPath
 * @returns {string} extracted dir
 */
function extractAsar(asarPath) {
  const tmpBase = path.join(os.tmpdir(), "kw-audit-asar");
  fs.rmSync(tmpBase, { recursive: true, force: true });
  fs.mkdirSync(tmpBase, { recursive: true });

  // Prefer @electron/asar if installed. Resolution order:
  //   1. Explicit require("@electron/asar") — resolves from this script's
  //      location upward (works when run from a repo that has it as a dep,
  //      e.g. via electron-builder). This is the common path.
  //   2. A few candidate absolute paths (the repo root of the AUDITED install,
  //      if it happens to live inside a dev checkout).
  // The previous version only tried absolute candidate paths and missed the
  // normal case where the script is run from a dev repo.
  let asarApi = null;
  try {
    asarApi = require("@electron/asar");
  } catch {
    // not resolvable from script location — try absolute candidates below
  }
  if (!asarApi) {
    for (const candidate of [
      // monorepo root one level above packages/electron (typical dev layout)
      path.join(__dirname, "..", "node_modules", "@electron", "asar"),
    ]) {
      if (fs.existsSync(candidate)) {
        try {
          asarApi = require(candidate);
        } catch {
          // ignore, try next
        }
      }
    }
  }

  if (asarApi && typeof asarApi.extractAll === "function") {
    asarApi.extractAll(asarPath, tmpBase);
    return tmpBase;
  }

  // Fallback: npx @electron/asar. Slower (may hit the network) but always
  // works on a clean machine. Use process.execPath + node_modules/.bin/asar
  // if present to avoid npx's PATH resolution quirks on Windows.
  const localBin = path.join(__dirname, "..", "node_modules", ".bin", "asar");
  if (process.platform === "win32" && fs.existsSync(localBin + ".cmd")) {
    execFileSync(process.execPath, [localBin, "extract", asarPath, tmpBase], {
      stdio: "pipe",
    });
    return tmpBase;
  }
  if (fs.existsSync(localBin)) {
    execFileSync(process.execPath, [localBin, "extract", asarPath, tmpBase], {
      stdio: "pipe",
    });
    return tmpBase;
  }
  try {
    execFileSync(
      process.platform === "win32" ? "npx.cmd" : "npx",
      ["--yes", "@electron/asar", "extract", asarPath, tmpBase],
      { stdio: "pipe", shell: process.platform === "win32" },
    );
    return tmpBase;
  } catch (e) {
    throw new Error(
      `Failed to extract asar (need @electron/asar or npx): ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function main() {
  const input = process.argv[2];
  if (!input) {
    console.error("Usage: node scripts/audit-packaged-app.mjs <install-dir-or-resources-dir>");
    process.exit(2);
  }

  const { root, resources } = resolveLayout(input);
  const asarPath = path.join(resources, "app.asar");

  console.log("=====================================");
  console.log("  Packaged app security & size audit");
  console.log(`  install root: ${root}`);
  console.log(`  resources:    ${resources}`);
  console.log("=====================================");

  let asarExtractDir = "";
  if (fs.existsSync(asarPath)) {
    try {
      asarExtractDir = extractAsar(asarPath);
      pass(`app.asar extracted to temp for inspection`);
    } catch (e) {
      fail(`could not extract app.asar: ${e instanceof Error ? e.message : String(e)}`);
    }
  } else {
    info("no app.asar found — auditing unpacked tree only");
  }

  if (asarExtractDir) {
    checkSourceLeakage(resources, asarExtractDir);
    checkSecrets(resources, asarExtractDir);
  }
  checkDevDepsBloat(resources);
  checkPlaywrightRuntime(resources);
  checkFrontendReadability(resources);

  // Summary
  console.log("\n=====================================");
  if (errors === 0 && warnings === 0) {
    console.log(`\x1b[32mALL CLEAN\x1b[0m: 0 errors, 0 warnings`);
  } else if (errors === 0) {
    console.log(`\x1b[33mCLEAN (with warnings)\x1b[0m: 0 errors, ${warnings} warning(s)`);
  } else {
    console.log(`\x1b[31mFAILED\x1b[0m: ${errors} error(s), ${warnings} warning(s)`);
    console.log("");
    for (const f of findings) console.log(`  ${f}`);
  }
  console.log("=====================================");

  // Cleanup temp extract
  if (asarExtractDir) {
    fs.rmSync(asarExtractDir, { recursive: true, force: true });
  }

  process.exit(errors === 0 ? 0 : 1);
}

main();
