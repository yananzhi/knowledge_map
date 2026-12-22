/**
 * Startup / shutdown wiring for the concurrency runtime.
 *
 * Both backend entry points (server `index.ts` and Electron-forked
 * `server-main.ts`) must complete: acquire data-root ownership -> verify
 * internal format -> load isolation -> recover journals, BEFORE seeding and
 * maintenance. Graph validation follows the business-data upgrades.
 */
import { CURRENT_DATA_VERSION, SUPPORTED_DATA_VERSIONS } from "@knowledge-world/shared";
import fse from "fs-extra";
import path from "node:path";
import { listDataScopes } from "../knowledge-maps/paths.js";
import { logInfo, logWarn } from "../logger.js";
import {
  acquireDataRootOwnership,
  type OwnershipHandle,
} from "./process-ownership.js";
import { ensureConcurrencyFormat, resolveInternalPaths, toDataRelative, type InternalPaths } from "./internal-paths.js";
import { recoverConcurrencyState, type RecoverySummary } from "./recovery.js";
import { normalizeAllMaps, type NormalizationOutcome } from "./disk-normalizer.js";
import { retireLegacyNormalizationIsolation } from "./isolation.js";
import { isDomainConcurrencyEnabled, setStartupCompatibility } from "./mode.js";
import { isMapIsolated } from "./runtime-state.js";
import { resolveDataRoot, resolvePhysicalPath, toScopeKey } from "./scope-key.js";

export interface ConcurrencyRuntime {
  readonly dataRoot: string;
  readonly key: string;
  readonly paths: InternalPaths;
  readonly handle: OwnershipHandle;
  readonly recovery: RecoverySummary;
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
      const recovered = await recoverConcurrencyState(dataRoot);
      const cleared = new Set<string>();
      let upgradePending = false;
      for (const scope of await listDataScopes(dataRoot)) {
        const mapDir = path.join(scope.dataDir, scope.dirKey);
        const version = await installedDataVersion(mapDir);
        if (isMapIsolated(mapDir) && SUPPORTED_DATA_VERSIONS.some(supported => supported === version && supported <= 17)) {
          await retireLegacyNormalizationIsolation(paths, mapDir);
          if (!isMapIsolated(mapDir)) cleared.add(toDataRelative(dataRoot, mapDir));
        }
        if (!isMapIsolated(mapDir) && version !== null && version !== CURRENT_DATA_VERSION) upgradePending = true;
      }
      setStartupCompatibility(key, upgradePending);
      const recovery = { ...recovered, isolatedMaps: recovered.isolatedMaps.filter(map => !cleared.has(map)) };
      const runtime: ConcurrencyRuntime = { dataRoot, key, paths, handle, recovery };
      RUNTIMES.set(key, runtime);
      logInfo("concurrency: runtime started", {
        dataRoot,
        rolledForward: recovery.rolledForward.length,
        rolledBack: recovery.rolledBack.length,
        failed: recovery.failed.length,
        isolatedMaps: recovery.isolatedMaps.length,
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

async function installedDataVersion(mapDir: string): Promise<number | null> {
  try {
    const raw: unknown = await fse.readJson(path.join(mapDir, "map.json"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return 0;
    return "_version" in raw && typeof raw._version === "number" ? raw._version : 1;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    // There is no trustworthy version to validate in domain mode.
    logWarn("concurrency: cannot determine map version", { mapDir });
    return 0;
  }
}

/** Run after the versioned upgrade, before any normal requests or background work. */
export async function completeConcurrencyStartup(dataDir: string): Promise<readonly NormalizationOutcome[]> {
  const runtime = getConcurrencyRuntime(dataDir);
  if (!runtime) return [];
  const legacyMaps: string[] = [];
  for (const scope of await listDataScopes(runtime.dataRoot)) {
    const mapDir = path.join(scope.dataDir, scope.dirKey);
    if (isMapIsolated(mapDir)) continue;
    const version = await installedDataVersion(mapDir);
    if (version !== null && version !== CURRENT_DATA_VERSION) legacyMaps.push(mapDir);
  }
  setStartupCompatibility(runtime.key, legacyMaps.length > 0);
  if (legacyMaps.length > 0) {
    logWarn("concurrency: using compatibility mode because map upgrade is incomplete", { maps: legacyMaps });
  }
  if (!isDomainConcurrencyEnabled()) return [];
  let outcomes: NormalizationOutcome[];
  try {
    outcomes = await normalizeAllMaps(runtime.dataRoot);
  } catch (err) {
    setStartupCompatibility(runtime.key, true);
    throw err;
  }
  logInfo("concurrency: startup disk normalization finished", {
    normalizedMaps: outcomes.filter(outcome => outcome.committed).length,
    normalizationBlocked: outcomes.filter(outcome => outcome.status === "blocked").length,
  });
  return outcomes;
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
    setStartupCompatibility(key, false);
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
