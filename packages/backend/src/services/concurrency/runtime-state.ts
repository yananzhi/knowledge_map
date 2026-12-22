/**
 * Shared per-physical-map runtime state (design §3.2/§3.3).
 *
 * All MapService instances, route mappings and background writers share this
 * registry via the canonical physical map directory key:
 *   - content revision (integer, process-local)
 *   - publication counters and epochs: begin/end of every visible publish
 *   - map incarnation and per-node incidences (for observation token checks)
 *   - isolation marker
 *
 * Directory lifetime: when the physical directory is deleted and recreated
 * (birthtime/inode changes), the state resets like a fresh process would.
 */
import fs from "node:fs";
import { toScopeKey } from "./scope-key.js";

export interface IsolationRecord {
  readonly txId: string;
  readonly reason: string;
  readonly at: string;
}

export interface MapRuntimeState {
  readonly mapKey: string;
  mapDir: string;
  dirIdentity: string;
  revision: number;
  writeEpoch: number;
  publishActive: number;
  incarnation: number;
  readonly nodeIncarnations: Map<string, number>;
  isolated: IsolationRecord | null;
}

const MAP_STATES = new Map<string, MapRuntimeState>();

function directoryIdentity(mapDir: string): string {
  try {
    const st = fs.statSync(mapDir, { throwIfNoEntry: false });
    if (!st || !st.isDirectory()) return "";
    return `${st.birthtimeMs}|${st.ino}|${st.dev}`;
  } catch {
    return "";
  }
}

function freshState(mapDir: string, key: string): MapRuntimeState {
  return {
    mapKey: key,
    mapDir,
    dirIdentity: directoryIdentity(mapDir),
    revision: 0,
    writeEpoch: 0,
    publishActive: 0,
    incarnation: 0,
    nodeIncarnations: new Map(),
    isolated: null,
  };
}

export function getMapRuntime(mapDir: string): MapRuntimeState {
  const key = toScopeKey(mapDir);
  let state = MAP_STATES.get(key);
  if (!state) {
    state = freshState(mapDir, key);
    MAP_STATES.set(key, state);
    return state;
  }
  state.mapDir = mapDir;
  const current = directoryIdentity(mapDir);
  // "" means the directory does not currently exist; keep state while it is
  // absent so a map created for the first time on an existing revision still
  // shares the same counter, and reset only on identity replacement.
  if (current !== "" && state.dirIdentity !== "" && current !== state.dirIdentity) {
    const isolated = state.isolated;
    const replacement = freshState(mapDir, key);
    replacement.incarnation = state.incarnation + 1;
    replacement.isolated = isolated;
    state = replacement;
    MAP_STATES.set(key, state);
  } else if (state.dirIdentity === "" && current !== "") {
    state.dirIdentity = current;
  }
  return state;
}

/** Test/diagnostic access: drop all runtime state for one map. */
export function resetMapRuntimeState(mapDir: string): void {
  MAP_STATES.delete(toScopeKey(mapDir));
}

export function getMapRevision(mapDir: string): number {
  return getMapRuntime(mapDir).revision;
}

export function bumpMapRevision(mapDir: string): number {
  const state = getMapRuntime(mapDir);
  state.revision += 1;
  return state.revision;
}

/** Enter the publication section: must run synchronously before any visible write. */
export function beginMapPublish(mapDir: string): void {
  const state = getMapRuntime(mapDir);
  state.publishActive += 1;
  state.writeEpoch += 1;
}

/** Leave the publication section; bumps writeEpoch always, revision only on commit. */
export function endMapPublish(mapDir: string, committed: boolean): number {
  const state = getMapRuntime(mapDir);
  state.writeEpoch += 1;
  if (state.publishActive > 0) state.publishActive -= 1;
  if (committed) {
    state.revision += 1;
  }
  return state.revision;
}

export interface ReadStateEntry {
  readonly mapKey: string;
  readonly publishActive: number;
  readonly writeEpoch: number;
  readonly isolated: boolean;
}

export function captureReadState(mapDirs: readonly string[]): ReadStateEntry[] {
  return mapDirs.map((mapDir) => {
    const state = getMapRuntime(mapDir);
    return {
      mapKey: state.mapKey,
      publishActive: state.publishActive,
      writeEpoch: state.writeEpoch,
      isolated: state.isolated !== null,
    };
  });
}

/**
 * A protected read is stable only when the state vectors at its start and end
 * are identical, no publisher was active at either boundary, and the map is
 * not isolated.
 */
export function isStableRead(
  start: readonly ReadStateEntry[],
  end: readonly ReadStateEntry[],
): boolean {
  if (start.length !== end.length) return false;
  for (let i = 0; i < start.length; i++) {
    const a = start[i]!;
    const b = end[i]!;
    if (a.mapKey !== b.mapKey) return false;
    if (a.publishActive !== 0 || b.publishActive !== 0) return false;
    if (a.writeEpoch !== b.writeEpoch) return false;
    if (a.isolated || b.isolated) return false;
  }
  return true;
}

export function getMapIncarnation(mapDir: string): number {
  return getMapRuntime(mapDir).incarnation;
}

export function bumpMapIncarnation(mapDir: string): number {
  const state = getMapRuntime(mapDir);
  state.incarnation += 1;
  return state.incarnation;
}

export function getNodeIncarnation(mapDir: string, nodeId: string): number {
  return getMapRuntime(mapDir).nodeIncarnations.get(nodeId) ?? 0;
}

export function bumpNodeIncarnation(mapDir: string, nodeId: string): number {
  const state = getMapRuntime(mapDir);
  const next = (state.nodeIncarnations.get(nodeId) ?? 0) + 1;
  state.nodeIncarnations.set(nodeId, next);
  return next;
}

export function isMapIsolated(mapDir: string): boolean {
  return getMapRuntime(mapDir).isolated !== null;
}

export function getMapIsolation(mapDir: string): IsolationRecord | null {
  return getMapRuntime(mapDir).isolated;
}

export function markMapIsolated(mapDir: string, record: IsolationRecord): void {
  const state = getMapRuntime(mapDir);
  if (!state.isolated) state.isolated = record;
}

export function clearMapIsolation(mapDir: string): void {
  getMapRuntime(mapDir).isolated = null;
}

/** Snapshot of all known map states (debug/debug routes/tests). */
export function snapshotMapRuntimeStates(): MapRuntimeState[] {
  return [...MAP_STATES.values()];
}

/** Test helper: clear the entire registry. */
export function resetAllMapRuntimeStatesForTests(): void {
  MAP_STATES.clear();
}
