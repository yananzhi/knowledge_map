/**
 * esbuild bundle script for Electron main process — produces a single minified CJS file.
 *
 * Output: dist/main.cjs (minified, no source map, no comments)
 * Entry:  src/main.ts
 *
 * Usage:  npm run build:bundle
 *
 * This script is for production/Electron packaging only.
 * Development continues using tsc-compiled dist/ output (npm run build).
 *
 * Why full CJS bundle:
 * - asar packaging requires eliminating all bare specifiers (e.g. @knowledge-world/backend,
 *   @knowledge-world/shared, dotenv) — Node's ESM resolver cannot resolve bare specifiers
 *   from inside an asar archive because it can't walk up the directory tree past the asar boundary.
 * - esbuild `bundle: true` + `format: "cjs"` compiles ALL ESM imports and `await import()`
 *   into `require()` calls, which are fully supported by Electron's asar interception.
 * - CJS `require()` in asar has been rock-solid since Electron 1.x, unlike ESM `import()`
 *   which remains fragile in asar even in Electron 34+.
 * - A single-file CJS bundle eliminates multi-file ESM resolution issues entirely.
 *
 * Why NOT per-file ESM bundle:
 * - Even if each file is bundled individually as ESM, the `import.meta.url` / `__dirname`
 *   path will point inside `app.asar/dist/`, and relative imports between files still
 *   need Node's ESM resolver to walk up directories — which breaks at the asar boundary.
 * - Mixing ESM bundles with CJS preload.js causes interop issues in asar's virtual FS.
 */

import esbuild from "esbuild";
import fse from "fs-extra";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

// Build-time git/build info — inlined here (not imported from the backend
// package) to keep this script free of cross-workspace imports. esbuild `define`
// replaces these as compile-time literals; the main process can log them in
// crash reports / future diagnostics. Currently injected but not consumed by
// main.ts — kept as an extension point. See backend/src/build-info.ts for the
// runtime accessor pattern (the backend bundle is where /api/commit-id lives).
function collectBuildInfo(importMetaUrl: string) {
  const scriptDir = path.dirname(fileURLToPath(importMetaUrl));
  const packageRoot = path.resolve(scriptDir, "..");
  const git = (args: string[]): string | null => {
    const r = spawnSync("git", args, { encoding: "utf-8", cwd: packageRoot });
    if (r.status !== 0) return null;
    const out = (r.stdout ?? "").trim();
    return out.length > 0 ? out : null;
  };
  let version = "unknown";
  try {
    const pkg = require(path.join(packageRoot, "package.json")) as { version?: string };
    if (typeof pkg.version === "string" && pkg.version.length > 0) version = pkg.version;
  } catch { /* leave "unknown" */ }
  return {
    commit: git(["rev-parse", "HEAD"]) ?? "unknown",
    version,
    buildTime: new Date().toISOString(),
  };
}
const buildInfo = collectBuildInfo(import.meta.url);
console.log(
  `[build-bundle] build info: version=${buildInfo.version} commit=${(buildInfo.commit).slice(0, 12)} time=${buildInfo.buildTime}`,
);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
const OUTDIR = path.join(projectRoot, "dist");
const OUTFILE = path.join(OUTDIR, "main.cjs");

// Clean dist/ of tsc artifacts before esbuild writes minified files.
await fse.remove(OUTDIR);

// Build the full main process as a single CJS bundle
await esbuild.build({
  entryPoints: [path.join(projectRoot, "src/main.ts")],
  bundle: true,
  platform: "node",
  target: "node20",
  format: "cjs",
  outfile: OUTFILE,
  minify: true,
  sourcemap: false,
  legalComments: "none",
  // Inject build-time constants as compile-time literals. Not consumed by
  // main.ts yet — extension point for crash logs / diagnostics.
  define: {
    __BUILD_COMMIT__: JSON.stringify(buildInfo.commit),
    __BUILD_VERSION__: JSON.stringify(buildInfo.version),
    __BUILD_TIME__: JSON.stringify(buildInfo.buildTime),
  },
  // `external` packages are NOT inlined into the bundle — they are left as
  // `require("xxx")` and resolved at runtime. Rules for adding entries:
  //   - Only put packages here that resolve at runtime from OUTSIDE the asar
  //     (Node built-ins like "electron", or packages in resources/node_modules
  //     copied via extraResources, or native optional deps like "fsevents").
  //   - NEVER add @knowledge-world/* workspace packages here — they have no
  //     node_modules entry inside the packaged app and cannot be resolved from
  //     asar. They MUST be inlined (i.e. NOT external) so the bundle carries
  //     their code. If you need a workspace package, static-import it and let
  //     bundle:true inline it.
  external: [
    "electron",           // Electron built-in module (provided at runtime)
    "fsevents",           // macOS optional native dependency
    "playwright",         // Shipped runtime: resolved from resources/node_modules
    "playwright-core",    // Shipped runtime: resolved from resources/node_modules
  ],
  // Add a top-level error handler that logs crashes to stderr and a temp file.
  // Uses only require("fs") and require("os") — not require("electron").app —
  // because app may not be initialized when the error occurs.
  banner: {
    js: `process.on("uncaughtException",function(e){console.error("[KW-FATAL]",e.message,e.stack);try{var f=require("fs"),o=require("os"),p=require("path"),l=p.join(o.tmpdir(),"kw-crash.log");f.writeFileSync(l,new Date().toISOString()+" FATAL: "+e.message+"\\n"+e.stack+"\\n")}catch(x){}});process.on("unhandledRejection",function(r){console.error("[KW-REJECTION]",r);try{var f=require("fs"),o=require("os"),p=require("path"),l=p.join(o.tmpdir(),"kw-crash.log");f.appendFileSync(l,new Date().toISOString()+" REJECTION: "+(r&&r.message||r)+"\\n"+(r&&r.stack||"")+"\\n")}catch(x){}});`,
  },
});

// Copy preload.js (CJS, not processed by esbuild)
await fse.copy(
  path.join(projectRoot, "src/preload.js"),
  path.join(OUTDIR, "preload.js"),
);

console.log("[build-bundle] Electron main process -> dist/main.cjs (CJS bundle)");
console.log("[build-bundle] preload.js copied -> dist/preload.js");
