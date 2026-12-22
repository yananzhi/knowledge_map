/**
 * Persistent isolation markers (design §4.2). When a decided transaction
 * cannot be completed (third state, repeated I/O failure, missing payload),
 * every affected map is isolated before locks are released. Isolated maps
 * reject reads/writes until an operator resolves them; unrelated maps keep
 * working. Unknown/corrupt markers block startup because scope is unknowable.
 */
import fse from "fs-extra";
import path from "node:path";
import { RecoveryUnresolvedError } from "./errors.js";
import { sha256Hex } from "./journal-model.js";
import { writeJsonAtomic } from "./fs-atomic.js";
import type { InternalPaths } from "./internal-paths.js";
import { toDataRelative, resolveDataRelative } from "./internal-paths.js";
import { toScopeKey } from "./scope-key.js";
import {
  clearMapIsolation,
  getMapIsolation,
  markMapIsolated,
  snapshotMapRuntimeStates,
  type IsolationRecord,
} from "./runtime-state.js";

export const ISOLATION_FORMAT_VERSION = 1;

export interface IsolationMarkerFile {
  readonly version: 1;
  readonly map: string;
  readonly mapKey: string;
  readonly txId: string;
  readonly reason: string;
  readonly at: string;
}

function isNormalizerRecord(record: IsolationRecord | null): boolean {
  return record?.txId === "normalizer" && record.reason.startsWith("disk normalization blocked: ");
}

/** Old validation flags can be retired before migrating an old map. Transaction flags take precedence. */
export async function retireLegacyNormalizationIsolation(paths: InternalPaths, mapDir: string): Promise<void> {
  if (!isNormalizerRecord(getMapIsolation(mapDir))) return;
  const mapKey = toScopeKey(mapDir);
  for (const entry of await fse.readdir(paths.isolatedRoot, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const file = path.join(paths.isolatedRoot, entry.name);
    const marker: IsolationMarkerFile = await fse.readJson(file);
    if (isNormalizerRecord(marker) && toScopeKey(resolveDataRelative(paths.dataRoot, marker.map)) === mapKey) {
      await fse.unlink(file);
    }
  }
  clearMapIsolation(mapDir);
}

function markerPath(paths: InternalPaths, mapDir: string): string {
  const key = toScopeKey(mapDir);
  return path.join(paths.isolatedRoot, `${sha256Hex(key).slice(0, 24)}.json`);
}

export async function persistMapIsolation(
  paths: InternalPaths,
  mapDir: string,
  record: IsolationRecord,
): Promise<void> {
  markMapIsolated(mapDir, record);
  const rel = toDataRelative(paths.dataRoot, mapDir);
  const marker: IsolationMarkerFile = {
    version: ISOLATION_FORMAT_VERSION,
    map: rel,
    mapKey: toScopeKey(mapDir),
    txId: record.txId,
    reason: record.reason,
    at: record.at,
  };
  await writeJsonAtomic(markerPath(paths, mapDir), marker);
}

export async function isolateMapsForTx(
  paths: InternalPaths,
  mapDirs: readonly string[],
  txId: string,
  reason: string,
): Promise<void> {
  const at = new Date().toISOString();
  for (const mapDir of mapDirs) {
    try {
      await persistMapIsolation(paths, mapDir, { txId, reason, at });
    } catch {
      // Runtime isolation still blocks this process; marker persistence failure is logged by caller.
      markMapIsolated(mapDir, { txId, reason, at });
    }
  }
}

export async function loadPersistedIsolation(paths: InternalPaths): Promise<IsolationMarkerFile[]> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fse.readdir(paths.isolatedRoot, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return [];
    throw new RecoveryUnresolvedError(
      `concurrency: cannot read isolation directory ${paths.isolatedRoot}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  const markers: IsolationMarkerFile[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) {
      if (entry.name === ".tmp" || entry.name.startsWith(".")) continue;
      throw new RecoveryUnresolvedError(`concurrency: unknown entry in isolation dir: ${entry.name}`);
    }
    const file = path.join(paths.isolatedRoot, entry.name);
    let raw: unknown;
    try {
      raw = JSON.parse(await fse.readFile(file, "utf-8")) as unknown;
    } catch (err) {
      throw new RecoveryUnresolvedError(
        `concurrency: corrupt isolation marker ${entry.name}: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    if (typeof raw !== "object" || raw === null) {
      throw new RecoveryUnresolvedError(`concurrency: isolation marker ${entry.name} is not an object`);
    }
    const rec = raw as Partial<IsolationMarkerFile>;
    if (
      rec.version !== ISOLATION_FORMAT_VERSION ||
      typeof rec.map !== "string" ||
      typeof rec.txId !== "string" ||
      typeof rec.reason !== "string" ||
      typeof rec.at !== "string"
    ) {
      throw new RecoveryUnresolvedError(`concurrency: isolation marker ${entry.name} has invalid shape`);
    }
    if (path.resolve(rec.map) === path.resolve(paths.dataRoot)) {
      throw new RecoveryUnresolvedError(`concurrency: isolation marker ${entry.name} targets the data root`);
    }
    let mapAbs: string;
    try {
      mapAbs = resolveDataRelative(paths.dataRoot, rec.map);
    } catch (err) {
      throw new RecoveryUnresolvedError(`concurrency: isolation marker ${entry.name} has illegal map path`, {
        cause: err,
      });
    }
    const record = { txId: rec.txId, reason: rec.reason, at: rec.at };
    const existing = getMapIsolation(mapAbs);
    if (!existing || isNormalizerRecord(existing) || !isNormalizerRecord(record)) {
      markMapIsolated(mapAbs, record);
    }
    markers.push(rec as IsolationMarkerFile);
  }
  return markers;
}

export function listRuntimeIsolatedMaps(): Array<{ mapDir: string; record: IsolationRecord }> {
  const out: Array<{ mapDir: string; record: IsolationRecord }> = [];
  for (const state of snapshotMapRuntimeStates()) {
    if (state.isolated) out.push({ mapDir: state.mapDir, record: state.isolated });
  }
  return out;
}
