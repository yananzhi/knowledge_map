import fse from "fs-extra";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import type { KnowledgeNode } from "@knowledge-world/shared";
import type { MapService } from "../map-service.js";
import { atomicRename } from "../concurrency/atomic-rename.js";

interface RelationTarget {
  readonly nodeId: string;
  readonly beforeHash: string;
}

interface DeleteOperationJournal {
  readonly version: 1;
  readonly operationId: string;
  readonly targetId: string;
  readonly targetHash: string;
  readonly trashTargets: readonly { readonly nodeId: string; readonly hash: string }[];
  readonly relations: readonly RelationTarget[];
  readonly state: "started" | "completed";
}

const DeleteOperationJournalSchema = z.object({
  version: z.literal(1),
  operationId: z.string().min(1),
  targetId: z.string().min(1),
  targetHash: z.string().regex(/^[a-f0-9]{64}$/),
  trashTargets: z.array(z.object({ nodeId: z.string().min(1), hash: z.string().regex(/^[a-f0-9]{64}$/) }).strict()),
  relations: z.array(z.object({ nodeId: z.string().min(1), beforeHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict()),
  state: z.enum(["started", "completed"]),
}).strict();

export interface DeleteOperationResult {
  readonly trashed: string[];
  readonly relationCleanupNodeIds: string[];
}

function hashNode(node: KnowledgeNode): string {
  const normalized = { ...node, relations: [...node.relations].sort() };
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

async function hashNodeFiles(nodeDir: string): Promise<string> {
  const node = await fse.readJson(path.join(nodeDir, "node.json"));
  let mastery: unknown = {};
  try {
    mastery = await fse.readJson(path.join(nodeDir, "mastery.json"));
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
  return createHash("sha256").update(JSON.stringify({ node, mastery })).digest("hex");
}

function operationFile(dataDir: string, userId: string, operationId: string): string {
  const safeName = createHash("sha256").update(operationId).digest("hex");
  return path.join(dataDir, userId, "operations", "node-delete", `${safeName}.json`);
}

async function writeJournal(file: string, journal: DeleteOperationJournal): Promise<void> {
  await fse.ensureDir(path.dirname(file));
  const temp = `${file}.${randomUUID()}.tmp`;
  await fse.writeJson(temp, journal, { spaces: 2 });
  try {
    await atomicRename(temp, file);
  } finally {
    await fse.remove(temp).catch(() => undefined);
  }
}

async function readJournal(file: string): Promise<DeleteOperationJournal | null> {
  try {
    const raw: unknown = await fse.readJson(file);
    return DeleteOperationJournalSchema.parse(raw);
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

async function isOriginalInTrash(mapService: MapService, userId: string, nodeId: string, expectedHash: string): Promise<boolean> {
  const dir = path.join(mapService.dataDir, userId, "nodes", "_trash", nodeId);
  try {
    return await hashNodeFiles(dir) === expectedHash;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

/**
 * 带稳定操作标识的删除。日志先于地图副作用落盘；重复调用仅接受原目标对象，
 * 并按原关系节点快照幂等补齐 relations 清理。对象身份或关系对象发生未预期变化时停止，交由用户核对。
 */
export async function deleteNodeWithOperation(
  mapService: MapService,
  userId: string,
  nodeId: string,
  force: boolean | string[] | undefined,
  operationId: string,
): Promise<DeleteOperationResult> {
  if (!operationId.trim()) throw new Error("删除操作缺少 operationId");
  return mapService.withWriteLock(userId, async () => {
    const file = operationFile(mapService.dataDir, userId, operationId);
    let journal = await readJournal(file);
    if (journal && (journal.operationId !== operationId || journal.targetId !== nodeId)) {
      throw new Error("删除操作标识已绑定到其他目标，需人工核对");
    }
    if (journal?.state === "completed") {
      const activeTarget = await mapService.readNode(userId, nodeId).catch((error: unknown) => {
        if (isNotFound(error)) return null;
        throw error;
      });
      if (activeTarget) throw new Error("删除操作已完成，但目标当前重新出现在地图中，需人工核对");
      for (const expected of journal.trashTargets) {
        if (!(await isOriginalInTrash(mapService, userId, expected.nodeId, expected.hash))) {
          throw new Error(`已完成操作的回收站对象 ${expected.nodeId} 已变化，需人工核对`);
        }
        await mapService.ensureNodeTrashed(userId, expected.nodeId);
      }
      for (const expected of journal.relations) {
        const relationNode = await mapService.readNode(userId, expected.nodeId).catch((error: unknown) => {
          if (isNotFound(error)) return null;
          throw error;
        });
        if (!relationNode || relationNode.relations.includes(nodeId)) {
          throw new Error(`已完成操作的关系节点 ${expected.nodeId} 当前发生变化，需人工核对`);
        }
      }
      return { trashed: journal.trashTargets.map(({ nodeId: id }) => id), relationCleanupNodeIds: journal.relations.map(({ nodeId: id }) => id) };
    }

    if (!journal) {
      await mapService.readNode(userId, nodeId);
      const fullMap = await mapService.readFullMap(userId);
      const referrers = await mapService.findReferrers(userId, nodeId);
      const confirmed = force === true ? referrers.map((referrer) => referrer.linkId)
        : Array.isArray(force) ? referrers.filter((referrer) => force.includes(referrer.linkId)).map((referrer) => referrer.linkId)
          : [];
      if (referrers.some((referrer) => !confirmed.includes(referrer.linkId))) {
        await mapService.deleteNode(userId, nodeId, { force });
      }
      const trashIds = [nodeId, ...confirmed];
      const trashTargets = await Promise.all(trashIds.map(async (id) => ({
        nodeId: id,
        hash: await hashNodeFiles(path.join(mapService.dataDir, userId, "nodes", id)),
      })));
      const relationNodeIds = Object.values(fullMap.nodes)
        .filter((node) => !trashIds.includes(node.id) && node.relations.includes(nodeId))
        .map((node) => node.id);
      const relations = await Promise.all(relationNodeIds.map(async (relationNodeId) => ({
        nodeId: relationNodeId,
        beforeHash: hashNode(await mapService.readNode(userId, relationNodeId)),
      })));
      journal = {
        version: 1,
        operationId,
        targetId: nodeId,
        targetHash: await hashNodeFiles(path.join(mapService.dataDir, userId, "nodes", nodeId)),
        trashTargets,
        relations,
        state: "started",
      };
      await writeJournal(file, journal);
    }

    let trashed: string[];
    const current = await mapService.readNode(userId, nodeId).catch((error: unknown) => {
      if (isNotFound(error)) return null;
      throw error;
    });
    if (current) {
      const currentHash = await hashNodeFiles(path.join(mapService.dataDir, userId, "nodes", nodeId));
      if (currentHash !== journal.targetHash) throw new Error("删除目标已被同 ID 的新节点替换，需人工核对");
      const currentReferrers = await mapService.findReferrers(userId, nodeId);
      const supplied = force === true ? currentReferrers.map((item) => item.linkId)
        : Array.isArray(force) ? force
          : journal.trashTargets.slice(1).map(({ nodeId: id }) => id);
      const unconfirmed = currentReferrers.filter((item) => !supplied.includes(item.linkId));
      if (unconfirmed.length > 0) {
        await mapService.deleteNode(userId, nodeId, { force });
      }
      const knownTrashIds = new Set(journal.trashTargets.map(({ nodeId: id }) => id));
      const newlyConfirmed = currentReferrers.filter((item) => supplied.includes(item.linkId) && !knownTrashIds.has(item.linkId));
      if (newlyConfirmed.length > 0) {
        const additions = await Promise.all(newlyConfirmed.map(async ({ linkId }) => ({
          nodeId: linkId,
          hash: await hashNodeFiles(path.join(mapService.dataDir, userId, "nodes", linkId)),
        })));
        journal = { ...journal, trashTargets: [...journal.trashTargets, ...additions] };
        await writeJournal(file, journal);
      }
      trashed = (await mapService.deleteNode(userId, nodeId, { force: journal.trashTargets.slice(1).map(({ nodeId: id }) => id) })).trashed;
    } else if (await isOriginalInTrash(mapService, userId, nodeId, journal.targetHash)) {
      trashed = journal.trashTargets.map(({ nodeId: id }) => id);
    } else {
      throw new Error("删除目标既不在地图中，也未以原身份出现在回收站，需人工核对");
    }

    for (const expected of journal.trashTargets) {
      if (!(await isOriginalInTrash(mapService, userId, expected.nodeId, expected.hash))) {
        throw new Error(`删除对象 ${expected.nodeId} 未以原身份进入回收站，需人工核对`);
      }
      await mapService.ensureNodeTrashed(userId, expected.nodeId);
    }

    const relationCleanupNodeIds: string[] = [];
    for (const expected of journal.relations) {
      const node = await mapService.readNode(userId, expected.nodeId).catch((error: unknown) => {
        if (isNotFound(error)) return null;
        throw error;
      });
      if (!node) throw new Error(`关系清理对象 ${expected.nodeId} 已不存在，需人工核对`);
      if (!node.relations.includes(nodeId)) {
        const restored = { ...node, relations: [...node.relations, nodeId] };
        if (hashNode(restored) !== expected.beforeHash) throw new Error(`关系清理对象 ${expected.nodeId} 已变化，需人工核对`);
        relationCleanupNodeIds.push(expected.nodeId);
        continue;
      }
      if (hashNode(node) !== expected.beforeHash) throw new Error(`关系清理对象 ${expected.nodeId} 已变化，需人工核对`);
      node.relations = node.relations.filter((relation) => relation !== nodeId);
      await mapService.writeNode(userId, node);
      relationCleanupNodeIds.push(expected.nodeId);
    }

    journal = { ...journal, state: "completed" };
    await writeJournal(file, journal);
    return { trashed, relationCleanupNodeIds };
  });
}

/** Restart hook: only resumes operations that already have a durable intent record. */
export async function recoverExistingDeleteOperation(
  mapService: MapService,
  userId: string,
  nodeId: string,
  operationId: string,
): Promise<DeleteOperationResult | null> {
  const journal = await readJournal(operationFile(mapService.dataDir, userId, operationId));
  if (!journal) return null;
  if (journal.operationId !== operationId || journal.targetId !== nodeId) {
    throw new Error("删除操作日志与交接目标不匹配");
  }
  return deleteNodeWithOperation(mapService, userId, nodeId, undefined, operationId);
}
