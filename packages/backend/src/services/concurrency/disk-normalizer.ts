/**
 * Startup disk normalization (design §2 / T14).
 *
 * Builds a repair candidate from raw map.json + live node directories only
 * (never via readMapStructure), checks I1–I4 on the candidate, and publishes
 * the candidate as one exclusive journal transaction. Hard violations (double
 * parent, cycle, illegal link, orphan with no evidence, bad mastery, id/dir
 * mismatch, migration-failed maps) are reported and never partially repaired;
 * domain mode isolates blocked maps so they cannot serve as a valid tree.
 */
import fse from "fs-extra";
import path from "node:path";
import { isStoredNodeId, KnowledgeNodeSchema, MapRootSchema } from "@knowledge-world/shared";
import { resolveInternalPaths, toDataRelative } from "./internal-paths.js";
import { persistMapIsolation } from "./isolation.js";
import { runFileTransaction, type RunTransactionOptions } from "./journal.js";
import { listDataScopes } from "../knowledge-maps/paths.js";
import { parentOrRoot, upgradeLegacyTree, type TreeNodeRecord } from "../migration/legacy-tree-v18.js";
import { upgradeSingleNodeData } from "../migration/pure.js";
import { isMapIsolated } from "./runtime-state.js";

export interface NormalizationIssue {
  readonly code: string;
  readonly message: string;
  readonly nodeId?: string;
}

export interface NormalizationRepair {
  readonly file: string;
  readonly content: string;
  readonly description: string;
}

export interface DiskNormalizationPlan {
  readonly mapDir: string;
  readonly mapRel: string;
  readonly status: "clean" | "repairable" | "blocked" | "unsupported";
  readonly repairs: readonly NormalizationRepair[];
  readonly issues: readonly NormalizationIssue[];
}

export interface NormalizationOutcome {
  readonly mapDir: string;
  readonly status: DiskNormalizationPlan["status"];
  readonly committed: boolean;
  readonly txId: string | null;
  readonly issues: readonly NormalizationIssue[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringify(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

async function readJsonRaw(file: string): Promise<unknown> {
  const text = await fse.readFile(file, "utf-8");
  return JSON.parse(text) as unknown;
}

async function namesIfPresent(dir: string): Promise<string[]> {
  try {
    return await fse.readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

/** A legacy renderer could save viz files before there was a corresponding node. */
async function isVisualizationOnly(dir: string): Promise<boolean> {
  const entries = await fse.readdir(dir, { withFileTypes: true });
  return entries.length === 1 && entries[0]?.name === "viz" && entries[0].isDirectory();
}

export async function planDiskNormalization(
  dataRootInput: string,
  mapDirInput: string,
  options: { readonly upgradeFromV17?: boolean } = {},
): Promise<DiskNormalizationPlan> {
  const paths = resolveInternalPaths(dataRootInput);
  const mapDir = path.resolve(mapDirInput);
  const mapRel = toDataRelative(paths.dataRoot, mapDir);
  const issues: NormalizationIssue[] = [];
  const blocked = (): DiskNormalizationPlan => ({
    mapDir,
    mapRel,
    status: "blocked",
    repairs: [],
    issues,
  });

  const mapPath = path.join(mapDir, "map.json");
  let mapRawUnknown: unknown;
  try {
    mapRawUnknown = await readJsonRaw(mapPath);
  } catch (err) {
    return {
      mapDir,
      mapRel,
      status: "unsupported",
      repairs: [],
      issues: [{ code: "NO_MAP", message: err instanceof Error ? err.message : String(err) }],
    };
  }
  if (!isRecord(mapRawUnknown)) {
    issues.push({ code: "MAP_NOT_OBJECT", message: "map.json is not an object" });
    return blocked();
  }
  if (options.upgradeFromV17 && mapRawUnknown._version !== 17) {
    issues.push({ code: "WRONG_DATA_VERSION", message: "tree upgrade requires map.json version 17" });
    return blocked();
  }
  if (mapRawUnknown._migration_failed === true && !options.upgradeFromV17) {
    return {
      mapDir,
      mapRel,
      status: "unsupported",
      repairs: [],
      issues: [{ code: "MIGRATION_FAILED", message: "map is marked _migration_failed" }],
    };
  }
  // Pre-V2 installations could have settings and an empty branches placeholder.
  if (options.upgradeFromV17 && !("children" in mapRawUnknown) &&
      !("id" in mapRawUnknown) && !("label" in mapRawUnknown) &&
      Array.isArray(mapRawUnknown.branches) && mapRawUnknown.branches.length === 0) {
    mapRawUnknown.id = "root";
    mapRawUnknown.label = "知识地图";
    mapRawUnknown.children = [];
  }
  if (!Array.isArray(mapRawUnknown.children)) {
    issues.push({ code: "MAP_CHILDREN_INVALID", message: "map.json children is not an array" });
    return blocked();
  }

  const nodesDir = path.join(mapDir, "nodes");
  const liveNodeDirs: string[] = [];
  const reservedIds = new Set<string>(["root"]);
  try {
    for (const entry of await fse.readdir(nodesDir, { withFileTypes: true })) {
      reservedIds.add(entry.name.toLowerCase());
      if (
        entry.isDirectory() &&
        entry.name !== "_trash" &&
        !entry.name.startsWith("_") &&
        !entry.name.startsWith(".")
      ) {
        liveNodeDirs.push(entry.name);
      }
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      issues.push({ code: "NODES_DIR_UNREADABLE", message: String(code ?? err) });
      return blocked();
    }
  }

  const nodes = new Map<string, TreeNodeRecord>();
  for (const dirId of liveNodeDirs.sort()) {
    const filePath = path.join(nodesDir, dirId, "node.json");
    if (dirId === "root" || !isStoredNodeId(dirId)) {
      issues.push({ code: "INVALID_ID", nodeId: dirId, message: `live dir "${dirId}" is not a valid node id` });
      continue;
    }
    let rawValue: unknown;
    try {
      rawValue = await readJsonRaw(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT" && await isVisualizationOnly(path.dirname(filePath))) {
        continue; // An actual reference to it is still checked below as a missing node.
      }
      issues.push({
        code: "NODE_UNREADABLE",
        nodeId: dirId,
        message: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    if (!isRecord(rawValue)) {
      issues.push({ code: "NODE_NOT_OBJECT", nodeId: dirId, message: "node.json is not an object" });
      continue;
    }
    if (rawValue.id !== dirId) {
      issues.push({
        code: "ID_DIR_MISMATCH",
        nodeId: dirId,
        message: `node.json id=${JSON.stringify(rawValue.id)} does not match dir`,
      });
    }
    const masteryPath = path.join(nodesDir, dirId, "mastery.json");
    try {
      if (await fse.pathExists(masteryPath)) {
        const mastery = await readJsonRaw(masteryPath);
        if (!isRecord(mastery)) {
          issues.push({ code: "BAD_MASTERY", nodeId: dirId, message: "mastery.json is not an object" });
        }
      }
    } catch (err) {
      issues.push({
        code: "BAD_MASTERY",
        nodeId: dirId,
        message: `mastery.json unreadable: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    nodes.set(dirId, { id: dirId, raw: rawValue });
  }

  const mapChildren = mapRawUnknown.children as unknown[];
  let addedNodes: ReadonlySet<string> = new Set();
  if (options.upgradeFromV17 && issues.length === 0) {
    for (const id of await namesIfPresent(path.join(nodesDir, "_trash"))) reservedIds.add(id.toLowerCase());
    addedNodes = upgradeLegacyTree(mapChildren, nodes, reservedIds);
  }

  const isLink = (node: TreeNodeRecord): boolean => {
    const lt = node.raw.link_target;
    return typeof lt === "string" && lt.length > 0;
  };

  // Build parent edges from both sides of raw data.
  const edges: Array<{ parent: string; child: string }> = [];
  for (let i = 0; i < mapChildren.length; i++) {
    const entry = mapChildren[i];
    if (!isRecord(entry) || typeof entry.id !== "string") {
      issues.push({ code: "ROOT_ENTRY_INVALID", message: `map.json children[${i}] is not a valid entry` });
      continue;
    }
    const id = entry.id;
    if (!nodes.has(id)) {
      issues.push({ code: "ROOT_CHILD_MISSING", nodeId: id, message: `root entry ${id} has no live node dir` });
    }
    edges.push({ parent: "root", child: id });
  }
  for (const node of nodes.values()) {
    if (!Array.isArray(node.raw.children)) {
      issues.push({ code: "CHILDREN_INVALID", nodeId: node.id, message: "children is not an array" });
      continue;
    }
    for (const child of node.raw.children) {
      if (typeof child !== "string") {
        issues.push({ code: "CHILDREN_INVALID", nodeId: node.id, message: "children contains non-string" });
        continue;
      }
      if (child === node.id) {
        issues.push({ code: "SELF_CHILD", nodeId: node.id, message: "node lists itself as a child" });
      }
      if (!nodes.has(child)) {
        issues.push({ code: "MISSING_CHILD", nodeId: node.id, message: `child "${child}" has no live node dir` });
      }
      edges.push({ parent: node.id, child });
    }
  }

  const parentsByChild = new Map<string, string[]>();
  for (const edge of edges) {
    const list = parentsByChild.get(edge.child) ?? [];
    list.push(edge.parent);
    parentsByChild.set(edge.child, list);
  }
  for (const [child, parents] of parentsByChild) {
    const duplicates = parents.length !== new Set(parents).size;
    if (duplicates) {
      issues.push({
        code: "DUPLICATE_EDGE",
        nodeId: child,
        message: `node ${child} is listed more than once by the same parent`,
      });
    }
    const unique = [...new Set(parents)];
    if (unique.length > 1) {
      issues.push({
        code: "MULTI_PARENT",
        nodeId: child,
        message: `node has multiple parents: ${unique.join(", ")}`,
      });
    }
  }

  const isLegalParentId = (id: string): TreeNodeRecord | null | "root" => {
    if (id === "root") return "root";
    const parentNode = nodes.get(id);
    if (!parentNode) return null;
    if (isLink(parentNode)) return null;
    return parentNode;
  };

  const parentFix = new Map<string, { kind: "set"; value: string } | { kind: "delete" }>();
  const childrenAdd = new Map<string, string[]>();

  for (const node of nodes.values()) {
    const parents = [...new Set(parentsByChild.get(node.id) ?? [])];
    const declaredRaw = node.raw.parent;
    const declared = parentOrRoot(declaredRaw);
    if (declared !== null && typeof declared !== "string") {
      issues.push({ code: "INVALID_PARENT_FIELD", nodeId: node.id, message: "parent field is not a string" });
      continue;
    }

    if (parents.length === 0) {
      if (typeof declared === "string") {
        if (isLegalParentId(declared) === null) {
          issues.push({
            code: nodes.has(declared) ? "LINK_AS_PARENT" : "ORPHAN",
            nodeId: node.id,
            message: `no in-edge and parent "${declared}" is missing or a link`,
          });
          continue;
        }
        childrenAdd.set(declared, [...(childrenAdd.get(declared) ?? []), node.id]);
        parentsByChild.set(node.id, [declared]);
        if (declaredRaw !== declared) parentFix.set(node.id, { kind: "set", value: declared });
      } else {
        issues.push({ code: "ORPHAN", nodeId: node.id, message: "node has no parent edge and no parent evidence" });
      }
      continue;
    }
    if (parents.length > 1) continue; // MULTI_PARENT reported above

    const actualParent = parents[0]!;
    if (actualParent === "root") {
      if (declared !== null) {
        issues.push({
          code: "PARENT_MISMATCH",
          nodeId: node.id,
          message: `root edge conflicts with parent field "${String(declared)}"`,
        });
      } else if (declaredRaw !== undefined && declaredRaw !== null) {
        parentFix.set(node.id, { kind: "delete" });
      }
      continue;
    }
    if (isLegalParentId(actualParent) === null) {
      issues.push({
        code: nodes.has(actualParent) ? "LINK_AS_PARENT" : "MISSING_PARENT",
        nodeId: node.id,
        message: `actual parent "${actualParent}" is missing or a link`,
      });
      continue;
    }
    if (declared === null) {
      parentFix.set(node.id, { kind: "set", value: actualParent });
    } else if (declared !== actualParent) {
      issues.push({
        code: "PARENT_MISMATCH",
        nodeId: node.id,
        message: `parent field "${declared}" != actual parent "${actualParent}"`,
      });
    }
  }

  // Link constraints.
  for (const node of nodes.values()) {
    const lt = node.raw.link_target;
    if (lt === undefined || lt === null || lt === "") continue;
    if (typeof lt !== "string") {
      issues.push({ code: "INVALID_LINK", nodeId: node.id, message: "link_target is not a string" });
      continue;
    }
    if (Array.isArray(node.raw.children) && node.raw.children.length > 0) {
      issues.push({ code: "LINK_NOT_LEAF", nodeId: node.id, message: "soft link has children" });
    }
    if (lt === node.id) {
      issues.push({ code: "LINK_SELF", nodeId: node.id, message: "soft link points to itself" });
      continue;
    }
    const target = nodes.get(lt);
    if (!target) {
      issues.push({ code: "LINK_TARGET_MISSING", nodeId: node.id, message: `link target "${lt}" missing` });
    } else if (isLink(target)) {
      issues.push({ code: "LINK_TO_LINK", nodeId: node.id, message: `link target "${lt}" is itself a link` });
    }
  }

  // Cycle check along actual in-edges.
  const visitedGlobal = new Set<string>();
  for (const node of nodes.values()) {
    if (visitedGlobal.has(node.id)) continue;
    const chain = new Set<string>();
    let current: string | undefined = node.id;
    while (current) {
      if (chain.has(current)) {
        issues.push({ code: "CYCLE", nodeId: node.id, message: `cycle detected at ${current}` });
        break;
      }
      if (visitedGlobal.has(current)) break;
      chain.add(current);
      const parents: string[] = [...new Set(parentsByChild.get(current) ?? [])];
      if (parents.length !== 1) break;
      const p: string = parents[0]!;
      current = p === "root" ? undefined : p;
    }
    for (const id of chain) visitedGlobal.add(id);
  }

  if (issues.length > 0) return blocked();

  // Build node repairs from the validated fixes.
  const repairs: NormalizationRepair[] = [];
  const changedNodeIds = new Set<string>([...parentFix.keys(), ...childrenAdd.keys()]);
  if (options.upgradeFromV17) for (const id of nodes.keys()) changedNodeIds.add(id);
  for (const id of [...changedNodeIds].sort()) {
    const node = nodes.get(id);
    if (!node) continue;
    const clone = structuredClone(node.raw);
    const fix = parentFix.get(id);
    if (fix?.kind === "set") clone.parent = fix.value;
    else if (fix?.kind === "delete" || (options.upgradeFromV17 && clone.parent === null)) delete clone.parent;
    const additions = childrenAdd.get(id);
    if (additions && additions.length > 0) {
      const children = Array.isArray(clone.children) ? [...(clone.children as unknown[])] : [];
      for (const childId of additions) {
        if (!children.includes(childId)) children.push(childId);
      }
      clone.children = children;
    }
    if (options.upgradeFromV17) {
      if (typeof clone._version !== "number" || clone._version < 18) clone._version = 18;
      if (!KnowledgeNodeSchema.safeParse(upgradeSingleNodeData(clone)).success) {
        issues.push({ code: "V18_NODE_SCHEMA", nodeId: id, message: "node.json failed V18 validation" });
        return blocked();
      }
    }
    const nodeDir = path.join(nodesDir, id);
    // V18 升级会遍历全部节点，但只应重写「确实有变化」的文件：
    // 节点已迁移到 V18 或更高版本时保留版本，避免降级后再升级造成重复写盘。
    const changedSemantically = JSON.stringify(clone) !== JSON.stringify(node.raw);
    if (!addedNodes.has(id) && !changedSemantically) {
      continue;
    }
    repairs.push({
      file: toDataRelative(paths.dataRoot, path.join(nodeDir, "node.json")),
      content: stringify(clone),
      description: `normalize node ${id}: ${fix ? JSON.stringify(fix) : ""}${additions ? ` children+=[${additions.join(",")}]` : ""}`,
    });
    if (addedNodes.has(id)) {
      repairs.push({
        file: toDataRelative(paths.dataRoot, path.join(nodeDir, "mastery.json")),
        content: stringify({ _version: 18 }),
        description: "Initialize mastery for " + id,
      });
    }
  }

  // Root mirror repairs: ref + label copied from the live node.
  const mapClone = structuredClone(mapRawUnknown);
  const mapEntries = mapClone.children as unknown[];
  const mapDescriptions: string[] = [];
  for (const entry of mapEntries) {
    if (!isRecord(entry) || typeof entry.id !== "string") continue;
    const node = nodes.get(entry.id);
    if (!node) continue;
    const expectedRef = `nodes/${entry.id}/node.json`;
    if (entry.ref !== expectedRef) {
      entry.ref = expectedRef;
      mapDescriptions.push(`ref ${entry.id}`);
    }
    if (typeof node.raw.label === "string" && entry.label !== node.raw.label) {
      entry.label = node.raw.label;
      mapDescriptions.push(`label ${entry.id}`);
    }
  }
  if (options.upgradeFromV17) {
    mapClone._version = 18;
    delete mapClone._migration_failed;
    if (!MapRootSchema.safeParse(mapClone).success) {
      issues.push({ code: "V18_MAP_SCHEMA", message: "map.json failed V18 validation" });
      return blocked();
    }
  }
  if (options.upgradeFromV17 || mapDescriptions.length > 0) {
    repairs.push({
      file: toDataRelative(paths.dataRoot, mapPath),
      content: stringify(mapClone),
      description: `normalize root mirror: ${mapDescriptions.join(", ")}`,
    });
  }

  if (repairs.length === 0) {
    return { mapDir, mapRel, status: "clean", repairs: [], issues: [] };
  }
  return { mapDir, mapRel, status: "repairable", repairs, issues: [] };
}

export async function applyDiskNormalization(
  dataRootInput: string,
  plan: DiskNormalizationPlan,
  options: Pick<RunTransactionOptions<void>, "txId" | "label"> = {},
): Promise<{ committed: boolean; txId: string | null }> {
  if (plan.status !== "repairable") {
    throw new Error(`concurrency-normalizer: plan status is ${plan.status}, refusing to apply`);
  }
  const paths = resolveInternalPaths(dataRootInput);
  const result = await runFileTransaction({
    dataDir: paths.dataRoot,
    mapDirs: [plan.mapDir],
    gateMode: "exclusive",
    label: `concurrency-normalizer:${plan.mapRel}`,
    ...options,
    prepare: async (builder) => {
      for (const repair of plan.repairs) {
        const abs = path.resolve(paths.dataRoot, ...repair.file.split("/"));
        await builder.write(abs, repair.content);
      }
    },
  });
  return { committed: result.committed, txId: result.committed ? result.txId : null };
}

export async function normalizeAllMaps(dataRootInput: string): Promise<NormalizationOutcome[]> {
  const paths = resolveInternalPaths(dataRootInput);
  const scopes = await listDataScopes(paths.dataRoot);
  const outcomes: NormalizationOutcome[] = [];
  for (const scope of scopes) {
    const mapDir = path.join(scope.dataDir, scope.dirKey);
    if (isMapIsolated(mapDir)) continue;
    let plan: DiskNormalizationPlan;
    try {
      plan = await planDiskNormalization(paths.dataRoot, mapDir);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await persistMapIsolation(paths, mapDir, {
        txId: "normalizer",
        reason: "disk normalization blocked: NORMALIZE_ERROR",
        at: new Date().toISOString(),
      }).catch(() => undefined);
      outcomes.push({
        mapDir,
        status: "blocked",
        committed: false,
        txId: null,
        issues: [{ code: "NORMALIZE_ERROR", message }],
      });
      continue;
    }
    if (plan.status === "clean" || plan.status === "unsupported") {
      outcomes.push({ mapDir, status: plan.status, committed: false, txId: null, issues: plan.issues });
      continue;
    }
    if (plan.status === "blocked") {
      await persistMapIsolation(paths, mapDir, {
        txId: "normalizer",
        reason: `disk normalization blocked: ${plan.issues.map((i) => i.code).join(",")}`,
        at: new Date().toISOString(),
      }).catch(() => undefined);
      outcomes.push({ mapDir, status: plan.status, committed: false, txId: null, issues: plan.issues });
      continue;
    }
    const result = await applyDiskNormalization(paths.dataRoot, plan);
    outcomes.push({
      mapDir,
      status: plan.status,
      committed: result.committed,
      txId: result.txId,
      issues: [],
    });
  }
  return outcomes;
}
