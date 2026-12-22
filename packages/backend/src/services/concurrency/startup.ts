/**
 * Startup / shutdown wiring for the concurrency runtime.
 *
 * Both backend entry points (server `index.ts` and Electron-forked
 * `server-main.ts`) must complete: acquire data-root ownership -> verify
 * internal format -> load isolation -> recover journals, BEFORE seeding,
 * maintenance, serving routes/static pages or resuming background work.
 */
import { logInfo, logWarn } from "../logger.js";
import {
  acquireDataRootOwnership,
  type OwnershipHandle,
} from "./process-ownership.js";
import { ensureConcurrencyFormat, resolveInternalPaths, type InternalPaths } from "./internal-paths.js";
import { recoverConcurrencyState, type RecoverySummary } from "./recovery.js";
import { normalizeAllMaps, type NormalizationOutcome } from "./disk-normalizer.js";
import { isDomainConcurrencyEnabled } from "./mode.js";
import { resolveDataRoot, resolvePhysicalPath, toScopeKey } from "./scope-key.js";

export interface ConcurrencyRuntime {
  readonly dataRoot: string;
  readonly key: string;
  readonly paths: InternalPaths;
  readonly handle: OwnershipHandle;
  readonly recovery: RecoverySummary;
  readonly normalizations: readonly NormalizationOutcome[];
}

const RUNTIMES = new Map<string, ConcurrencyRuntime>();
const STARTING = new Map<string, Promise<ConcurrencyRuntime>>();

export async function startConcurrencyRuntime(dataDir: string): Promise<ConcurrencyRuntime> {
  const dataRoot = resolveDataRoot(resolvePhysicalPath(dataDir));
  const key = toScopeKey(dataRoot);
  const existing = RUNTIMES.get(key);
  if (existing) return existing;
  const inflight = STARTING.get(key);
  if (inflight) return inflight;

  const promise = (async (): Promise<ConcurrencyRuntime> => {
    const paths = resolveInternalPaths(dataRoot);
    const handle = await acquireDataRootOwnership(dataRoot);
    try {
      await ensureConcurrencyFormat(paths);
      const recovery = await recoverConcurrencyState(dataRoot);
      const normalizations = isDomainConcurrencyEnabled() ? await normalizeAllMaps(dataRoot) : [];
      const runtime: ConcurrencyRuntime = { dataRoot, key, paths, handle, recovery, normalizations };
      RUNTIMES.set(key, runtime);
      logInfo("concurrency: runtime started", {
        dataRoot,
        rolledForward: recovery.rolledForward.length,
        rolledBack: recovery.rolledBack.length,
        failed: recovery.failed.length,
        isolatedMaps: recovery.isolatedMaps.length,
        normalizedMaps: normalizations.filter((n) => n.committed).length,
        normalizationBlocked: normalizations.filter((n) => n.status === "blocked").length,
      });
      return runtime;
    } catch (err) {
      await handle.release().catch(() => undefined);
      throw err;
    }
  })();
  STARTING.set(key, promise);
  try {
    return await promise;
  } finally {
    STARTING.delete(key);
  }
}

export function getConcurrencyRuntime(dataDir: string): ConcurrencyRuntime | null {
  const dataRoot = resolveDataRoot(resolvePhysicalPath(dataDir));
  return RUNTIMES.get(toScopeKey(dataRoot)) ?? null;
}

/** Release ownership for one root (tests / back-compat scenarios). */
export async function stopConcurrencyRuntime(dataDir?: string): Promise<void> {
  const keys = dataDir
    ? [toScopeKey(resolveDataRoot(resolvePhysicalPath(dataDir)))]
    : [...RUNTIMES.keys()];
  for (const key of keys) {
    const runtime = RUNTIMES.get(key);
    if (!runtime) continue;
    RUNTIMES.delete(key);
    await runtime.handle.release().catch((err: unknown) => {
      logWarn("concurrency: failed to release data-root ownership", {
        dataRoot: runtime.dataRoot,
        err: err instanceof Error ? err.message : String(err),
      });
    });
  }
}

/** Test helper: release all runtime ownership handles held by this process. */
export async function releaseAllConcurrencyRuntimes(): Promise<void> {
  await stopConcurrencyRuntime();
}
