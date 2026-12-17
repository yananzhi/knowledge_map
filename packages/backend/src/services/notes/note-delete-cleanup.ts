/**
 * Clean runtime-only note state when nodes leave the map tree.
 *
 * Versioned bodies/assets travel with node directories or Git history, but
 * `.kw-notes/` contains runtime state that must not keep writing to a deleted
 * node: in-flight operations/transactions, pending proposals, staged uploads,
 * and pending history-scheduler entries.
 */

import fse from "fs-extra";
import path from "node:path";
import { isValidNodeId } from "../../agents/path-guard.js";
import { logWarn } from "../logger.js";
import { NoteHistoryScheduler } from "./note-history-scheduler.js";

export interface NoteDeleteCleanupResult {
  readonly stagingRemoved: number;
  readonly proposalsRemoved: number;
  readonly operationsRemoved: number;
  readonly transactionsRemoved: number;
  readonly schedulerEntriesRemoved: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

async function readJsonObject(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw: unknown = await fse.readJson(filePath);
    return isRecord(raw) ? raw : null;
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return null;
    logWarn("note-delete-cleanup: skipping unreadable runtime record", {
      filePath,
      err: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

async function readdirSafe(directory: string): Promise<string[]> {
  try {
    return await fse.readdir(directory);
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return [];
    logWarn("note-delete-cleanup: runtime directory unreadable", {
      directory,
      err: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

async function removeSafe(target: string): Promise<boolean> {
  try {
    if (!(await fse.pathExists(target))) return false;
    await fse.remove(target);
    return true;
  } catch (error) {
    logWarn("note-delete-cleanup: failed to remove runtime path", {
      target,
      err: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

export async function cleanupNoteRuntimeForDeletedNodes(
  mapDir: string,
  deletedNodeIds: readonly string[],
): Promise<NoteDeleteCleanupResult> {
  const deleted = new Set(deletedNodeIds.filter((nodeId) => isValidNodeId(nodeId)));
  const result = {
    stagingRemoved: 0,
    proposalsRemoved: 0,
    operationsRemoved: 0,
    transactionsRemoved: 0,
    schedulerEntriesRemoved: 0,
  };
  if (deleted.size === 0) return result;
  const runtimeDir = path.join(mapDir, ".kw-notes");

  for (const nodeId of deleted) {
    if (await removeSafe(path.join(runtimeDir, "staging", nodeId))) {
      result.stagingRemoved += 1;
    }
  }

  const removedProposalIds = new Set<string>();
  const proposalDir = path.join(runtimeDir, "proposals");
  for (const filename of await readdirSafe(proposalDir)) {
    if (!filename.endsWith(".json")) continue;
    const filePath = path.join(proposalDir, filename);
    const record = await readJsonObject(filePath);
    if (!record) continue;
    const proposalId = readString(record.proposalId) ?? filename.slice(0, -5);
    const target = isRecord(record.target) ? record.target : null;
    const targetNodeId = readString(target?.nodeId);
    const parentId = readString(record.parentId);
    if ((targetNodeId !== null && deleted.has(targetNodeId))
      || (parentId !== null && deleted.has(parentId))) {
      if (await removeSafe(filePath)) {
        result.proposalsRemoved += 1;
        removedProposalIds.add(proposalId);
      }
    }
  }

  const operationDir = path.join(runtimeDir, "operations");
  for (const filename of await readdirSafe(operationDir)) {
    if (!filename.endsWith(".json")) continue;
    const filePath = path.join(operationDir, filename);
    const record = await readJsonObject(filePath);
    if (!record) continue;
    const target = isRecord(record.target) ? record.target : null;
    const targetNodeId = readString(target?.nodeId);
    const proposalId = readString(record.proposalId);
    if (
      (targetNodeId !== null && deleted.has(targetNodeId))
      || (proposalId !== null && removedProposalIds.has(proposalId))
    ) {
      if (await removeSafe(filePath)) result.operationsRemoved += 1;
    }
  }

  const transactionDir = path.join(runtimeDir, "transactions");
  for (const entry of await readdirSafe(transactionDir)) {
    const directory = path.join(transactionDir, entry);
    const record = await readJsonObject(path.join(directory, "record.json"));
    if (!record) continue;
    const target = isRecord(record.target) ? record.target : null;
    const targetNodeId = readString(target?.nodeId);
    if (targetNodeId !== null && deleted.has(targetNodeId)) {
      if (await removeSafe(directory)) result.transactionsRemoved += 1;
    }
  }

  try {
    result.schedulerEntriesRemoved = await NoteHistoryScheduler.removeNodes(mapDir, [...deleted]);
  } catch (error) {
    logWarn("note-delete-cleanup: failed to update scheduler state", {
      mapDir,
      err: error instanceof Error ? error.message : String(error),
    });
  }

  return result;
}
