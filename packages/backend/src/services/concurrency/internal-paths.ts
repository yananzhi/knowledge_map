/**
 * Paths for internal concurrency state (journal / staging / receipts /
 * isolation). Lives at `<dataRoot>/.kw-concurrency`, excluded from Git,
 * exports, copies, stats and map directory scans.
 */
import fse from "fs-extra";
import path from "node:path";
import { CONCURRENCY_DIR_NAME } from "./process-ownership.js";
import { readJsonIfExists, writeJsonAtomic } from "./fs-atomic.js";
import { RecoveryUnresolvedError } from "./errors.js";
import { resolveDataRoot, resolvePhysicalPath } from "./scope-key.js";

export const CONCURRENCY_FORMAT_VERSION = 1;

export interface InternalPaths {
  readonly dataRoot: string;
  readonly internalRoot: string;
  readonly formatPath: string;
  readonly journalRoot: string;
  readonly stagingRoot: string;
  readonly receiptsRoot: string;
  readonly isolatedRoot: string;
}

export function resolveInternalPaths(dataDirOrRoot: string): InternalPaths {
  const dataRoot = resolveDataRoot(resolvePhysicalPath(dataDirOrRoot));
  const internalRoot = path.join(dataRoot, CONCURRENCY_DIR_NAME);
  return {
    dataRoot,
    internalRoot,
    formatPath: path.join(internalRoot, "format.json"),
    journalRoot: path.join(internalRoot, "journal"),
    stagingRoot: path.join(internalRoot, "staging"),
    receiptsRoot: path.join(internalRoot, "receipts"),
    isolatedRoot: path.join(internalRoot, "isolated"),
  };
}

/**
 * Ensure `<internalRoot>/format.json` exists and matches this version.
 * An unknown/newer format version blocks startup (RecoveryUnresolvedError).
 */
export async function ensureConcurrencyFormat(paths: InternalPaths): Promise<void> {
  await fse.ensureDir(paths.internalRoot);
  let raw: unknown;
  try {
    raw = await readJsonIfExists(paths.formatPath);
  } catch (err) {
    throw new RecoveryUnresolvedError(
      `concurrency: cannot read format.json: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  if (raw === undefined) {
    await writeJsonAtomic(paths.formatPath, { version: CONCURRENCY_FORMAT_VERSION });
    return;
  }
  if (
    typeof raw !== "object" ||
    raw === null ||
    (raw as { version?: unknown }).version !== CONCURRENCY_FORMAT_VERSION
  ) {
    throw new RecoveryUnresolvedError(
      `concurrency: unsupported internal format version in ${paths.formatPath}`,
    );
  }
}

export function journalDirOf(paths: InternalPaths, txId: string): string {
  return path.join(paths.journalRoot, txId);
}

export function stagingDirOf(paths: InternalPaths, txId: string): string {
  return path.join(paths.stagingRoot, txId);
}

/**
 * Convert an absolute path to a POSIX-separated path relative to the data root.
 * Rejects paths outside the root (all transaction targets must be inside it).
 */
export function toDataRelative(dataRoot: string, absPath: string): string {
  const resolved = path.resolve(absPath);
  const rel = path.relative(path.resolve(dataRoot), resolved);
  if (rel === "") return ".";
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`concurrency: path "${absPath}" is outside data root "${dataRoot}"`);
  }
  return rel.split(path.sep).join("/");
}

/** Resolve a POSIX-relative journal path back to an absolute path inside the root. */
export function resolveDataRelative(dataRoot: string, relPath: string): string {
  if (relPath === ".") return path.resolve(dataRoot);
  if (path.isAbsolute(relPath) || relPath.split("/").includes("..") || relPath.includes("\\")) {
    throw new Error(`concurrency: illegal relative path "${relPath}"`);
  }
  const abs = path.resolve(dataRoot, ...relPath.split("/"));
  const check = path.relative(path.resolve(dataRoot), abs);
  if (check.startsWith("..") || path.isAbsolute(check)) {
    throw new Error(`concurrency: relative path "${relPath}" escapes data root`);
  }
  return abs;
}
