/**
 * Generate `src/build-info.json` for the web (server-mode) deployment.
 *
 * The web deployment runs the backend via `npx tsx src/index.ts` (see
 * release_script/start.sh) — it never goes through esbuild, so the
 * `__BUILD_*__` defines that build-bundle.ts injects are absent and
 * BUILD_INFO falls back to this file (see src/build-info.ts, path 2).
 *
 * Output: `src/build-info.json` — same directory as build-info.ts so the
 * runtime can locate it via `fileURLToPath(import.meta.url)` next to the
 * module. Idempotent: each build overwrites.
 *
 * Usage: `node --import tsx packages/backend/scripts/write-build-info.ts`
 *        (invoked by release_script/build_release.sh)
 *
 * Electron packaging does NOT call this — it uses esbuild `define` instead
 * (build-bundle.ts), and the bundled build-info.ts never reads the file.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getGitBuildInfo } from "./git-info.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(__dirname, "..");
const outFile = path.join(packageRoot, "src", "build-info.json");

const buildInfo = getGitBuildInfo(import.meta.url);
await fs.promises.writeFile(outFile, JSON.stringify(buildInfo, null, 2) + "\n", "utf8");
console.log(
  `[write-build-info] wrote ${path.relative(process.cwd(), outFile)} ` +
    `(version=${buildInfo.version} commit=${buildInfo.commitShort} time=${buildInfo.buildTime})`,
);
