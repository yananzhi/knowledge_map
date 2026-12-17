/**
 * esbuild bundle script — produces a single minified file for production use.
 *
 * Output: dist-bundle/backend.js (minified, optionally obfuscated, no source map)
 * Entry:  src/server-main.ts (Electron fork entry point)
 *
 * Usage:  npm run build:bundle
 *         OBFUSCATE_LEVEL=none|light|medium|heavy npm run build:bundle
 *
 * This script is for production/Electron packaging only.
 * Development and testing continue using tsc-compiled dist/ output.
 *
 * Obfuscation levels (javascript-obfuscator, applied AFTER esbuild):
 *   none   — esbuild minify only (baseline, no obfuscation) — debug only
 *   light  — identifier rename + light string extraction (+15~30% size) — debug
 *   medium — base64 string array + simple dead code injection (+50~150% size)
 *   heavy  — RC4 string encoding + control-flow flattening + dead code (+300%+ size)
 *            DEFAULT. Verified runnable on Windows Electron 2026-07-07.
 *
 * Override the default with `OBFUSCATE_LEVEL=none|light|medium` when debugging
 * (e.g. to read a clean stack trace — obfuscated stacks are all _0x1a2b3c).
 *
 * The createRequire banner is intentionally OMITTED from esbuild and prepended
 * AFTER obfuscation. It is a top-level ESM import that the obfuscator must not
 * move into a function body or rename — stripping it pre-obfuscation and
 * prepending it post-obfuscation keeps all 4 levels on the same pipeline and
 * guarantees the import semantics are untouched.
 *
 * See docs/打包与发布/backend-bundle-obfuscation-plan.md for the full design.
 */

import esbuild from "esbuild";
import fse from "fs-extra";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ObfuscatorOptions } from "javascript-obfuscator";
import { getGitBuildInfo } from "./git-info.js";

// javascript-obfuscator ships as CJS and attaches `obfuscate` dynamically, so
// cjs-module-lexer cannot detect it as a named export — ESM `import { obfuscate }`
// fails at runtime. createRequire grabs the real CJS module; the type comes from
// the package's .d.ts via a `typeof import()` (erased at compile time, no runtime
// module load).
const require = createRequire(import.meta.url);
const obfuscator: typeof import("javascript-obfuscator") = require("javascript-obfuscator");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");

const OUTDIR = path.join(projectRoot, "dist-bundle");
const OUTFILE = path.join(OUTDIR, "backend.js");

// createRequire banner — top-level ESM import for CJS interop. Kept out of the
// esbuild config so the obfuscator never sees it; prepended after obfuscation.
const BANNER_JS =
  'import{createRequire}from"module";const require=createRequire(import.meta.url);';

// ---------------------------------------------------------------------------
// Obfuscation level config
// ---------------------------------------------------------------------------

type ObfuscateLevel = "none" | "light" | "medium" | "heavy";

const VALID_LEVELS: readonly ObfuscateLevel[] = [
  "none",
  "light",
  "medium",
  "heavy",
];

function resolveLevel(): ObfuscateLevel {
  const raw = process.env.OBFUSCATE_LEVEL ?? "heavy";
  if (!VALID_LEVELS.includes(raw as ObfuscateLevel)) {
    throw new Error(
      `[build-bundle] Invalid OBFUSCATE_LEVEL="${raw}". Valid: ${VALID_LEVELS.join(", ")}`,
    );
  }
  return raw as ObfuscateLevel;
}

const OBFUSCATE_LEVEL = resolveLevel();

// Common options shared by all obfuscated levels — safety constraints:
//   - renameGlobals: false        — ESM top-level bindings cannot be renamed
//   - transformObjectKeys: false  — would rewrite schema field names (data_version, node_id, ...)
//   - selfDefending: false        — conflicts with Electron V8 inspector / DevTools (see plan §8)
//   - debugProtection: false      — same conflict risk
//   - target: "browser"           — most compatible ESM output; verified on Node 20.19.1
const COMMON_OPTS: ObfuscatorOptions = {
  compact: true,
  target: "browser",
  identifierNamesGenerator: "hexadecimal",
  renameGlobals: false,
  transformObjectKeys: false,
  selfDefending: false,
  debugProtection: false,
  stringArrayThreshold: 0.75,
  stringArrayWrappersCount: 2,
  stringArrayWrappersChainedCalls: true,
  stringArrayWrappersParametersMaxCount: 4,
  stringArrayWrappersType: "function",
};

const LEVEL_OPTS: Record<Exclude<ObfuscateLevel, "none">, ObfuscatorOptions> = {
  // light — identifier rename + light string extraction. No encoding, no flattening.
  light: {
    ...COMMON_OPTS,
    stringArray: true,
    stringArrayEncoding: ["none"],
    stringArrayThreshold: 0.3,
    stringArrayWrappersCount: 1,
    stringArrayWrappersChainedCalls: false,
    controlFlowFlattening: false,
    deadCodeInjection: false,
  },
  // medium — base64 string array + simple dead code injection.
  medium: {
    ...COMMON_OPTS,
    stringArray: true,
    stringArrayEncoding: ["base64"],
    controlFlowFlattening: false,
    deadCodeInjection: true,
    deadCodeInjectionThreshold: 0.2,
  },
  // heavy — RC4 string encoding + control-flow flattening + dead code (变态模式).
  //
  // Obfuscator 5.4.3 bug: rc4 + controlFlowFlattening + deadCodeInjection ALL
  // enabled together can produce a syntactically INVALID bundle when the input
  // contains tagged template literals (esbuild inlines a JSON parser that uses
  // them). The bug is NON-DETERMINISTIC — the obfuscator's internal RNG picks
  // which functions to flatten / which dead branches to inject each call, and
  // only some rolls hit the tagged-template code path. `controlFlowFlattening-
  // Threshold: 0.1` lowers the failure rate (fewer functions flattened →
  // fewer chances to hit the bad path) but does NOT eliminate it; on the Mac
  // esbuild bundle ~10-20% of single attempts still fail `node --check`.
  //
  // We keep all three protections on (heavy semantics intact) and handle the
  // residual failures with a retry loop in Step 2 — re-roll the RNG until the
  // output passes `node --check` (verified 100% coverage across 20 builds with
  // 3 attempts). Do NOT raise this threshold past 0.1 expecting "safe": it is
  // probabilistic, not a hard cutoff. To debug with a clean stack trace, set
  // OBFUSCATE_LEVEL=none|light|medium instead.
  heavy: {
    ...COMMON_OPTS,
    stringArray: true,
    stringArrayEncoding: ["rc4"],
    controlFlowFlattening: true,
    controlFlowFlatteningThreshold: 0.1,
    deadCodeInjection: true,
    deadCodeInjectionThreshold: 0.2,
  },
};

// ---------------------------------------------------------------------------
// Step 1: esbuild bundle (banner omitted — prepended after obfuscation)
// ---------------------------------------------------------------------------

// Collect git/build info at build time. esbuild `define` replaces these
// identifiers with string literals in the bundle, so the runtime pays zero
// cost and needs no file IO. See src/build-info.ts for the consumer.
const buildInfo = getGitBuildInfo(import.meta.url);
console.log(
  `[build-bundle] build info: version=${buildInfo.version} commit=${buildInfo.commitShort} time=${buildInfo.buildTime}`,
);

await esbuild.build({
  entryPoints: [path.join(projectRoot, "src/server-main.ts")],
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  outfile: OUTFILE,
  minify: true,
  sourcemap: false,
  // Inject build-time constants as compile-time literals. Consumed by
  // src/build-info.ts (BUILD_INFO). define runs before obfuscation, so the
  // obfuscator only ever sees plain string literals — no interaction with
  // string-array encoding.
  define: {
    __BUILD_COMMIT__: JSON.stringify(buildInfo.commit),
    __BUILD_VERSION__: JSON.stringify(buildInfo.version),
    __BUILD_TIME__: JSON.stringify(buildInfo.buildTime),
  },
  // Drop all console.* calls — backend uses pino (Fastify logger), not console.
  // This removes console.log/warn/error strings from the static bundle,
  // reducing the amount of searchable Chinese text in the output.
  drop: ["console"],
  // All runtime dependencies are pure JS (no native addons), so we inline them.
  // Dev-only dependencies that are lazily imported must be marked external:
  // - playwright / playwright-core: lazy-loaded browser runtime. They are NOT
  //   inlined (the package contains browser metadata + CLI), but they ARE shipped
  //   in resources/node_modules so the packaged backend can resolve them.
  external: ["playwright", "playwright-core"],
  // Banner intentionally omitted — see BANNER_JS comment above. It is prepended
  // after obfuscation so the obfuscator never touches the top-level ESM import.
  logLevel: "info",
});

// ---------------------------------------------------------------------------
// Step 2: Obfuscate (if level !== none) with retry, then prepend banner
// ---------------------------------------------------------------------------
//
// Retry rationale: javascript-obfuscator 5.4.3's heavy preset (rc4 +
// controlFlowFlattening + deadCodeInjection all on) has a NON-DETERMINISTIC
// bug. The obfuscator uses an internal RNG to pick which functions to flatten
// and which dead-code branches to inject. Most rolls produce valid output,
// but a small fraction (~10-20% on the Mac/esbuild bundle) hit a tagged
// template literal that esbuild inlines (a JSON parser) and emit a
// syntactically invalid bundle (`${...}` interpolation lands in an illegal
// position). This is probabilistic, not deterministic — the same source +
// same opts can pass on one roll and fail on the next.
//
// `controlFlowFlatteningThreshold: 0.1` (set in LEVEL_OPTS.heavy) lowers the
// failure rate but does NOT eliminate it. So we retry: re-roll the obfuscator
// RNG until `node --check` passes, up to MAX_OBFUSCATE_ATTEMPTS times. Across
// 20 builds, retry-3 covered 100% of failures. If all attempts fail we abort
// — a broken bundle must never reach electron-builder.
const MAX_OBFUSCATE_ATTEMPTS = 3;

function checkSyntax(file: string): boolean {
  const r = spawnSync("node", ["--check", file], { encoding: "utf8" });
  return r.status === 0;
}

if (OBFUSCATE_LEVEL === "none") {
  // No obfuscation — just prepend the banner to the esbuild output.
  const source = await fse.readFile(OUTFILE, "utf8");
  await fse.writeFile(OUTFILE, BANNER_JS + source);
  console.log("[build-bundle] Obfuscation: none (esbuild minify only)");
} else {
  const t0 = Date.now();
  const source = await fse.readFile(OUTFILE, "utf8");
  const opts = LEVEL_OPTS[OBFUSCATE_LEVEL];
  // Retry loop: obfuscate -> write -> node --check. Re-roll on syntax failure.
  // The obfuscator is a pure function of (source, opts, internal-RNG-state);
  // each call re-rolls the RNG, so a failed attempt is not a "retry of the
  // same bad output" but a fresh obfuscation pass.
  let obfuscatedCode: string | null = null;
  for (let attempt = 1; attempt <= MAX_OBFUSCATE_ATTEMPTS; attempt++) {
    const result = obfuscator.obfuscate(source, opts);
    const code = BANNER_JS + result.getObfuscatedCode();
    await fse.writeFile(OUTFILE, code);
    if (checkSyntax(OUTFILE)) {
      obfuscatedCode = code;
      if (attempt > 1) {
        console.log(
          `[build-bundle] Obfuscation: ${OBFUSCATE_LEVEL} passed on attempt ${attempt}/${MAX_OBFUSCATE_ATTEMPTS} (prior attempt(s) hit the obfuscator 5.4.3 tagged-template bug)`,
        );
      }
      break;
    }
    console.warn(
      `[build-bundle] Obfuscation attempt ${attempt}/${MAX_OBFUSCATE_ATTEMPTS} failed syntax check (obfuscator 5.4.3 non-deterministic bug); retrying...`,
    );
  }
  if (obfuscatedCode === null) {
    console.error(
      `[build-bundle] Obfuscation FAILED after ${MAX_OBFUSCATE_ATTEMPTS} attempts. ` +
        `Lower OBFUSCATE_LEVEL (e.g. =medium) or set controlFlowFlatteningThreshold lower. ` +
        `See the bug note in LEVEL_OPTS.heavy.`,
    );
    process.exit(1);
  }
  const dur = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`[build-bundle] Obfuscation: ${OBFUSCATE_LEVEL} (${dur}s)`);
}

// ---------------------------------------------------------------------------
// Step 3: Copy companion files that are loaded at runtime
// ---------------------------------------------------------------------------

// check-unrendered-latex.js is loaded by validate-html.ts via page.addScriptTag
// using __dirname-relative path. After bundling, __dirname points to dist-bundle/,
// so we copy the file there. NOT obfuscated — Electron renderer sandbox loads it.
const latexCheckSrc = path.join(
  projectRoot,
  "src/agents/check-unrendered-latex.js",
);
const latexCheckDst = path.join(OUTDIR, "check-unrendered-latex.js");
await fse.copy(latexCheckSrc, latexCheckDst);

// guard.config.ini is read at runtime by guard-config.ts.
// NOT obfuscated (INI plaintext — obfuscator does not process it).
// Note: the packaged build does NOT ship this file (electron-builder.yml
// extraResources filter lists only backend.js + check-unrendered-latex.js);
// guard-config.ts falls back to inlined DEFAULTS in packaged mode. Dev/tsc
// still read the INI.
const guardConfigSrc = path.join(projectRoot, "guard.config.ini");
const guardConfigDst = path.join(OUTDIR, "guard.config.ini");
await fse.copy(guardConfigSrc, guardConfigDst);

// ---------------------------------------------------------------------------
// Step 4: Verify output (syntax + size + plaintext leak check)
// ---------------------------------------------------------------------------

// Final syntax check — belt-and-suspenders. Step 2's retry loop already
// validated the obfuscated output; this re-checks the file on disk after the
// companion copies (which do not touch backend.js, so it must still pass).
// If it ever fails here, something wrote to OUTFILE between Step 2 and now.
if (!checkSyntax(OUTFILE)) {
  console.error(
    "[build-bundle] Final syntax check FAILED — OUTFILE changed after Step 2",
  );
  process.exit(1);
}
console.log("[build-bundle] Syntax check: OK");

const stat = await fse.stat(OUTFILE);
const sizeMB = (stat.size / 1024 / 1024).toFixed(2);
console.log(`[build-bundle] Output: ${OUTFILE} (${sizeMB} MB)`);

// Plaintext leak check — printed for ALL levels so they can be compared.
//
// Two complementary metrics:
//   1. `\uXXXX` escapes — esbuild's default charset='ascii' escapes non-ASCII
//      (Chinese prompt strings) into `\uXXXX`. These are human-reversible and
//      grep-able, so they remain a leak surface. High at `none` (esbuild only).
//   2. CJK plaintext chars — javascript-obfuscator's stringArray DECODES those
//      escapes back to raw UTF-8 Chinese when storing them in the array. So at
//      `light` (stringArrayEncoding:"none") the Chinese reappears as plaintext
//      CJK. At medium/heavy the string array is base64/rc4-encoded, so both
//      metrics drop to ~0.
//
// Expected pattern across levels:
//   none:   \u high, CJK low   (esbuild ascii-escaped)
//   light:  \u low,  CJK high  (string array decoded to plaintext)
//   medium: \u low,  CJK low   (base64-encoded array)
//   heavy:  \u low,  CJK low   (rc4-encoded array)
const finalSource = await fse.readFile(OUTFILE, "utf8");
const unicodeEscapes = (finalSource.match(/\\u[0-9a-fA-F]{4}/g) || []).length;
const cjkChars = (finalSource.match(/[一-鿿]/g) || []).length;
console.log(
  `[build-bundle] Leak metrics — \\uXXXX escapes: ${unicodeEscapes}, CJK plaintext chars: ${cjkChars}`,
);

console.log(
  "[build-bundle] Companion: check-unrendered-latex.js, guard.config.ini",
);
console.log("[build-bundle] Done.");
