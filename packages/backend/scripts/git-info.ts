/**
 * Build-time git/build info collector — runs in build-bundle scripts only.
 *
 * Produces the values that esbuild `define` injects as compile-time literals
 * into the bundle. Never imported at runtime; the bundle carries the resolved
 * string literals instead.
 *
 * All git access is best-effort: a non-git checkout or CI shallow clone yields
 * "unknown" rather than failing the build. A build without git should still
 * produce a runnable bundle — the "about" panel just shows "unknown".
 */

import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

export interface BuildInfo {
  /** Full 40-char git commit hash, or "unknown" */
  commit: string;
  /** Short commit hash (first 12), or "unknown" */
  commitShort: string;
  /** Version from the package's own package.json */
  version: string;
  /** ISO-8601 build timestamp (UTC) */
  buildTime: string;
}

function runGitFromDir(args: string[], cwd: string): string | null {
  const result = spawnSync("git", args, { encoding: "utf-8", cwd });
  if (result.status !== 0) return null;
  const out = (result.stdout ?? "").trim();
  return out.length > 0 ? out : null;
}

/**
 * Collect build info for the package whose directory contains `import.meta.url`.
 *
 * @param importMetaUrl — pass `import.meta.url` from the calling build-bundle.ts
 *   so this resolves the package root relative to the script file, not CWD.
 */
export function getGitBuildInfo(importMetaUrl: string): BuildInfo {
  const scriptDir = path.dirname(fileURLToPath(importMetaUrl));
  const packageRoot = path.resolve(scriptDir, "..");

  // Run git from the package root so it finds the repo .git even in a workspace.
  const full = runGitFromDir(["rev-parse", "HEAD"], packageRoot);
  const short = runGitFromDir(["rev-parse", "--short=12", "HEAD"], packageRoot);

  let version = "unknown";
  try {
    const pkg = require(path.join(packageRoot, "package.json")) as { version?: string };
    if (typeof pkg.version === "string" && pkg.version.length > 0) {
      version = pkg.version;
    }
  } catch {
    // package.json unreadable — leave "unknown"
  }

  // Build time is "when this script ran", not the commit time — it answers
  // "when was this bundle produced?".
  const buildTime = new Date().toISOString();

  return {
    commit: full ?? "unknown",
    commitShort: short ?? "unknown",
    version,
    buildTime,
  };
}
