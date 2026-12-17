/**
 * Runtime accessor for build-time-injected info.
 *
 * Resolution priority:
 *   1. esbuild `define` literals (Electron bundle) — `__BUILD_*__` replaced
 *      at compile time by build-bundle.ts. The bundled build never reads any
 *      file, so import.meta.url's value inside the bundle is irrelevant.
 *   2. `build-info.json` next to this module — written by
 *      scripts/write-build-info.ts during release_script/build_release.sh.
 *      Lets the web (server-mode) deployment show real commit/version/build
 *      time even though it runs via `npx tsx` without esbuild.
 *   3. Runtime git probe — for local dev/test where no build-info.json exists
 *      but a .git is reachable. Commit via `git rev-parse`, version from this
 *      package's package.json, buildTime = process start.
 *   4. "unknown" — git unavailable (shallow clone without .git, etc.).
 *
 * Exposed via GET /api/commit-id (build-info-routes.ts) and surfaced in the
 * frontend "关于" panel.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

declare const __BUILD_COMMIT__: string | undefined;
declare const __BUILD_VERSION__: string | undefined;
declare const __BUILD_TIME__: string | undefined;

export interface BuildInfoResponse {
  /** Full git commit hash (or "unknown") */
  commit: string;
  /** Package version (or "unknown") */
  version: string;
  /** ISO-8601 build timestamp (or "unknown") */
  buildTime: string;
}

/** Shape written by scripts/write-build-info.ts (subset: ignores commitShort). */
interface BuildInfoFile {
  commit: string;
  version: string;
  buildTime: string;
}

function resolveDefine(getter: () => string | undefined): string | null {
  try {
    const v = getter();
    return typeof v === "string" && v.length > 0 ? v : null;
  } catch {
    // ReferenceError when the global is not defined (dev/test via tsx, no
    // esbuild define). Falls through to file/git fallbacks below.
    return null;
  }
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INFO_FILE = path.join(__dirname, "build-info.json");
const PACKAGE_ROOT = path.resolve(__dirname, "..");

/** Read build-info.json written at release-build time. null if absent/invalid. */
function readInfoFile(): BuildInfoFile | null {
  try {
    const raw = fs.readFileSync(INFO_FILE, "utf8");
    const parsed = JSON.parse(raw) as Partial<BuildInfoFile>;
    if (
      typeof parsed.commit === "string" &&
      typeof parsed.version === "string" &&
      typeof parsed.buildTime === "string"
    ) {
      return { commit: parsed.commit, version: parsed.version, buildTime: parsed.buildTime };
    }
    return null;
  } catch {
    // File missing (local dev) or unreadable — fall through to git probe.
    return null;
  }
}

/** Probe git + package.json at runtime. Best-effort; returns "unknown" on failure. */
function probeRuntime(): BuildInfoFile {
  let commit = "unknown";
  try {
    const r = spawnSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf-8",
      cwd: PACKAGE_ROOT,
    });
    if (r.status === 0) {
      const out = (r.stdout ?? "").trim();
      if (out.length > 0) commit = out;
    }
  } catch {
    // git not installed / not a git checkout — leave "unknown"
  }

  let version = "unknown";
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8"),
    ) as { version?: string };
    if (typeof pkg.version === "string" && pkg.version.length > 0) version = pkg.version;
  } catch {
    // package.json unreadable — leave "unknown"
  }

  // Dev fallback: process start time. (Release build path uses the file,
  // whose buildTime is the build moment; this branch only fires in local dev.)
  const buildTime = new Date().toISOString();

  return { commit, version, buildTime };
}

function resolveBuildInfo(): BuildInfoResponse {
  // 1. esbuild define (Electron bundle)
  const commit = resolveDefine(() => __BUILD_COMMIT__);
  const version = resolveDefine(() => __BUILD_VERSION__);
  const buildTime = resolveDefine(() => __BUILD_TIME__);
  if (commit !== null && version !== null && buildTime !== null) {
    return { commit, version, buildTime };
  }

  // 2. build-info.json (web release build)
  const fromFile = readInfoFile();
  if (fromFile) return fromFile;

  // 3. runtime git probe (local dev) → 4. "unknown" on failure
  return probeRuntime();
}

/**
 * Frozen build info for this bundle. Stable for the process lifetime.
 *
 * In bundled builds esbuild `define` has already replaced the identifiers
 * with string literals, so resolveBuildInfo returns at priority 1. In the
 * web deployment (tsx) the file or git probe supplies the values.
 */
export const BUILD_INFO: Readonly<BuildInfoResponse> = Object.freeze(resolveBuildInfo());
