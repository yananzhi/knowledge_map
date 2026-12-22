/**
 * Independent disk oracle for concurrency tests (design §7, §8 stage 0).
 *
 * Reads raw JSON files and directory listings with node:fs only. It never
 * imports MapService or any production read path, so production normalization
 * cannot hide a disk-invariant violation from the oracle.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";

const NODE_ID_RE = /^[a-z][a-z0-9]*(-[a-z][a-z0-9]*)*$/;
const INTERNAL_DIR_NAME = ".kw-concurrency";

export interface OracleNode {
  readonly id: string;
  readonly label: string | undefined;
  readonly parentField: unknown;
  readonly children: readonly string[];
  readonly linkTarget: unknown;
  readonly raw: Record<string, unknown>;
}

export interface OracleTrashEntry {
  readonly id: string;
  readonly label?: string;
  readonly deleted_at?: string;
}

export interface DiskState {
  readonly userDir: string;
  readonly mapExists: boolean;
  readonly mapRaw: Record<string, unknown> | null;
  readonly rootEntries: readonly { id: string; label?: string; ref?: string }[];
  readonly liveDirs: readonly string[];
  readonly nodes: Readonly<Record<string, OracleNode>>;
  readonly trashDirIds: readonly string[];
  readonly trashEntries: readonly OracleTrashEntry[];
  readonly unreadable: readonly string[];
  readonly unknownNodeEntries: readonly string[];
  readonly violations: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readJsonOrNull(file: string): Promise<unknown> {
  try {
    return JSON.parse(await fs.readFile(file, "utf-8")) as unknown;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    throw err;
  }
}

/** Read raw disk state for a legacy/V0-style map directory `<dataRoot>/<userId>`. */
export async function readDiskState(dataRoot: string, userId: string): Promise<DiskState> {
  const userDir = path.join(dataRoot, userId);
  const nodesDir = path.join(userDir, "nodes");
  const unreadable: string[] = [];
  const unknownNodeEntries: string[] = [];
  const violations: string[] = [];

  const mapRawValue = await readJsonOrNull(path.join(userDir, "map.json"));
  const mapExists = mapRawValue !== undefined;
  const mapRaw = mapRawValue !== undefined && isRecord(mapRawValue) ? mapRawValue : null;
  if (mapRawValue !== undefined && mapRaw === null) {
    violations.push(`map.json is not a JSON object`);
  }

  const rootEntries: { id: string; label?: string; ref?: string }[] = [];
  if (mapRaw && Array.isArray(mapRaw.children)) {
    for (const entry of mapRaw.children) {
      if (!isRecord(entry) || typeof entry.id !== "string") {
        violations.push(`map.json children contains non-object/invalid entry`);
        continue;
      }
      rootEntries.push({
        id: entry.id,
        label: typeof entry.label === "string" ? entry.label : undefined,
        ref: typeof entry.ref === "string" ? entry.ref : undefined,
      });
    }
  }

  const liveDirs: string[] = [];
  const nodes: Record<string, OracleNode> = {};
  let entries: import("node:fs").Dirent[] = [];
  try {
    entries = await fs.readdir(nodesDir, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      unreadable.push(`nodes dir: ${String(code ?? err)}`);
    }
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name === "_trash") continue;
    if (entry.name.startsWith("_") || entry.name.startsWith(".")) {
      unknownNodeEntries.push(entry.name);
      continue;
    }
    if (!NODE_ID_RE.test(entry.name)) {
      violations.push(`live dir "${entry.name}" is not a valid node id`);
    }
    liveDirs.push(entry.name);
    const nodeRawPath = path.join(nodesDir, entry.name, "node.json");
    let rawValue: unknown;
    try {
      rawValue = await readJsonOrNull(nodeRawPath);
    } catch (err) {
      unreadable.push(`${entry.name}/node.json: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    if (!isRecord(rawValue)) {
      violations.push(`node ${entry.name}: node.json missing or not an object`);
      continue;
    }
    if (rawValue.id !== entry.name) {
      violations.push(`node ${entry.name}: node.json id=${JSON.stringify(rawValue.id)} does not match directory`);
    }
    const children = Array.isArray(rawValue.children)
      ? rawValue.children.filter((c): c is string => typeof c === "string")
      : [];
    if (Array.isArray(rawValue.children) && children.length !== rawValue.children.length) {
      violations.push(`node ${entry.name}: children contains non-string entries`);
    }
    nodes[entry.name] = {
      id: entry.name,
      label: typeof rawValue.label === "string" ? rawValue.label : undefined,
      parentField: rawValue.parent,
      children,
      linkTarget: rawValue.link_target,
      raw: rawValue,
    };
  }

  const trashDirIds: string[] = [];
  try {
    const trashDirs = await fs.readdir(path.join(nodesDir, "_trash"), { withFileTypes: true });
    for (const entry of trashDirs) {
      if (entry.isDirectory()) trashDirIds.push(entry.name);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") unreadable.push(`_trash dir: ${String(code ?? err)}`);
  }

  const trashEntries: OracleTrashEntry[] = [];
  try {
    const trashValue = await readJsonOrNull(path.join(nodesDir, "_trash.json"));
    if (isRecord(trashValue) && Array.isArray(trashValue.entries)) {
      for (const entry of trashValue.entries) {
        if (!isRecord(entry) || typeof entry.id !== "string") {
          violations.push(`_trash.json contains invalid entry`);
          continue;
        }
        trashEntries.push({
          id: entry.id,
          label: typeof entry.label === "string" ? entry.label : undefined,
          deleted_at: typeof entry.deleted_at === "string" ? entry.deleted_at : undefined,
        });
      }
    } else if (trashValue !== undefined && trashValue !== null) {
      violations.push(`_trash.json is not an object`);
    }
  } catch (err) {
    unreadable.push(`_trash.json: ${err instanceof Error ? err.message : String(err)}`);
  }

  const stateWithoutViolations: Omit<DiskState, "violations"> = {
    userDir,
    mapExists,
    mapRaw,
    rootEntries,
    liveDirs: [...liveDirs].sort(),
    nodes,
    trashDirIds: [...trashDirIds].sort(),
    trashEntries,
    unreadable,
    unknownNodeEntries: [...unknownNodeEntries].sort(),
  };
  const invariantViolations = [...violations, ...checkInvariantsState(stateWithoutViolations)];
  return { ...stateWithoutViolations, violations: invariantViolations };
}

function isOracleLink(node: OracleNode): boolean {
  return typeof node.linkTarget === "string" && node.linkTarget.length > 0;
}

/**
 * Check I1–I4 structural invariants on a raw disk state.
 * Returns human-readable violations (empty = valid).
 */
export function checkInvariantsState(state: Omit<DiskState, "violations">): string[] {
  const violations: string[] = [];
  if (!state.mapExists) {
    violations.push("I1: map.json missing");
    return violations;
  }
  for (const u of state.unreadable) violations.push(`unreadable: ${u}`);
  for (const u of state.unknownNodeEntries) violations.push(`I4: unknown entry under nodes/: ${u}`);

  const parentOf = new Map<string, string>();
  const seenInLists = new Map<string, string[]>();

  const registerEdge = (parent: string, childId: string) => {
    const list = seenInLists.get(childId) ?? [];
    list.push(parent);
    seenInLists.set(childId, list);
    if (parent === "root") {
      // root entries are the root parent list
    }
    if (parent === childId) {
      violations.push(`I1: node ${childId} is listed as its own child`);
    }
  };

  const rootIds = new Set<string>();
  for (const entry of state.rootEntries) {
    if (rootIds.has(entry.id)) violations.push(`I1: duplicate root entry ${entry.id}`);
    rootIds.add(entry.id);
    registerEdge("root", entry.id);
    const node = state.nodes[entry.id];
    if (!node) {
      violations.push(`I2: root entry ${entry.id} has no live node directory`);
      continue;
    }
    if (entry.ref !== `nodes/${entry.id}/node.json`) {
      violations.push(`I2: root entry ${entry.id} ref=${JSON.stringify(entry.ref)} expected nodes/${entry.id}/node.json`);
    }
    if (entry.label !== undefined && node.label !== undefined && entry.label !== node.label) {
      violations.push(`I2: root entry ${entry.id} label=${JSON.stringify(entry.label)} != node label=${JSON.stringify(node.label)}`);
    }
  }

  for (const node of Object.values(state.nodes)) {
    const childSeen = new Set<string>();
    for (const child of node.children) {
      if (childSeen.has(child)) violations.push(`I1: node ${node.id} lists child ${child} more than once`);
      childSeen.add(child);
      registerEdge(node.id, child);
    }
    if (isOracleLink(node) && node.children.length > 0) {
      violations.push(`I3: soft link ${node.id} must be a leaf but has children`);
    }
    if (isOracleLink(node)) {
      const target = node.linkTarget as string;
      if (target === node.id) violations.push(`I3: soft link ${node.id} points to itself`);
      const targetNode = state.nodes[target];
      if (!targetNode) violations.push(`I3: soft link ${node.id} points to missing node ${target}`);
      else if (isOracleLink(targetNode)) violations.push(`I3: soft link ${node.id} points to link ${target}`);
    }
  }

  for (const node of Object.values(state.nodes)) {
    const parents = seenInLists.get(node.id) ?? [];
    if (parents.length === 0) {
      violations.push(`I1: node ${node.id} has no parent edge`);
      continue;
    }
    if (parents.length > 1) {
      violations.push(`I1: node ${node.id} has multiple parents: ${parents.join(", ")}`);
    }
    const actualParent = parents[0];
    for (const p of parents) {
      if (p !== "root" && !state.nodes[p]) {
        violations.push(`I2: parent ${p} of ${node.id} is not a live node`);
      }
    }
    const declared = node.parentField;
    const declaredNormalized =
      declared === undefined || declared === null || declared === "" || declared === "root" ? null : declared;
    const expected = actualParent === "root" ? null : actualParent;
    if (declaredNormalized !== expected) {
      violations.push(
        `I1: node ${node.id} parent field=${JSON.stringify(declared)} expected ${JSON.stringify(expected)}`,
      );
    }
    // Reachability to root along actual parent edges, cycle detection.
    const visited = new Set<string>([node.id]);
    let current = actualParent;
    while (current !== "root") {
      if (current === undefined) break;
      if (visited.has(current)) {
        violations.push(`I2: cycle involving ${node.id}`);
        break;
      }
      visited.add(current);
      const pNode = state.nodes[current];
      if (!pNode) break;
      const nextParents = seenInLists.get(current) ?? [];
      current = nextParents[0] ?? "root";
    }
  }

  // I4: live/trash correspondence.
  const liveSet = new Set(state.liveDirs);
  const trashDirSet = new Set(state.trashDirIds);
  const trashEntrySet = new Set<string>();
  for (const entry of state.trashEntries) {
    if (trashEntrySet.has(entry.id)) violations.push(`I4: duplicate trash entry ${entry.id}`);
    trashEntrySet.add(entry.id);
    if (liveSet.has(entry.id)) violations.push(`I4: node ${entry.id} is both live and in trash entries`);
    if (!trashDirSet.has(entry.id)) violations.push(`I4: trash entry ${entry.id} has no _trash/${entry.id} dir`);
  }
  for (const id of state.trashDirIds) {
    if (!trashEntrySet.has(id)) violations.push(`I4: _trash/${id} has no _trash.json entry`);
    if (liveSet.has(id)) violations.push(`I4: node ${id} has both live and trash directories`);
  }
  return violations;
}

export async function assertValidMapDisk(dataRoot: string, userId: string): Promise<DiskState> {
  const state = await readDiskState(dataRoot, userId);
  if (state.violations.length > 0) {
    throw new Error(`disk oracle violations for ${userId}:\n- ${state.violations.join("\n- ")}`);
  }
  return state;
}

/** Hash every file under a directory tree (relative path -> sha256), for zero-write assertions. */
export async function hashDirectoryTree(
  root: string,
  opts: { excludeDirNames?: readonly string[] } = {},
): Promise<Record<string, string>> {
  const excluded = new Set(opts.excludeDirNames ?? [INTERNAL_DIR_NAME]);
  const result: Record<string, string> = {};
  const walk = async (dir: string, relBase: string): Promise<void> => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return;
      throw err;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (excluded.has(entry.name)) continue;
        result[`${rel}/`] = "dir";
        await walk(abs, rel);
      } else if (entry.isFile()) {
        const buf = await fs.readFile(abs);
        result[rel] = createHash("sha256").update(buf).digest("hex");
      }
    }
  };
  await walk(root, "");
  return result;
}

/** Diff two directory-tree hashes; returns changed/added/removed relative paths. */
export function diffTreeHashes(
  before: Record<string, string>,
  after: Record<string, string>,
): { added: string[]; removed: string[]; changed: string[] } {
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  for (const key of Object.keys(after)) {
    if (!(key in before)) added.push(key);
    else if (before[key] !== after[key]) changed.push(key);
  }
  for (const key of Object.keys(before)) {
    if (!(key in after)) removed.push(key);
  }
  return { added: added.sort(), removed: removed.sort(), changed: changed.sort() };
}
