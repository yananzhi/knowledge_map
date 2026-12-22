/**
 * Pending automatic Git snapshots (design §6). When a normal auto snapshot
 * fails after data was committed, the failure is recorded here instead of
 * fabricating a commit hash; a later retry (startup) takes the Git gate, makes
 * a real commit, and clears only the entries covered by the captured revision.
 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import { readJsonIfExists, writeJsonAtomic } from "./concurrency/fs-atomic.js";
import { resolveInternalPaths } from "./concurrency/internal-paths.js";
import { getMapRevision } from "./concurrency/runtime-state.js";
import { logWarn } from "./logger.js";

export interface PendingSnapshotEntry {
  readonly id: string;
  readonly userId: string;
  readonly message: string;
  readonly createdAt: string;
  attempts: number;
  lastError: string;
  readonly requestedRevision: number | null;
}

export interface PendingSnapshotState {
  readonly version: 1;
  readonly entries: PendingSnapshotEntry[];
}

export interface RecordPendingSnapshotInput {
  readonly userId: string;
  readonly message: string;
  readonly error: string;
  readonly requestedRevision?: number | null;
}

export interface RetryPendingSnapshotsResult {
  readonly attempted: number;
  readonly committed: number;
  readonly failed: number;
  readonly remaining: number;
}

const MAX_ENTRIES = 200;

function pendingPath(dataDir: string): string {
  return path.join(resolveInternalPaths(dataDir).internalRoot, "pending-snapshots.json");
}

async function readState(dataDir: string): Promise<PendingSnapshotState> {
  const raw = await readJsonIfExists(pendingPath(dataDir)).catch((err: unknown) => {
    logWarn("git-pending-snapshots: pending state unreadable, treating as empty", {
      dataDir,
      err: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  });
  if (
    typeof raw !== "object" ||
    raw === null ||
    (raw as { version?: unknown }).version !== 1 ||
    !Array.isArray((raw as { entries?: unknown }).entries)
  ) {
    return { version: 1, entries: [] };
  }
  return raw as PendingSnapshotState;
}

async function writeState(dataDir: string, state: PendingSnapshotState): Promise<void> {
  await writeJsonAtomic(pendingPath(dataDir), state);
}

export async function readPendingSnapshots(dataDir: string): Promise<PendingSnapshotEntry[]> {
  return (await readState(dataDir)).entries;
}

export async function recordPendingSnapshot(
  dataDir: string,
  input: RecordPendingSnapshotInput,
): Promise<void> {
  const state = await readState(dataDir);
  const existing = state.entries.find(
    (e) => e.userId === input.userId && e.message === input.message,
  );
  if (existing) {
    existing.attempts += 1;
    existing.lastError = input.error;
  } else {
    state.entries.push({
      id: randomUUID(),
      userId: input.userId,
      message: input.message,
      createdAt: new Date().toISOString(),
      attempts: 1,
      lastError: input.error,
      requestedRevision: input.requestedRevision ?? null,
    });
    while (state.entries.length > MAX_ENTRIES) {
      state.entries.shift();
    }
  }
  await writeState(dataDir, state);
}

/** Remove pending entries whose requested revision is covered by a captured snapshot. */
export async function clearSatisfiedPendingSnapshots(
  dataDir: string,
  userId: string,
  capturedRevision: number,
): Promise<number> {
  const state = await readState(dataDir);
  if (state.entries.length === 0) return 0;
  const kept = state.entries.filter((entry) => {
    if (entry.userId !== userId) return true;
    // Unknown-request entries are still covered by a real later capture.
    if (entry.requestedRevision === null) return false;
    return entry.requestedRevision > capturedRevision;
  });
  const removed = state.entries.length - kept.length;
  if (removed > 0) {
    await writeState(dataDir, { version: 1, entries: kept });
  }
  return removed;
}

export interface RetryPendingSnapshotsOptions {
  /** Test seam: override the GitStateService implementation. */
  readonly service?: {
    withRepositoryWriteLock<T>(
      userId: string,
      fn: (session: {
        ensureRepo(): Promise<void>;
        autoCommit(message: string): Promise<unknown>;
      }) => Promise<T>,
    ): Promise<T>;
  };
}

/**
 * Retry recorded pending automatic snapshots. Each retry uses the normal Git
 * gate → commit lock path and records the actual map revision present when the
 * commit was captured; if Git succeeds the captured state covers the entry.
 */
export async function retryPendingSnapshots(
  dataDir: string,
  opts?: RetryPendingSnapshotsOptions,
): Promise<RetryPendingSnapshotsResult> {
  const initial = await readState(dataDir);
  if (initial.entries.length === 0) {
    return { attempted: 0, committed: 0, failed: 0, remaining: 0 };
  }
  const service =
    opts?.service ??
    new (await import("./git-state-service.js")).GitStateService(dataDir);
  let committed = 0;
  let failed = 0;
  for (const entry of [...initial.entries]) {
    try {
      await service.withRepositoryWriteLock(entry.userId, async (session) => {
        await session.ensureRepo();
        await session.autoCommit(`retry-pending-snapshot: ${entry.message}`);
      });
      committed++;
      const capturedRevision = getMapRevision(path.join(dataDir, entry.userId));
      await clearSatisfiedPendingSnapshots(dataDir, entry.userId, capturedRevision);
    } catch (err) {
      failed++;
      const message = err instanceof Error ? err.message : String(err);
      await recordPendingSnapshot(dataDir, {
        userId: entry.userId,
        message: entry.message,
        error: message,
        requestedRevision: entry.requestedRevision,
      }).catch((recordErr: unknown) => {
        logWarn("git-pending-snapshots: failed to update pending error", {
          dataDir,
          entryId: entry.id,
          err: recordErr instanceof Error ? recordErr.message : String(recordErr),
        });
      });
    }
  }
  const remaining = (await readState(dataDir)).entries.length;
  if (committed > 0 || failed > 0) {
    logWarn("git-pending-snapshots: retry finished", {
      dataDir,
      attempted: initial.entries.length,
      committed,
      failed,
      remaining,
    });
  }
  return { attempted: initial.entries.length, committed, failed, remaining };
}
