/**
 * Canonical physical scope keys + structured lock keys (design §3.1).
 *
 * Two spellings that resolve to the same physical map directory (Windows case,
 * separators, symlinked ancestors, V0/V1 aliases) must map to the same scope
 * key. I/O paths stay in their real on-disk spelling; keys are compared
 * case-insensitively on Windows only.
 */
import fs from "node:fs";
import path from "node:path";
import { KNOWLEDGE_MAPS_DIR } from "@knowledge-world/shared";

export type LockLevel = "catalog" | "legacy" | "gate" | "identity" | "file";

/** Fixed global lock-level order (design §3.1): catalog < legacy < gate < identity < file. */
export const LOCK_LEVEL_ORDER: readonly LockLevel[] = ["catalog", "legacy", "gate", "identity", "file"];

const LEVEL_RANK: Record<LockLevel, number> = {
  catalog: 0,
  legacy: 1,
  gate: 2,
  identity: 3,
  file: 4,
};

export type LockMode = "shared" | "exclusive";

export interface LockKey {
  readonly level: LockLevel;
  readonly scope: string;
  readonly resource: string;
}

export function makeLockKey(level: LockLevel, scope: string, resource: string): LockKey {
  return { level, scope, resource };
}

export function lockKeyId(key: LockKey): string {
  return `${key.level}\u0000${key.scope}\u0000${key.resource}`;
}

export function lockKeyLabel(key: LockKey): string {
  return `${key.level}:${key.scope}:${key.resource}`;
}

/** Deterministic code-unit comparison (never localeCompare). */
export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function compareLockKeys(a: LockKey, b: LockKey): number {
  const rank = LEVEL_RANK[a.level] - LEVEL_RANK[b.level];
  if (rank !== 0) return rank;
  return compareStrings(a.scope, b.scope) || compareStrings(a.resource, b.resource);
}

/**
 * Resolve an absolute physical path, expanding symlinks/junctions of the
 * longest existing ancestor while keeping the not-yet-existing suffix.
 */
export function resolvePhysicalPath(input: string): string {
  let current = path.resolve(input);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync.native(current);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        // EACCES/EPERM: keep lexical resolution; callers validate access separately.
        break;
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      tail.push(path.basename(current));
      current = parent;
    }
  }
  return path.resolve(input);
}

/**
 * Canonical comparison key for a physical path: normalized, and case-folded on
 * Windows where the filesystem treats different spellings as the same entry.
 */
export function toScopeKey(physicalPath: string): string {
  const normalized = path.normalize(path.resolve(physicalPath));
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/** The on-disk map directory for a MapService `(dataDir, dirKey)` pair. */
export function resolveMapDirectory(dataDir: string, dirKey: string): string {
  return resolvePhysicalPath(path.join(dataDir, dirKey));
}

export function mapScopeKey(dataDir: string, dirKey: string): string {
  return toScopeKey(resolveMapDirectory(dataDir, dirKey));
}

/**
 * Data root that owns internal concurrency state (journal/staging/owner).
 *
 * MapService in V1 receives `<dataRoot>/_knowledge-maps/<user>/maps` as its
 * dataDir; internal transactions must live at `<dataRoot>/.kw-concurrency` so
 * every map of the root shares one journal and one ownership lock.
 */
export function resolveDataRoot(dataDir: string): string {
  const resolved = path.resolve(dataDir);
  if (
    path.basename(resolved) === "maps" &&
    path.basename(path.dirname(path.dirname(resolved))) === KNOWLEDGE_MAPS_DIR
  ) {
    return resolvePhysicalPath(path.dirname(path.dirname(path.dirname(resolved))));
  }
  return resolvePhysicalPath(resolved);
}
