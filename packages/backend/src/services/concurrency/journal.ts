/**
 * Transactional file publication with a write-ahead journal (design §4).
 *
 * Flow: acquire locks -> prepare (read latest, build after-images) -> stage
 * payload + manifest -> enter publish section -> DECIDED -> apply steps
 * (idempotent, resume by prefix) -> DONE -> bump revision once per map ->
 * release locks.
 *
 * Before DECIDED only internal staging exists; cancellation/errors clean it.
 * After DECIDED the transaction only rolls forward; ordinary I/O failures get
 * one immediate retry, and persistent failure isolates every participating map
 * before locks are released.
 */
import fse from "fs-extra";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { logWarn } from "../logger.js";
import {
  ABSENT_FINGERPRINT,
  fingerprintOfContent,
  fingerprintPath,
  fingerprintsEqual,
  writeFileAtomic,
  writeFileDurable,
  writeJsonAtomic,
} from "./fs-atomic.js";
import {
  ensureConcurrencyFormat,
  resolveInternalPaths,
  stagingDirOf,
  toDataRelative,
  type InternalPaths,
} from "./internal-paths.js";
import { isolateMapsForTx } from "./isolation.js";
import {
  JOURNAL_FORMAT_VERSION,
  applyJournalStep,
  serializeManifest,
  sha256Hex,
  type DecidedRecord,
  type DoneRecord,
  type JournalManifest,
  type JournalStep,
  type StepOperation,
} from "./journal-model.js";
import {
  assertHeld,
  defaultLockManager,
  type LockManager,
  type LockRequest,
} from "./lock-manager.js";
import { MapBusyError, MapIsolatedError, MapRecoveryPendingError } from "./errors.js";
import {
  beginMapPublish,
  endMapPublish,
  getMapIsolation,
  getMapRevision,
  isMapIsolated,
} from "./runtime-state.js";
import {
  makeLockKey,
  resolvePhysicalPath,
  toScopeKey,
  type LockMode,
} from "./scope-key.js";

export interface TransactionHooks {
  afterPrepare?: () => void | Promise<void>;
  beforeDecide?: () => void | Promise<void>;
  afterDecide?: () => void | Promise<void>;
  beforeStep?: (index: number) => void | Promise<void>;
  afterStep?: (index: number) => void | Promise<void>;
  afterAllSteps?: () => void | Promise<void>;
  afterDone?: () => void | Promise<void>;
}

export interface TxBuilder {
  readonly dataRoot: string;
  readonly changed: boolean;
  write(targetAbs: string, content: string | Buffer): Promise<void>;
  delete(targetAbs: string): Promise<void>;
  mkdir(targetAbs: string): Promise<void>;
  rename(sourceAbs: string, targetAbs: string): Promise<void>;
}

export interface RunTransactionOptions<T> {
  /** Data directory (any path in the data root); internal state lives at the resolved root. */
  readonly dataDir: string;
  /** Physical map directories affected by this transaction. */
  readonly mapDirs: readonly string[];
  readonly gateMode?: "shared" | "exclusive";
  /** Whether a committed change bumps the map revision (default true; initialization sets false). */
  readonly bumpRevision?: boolean;
  readonly extraLocks?: readonly LockRequest[];
  readonly timeoutMs?: number;
  readonly deadlineAt?: number;
  readonly signal?: AbortSignal;
  readonly label?: string;
  readonly txId?: string;
  readonly hooks?: TransactionHooks;
  readonly lockManager?: LockManager;
  readonly prepare: (builder: TxBuilder) => Promise<T> | T;
}

export interface TransactionResult<T> {
  readonly committed: boolean;
  readonly changed: boolean;
  readonly txId: string;
  readonly value: T;
  readonly revisions: Readonly<Record<string, number>>;
  readonly appliedSteps: number;
}

interface PendingStep {
  op: StepOperation;
  target: string;
  source?: string;
  before: JournalStep["before"];
  after: JournalStep["after"];
  content?: Buffer;
}

class Builder implements TxBuilder {
  private readonly pending: PendingStep[] = [];
  private readonly touched = new Set<string>();

  constructor(readonly dataRoot: string) {}

  get changed(): boolean {
    return this.pending.length > 0;
  }

  get steps(): readonly PendingStep[] {
    return this.pending;
  }

  private touch(label: string, pathAbs: string): string {
    const rel = toDataRelative(this.dataRoot, pathAbs);
    if (this.touched.has(rel)) {
      throw new Error(`concurrency: path "${rel}" is modified by more than one step in the same transaction`);
    }
    if (label === "target" && this.touched.size > 0) {
      // source paths are inserted into touched too; see rename()
    }
    this.touched.add(rel);
    return rel;
  }

  async write(targetAbs: string, content: string | Buffer): Promise<void> {
    const buf = typeof content === "string" ? Buffer.from(content, "utf-8") : content;
    const target = toDataRelative(this.dataRoot, targetAbs);
    const current = await fingerprintPath(path.resolve(this.dataRoot, target));
    if (current.kind === "dir") {
      throw new Error(`concurrency: cannot write file over directory "${target}"`);
    }
    const after = fingerprintOfContent(buf);
    if (fingerprintsEqual(current, after)) return;
    // Only commit the touch after the no-op check, so a no-op followed by a real write on the same path is allowed.
    if (this.touched.has(target)) {
      throw new Error(`concurrency: path "${target}" is modified by more than one step in the same transaction`);
    }
    this.touched.add(target);
    this.pending.push({
      op: "write",
      target,
      before: { target: current },
      after: { target: after },
      content: buf,
    });
  }

  async delete(targetAbs: string): Promise<void> {
    const target = toDataRelative(this.dataRoot, targetAbs);
    const current = await fingerprintPath(path.resolve(this.dataRoot, target));
    if (current.kind === "absent") return;
    // Directories are supported: apply moves the whole directory atomically to
    // the transaction tombstone (same-volume rename), and recovery verifies the
    // after-image (absent) identically to file deletes.
    if (this.touched.has(target)) {
      throw new Error(`concurrency: path "${target}" is modified by more than one step in the same transaction`);
    }
    this.touched.add(target);
    this.pending.push({
      op: "delete",
      target,
      before: { target: current },
      after: { target: ABSENT_FINGERPRINT },
    });
  }

  async mkdir(targetAbs: string): Promise<void> {
    const target = toDataRelative(this.dataRoot, targetAbs);
    const current = await fingerprintPath(path.resolve(this.dataRoot, target));
    if (current.kind === "dir") return;
    if (current.kind === "file") {
      throw new Error(`concurrency: cannot create directory over file "${target}"`);
    }
    if (this.touched.has(target)) {
      throw new Error(`concurrency: path "${target}" is modified by more than one step in the same transaction`);
    }
    this.touched.add(target);
    this.pending.push({
      op: "mkdir",
      target,
      before: { target: ABSENT_FINGERPRINT },
      after: { target: { kind: "dir" } },
    });
  }

  async rename(sourceAbs: string, targetAbs: string): Promise<void> {
    const source = toDataRelative(this.dataRoot, sourceAbs);
    const target = toDataRelative(this.dataRoot, targetAbs);
    if (source === target) return;
    if (this.touched.has(source) || this.touched.has(target)) {
      throw new Error(
        `concurrency: rename ${source} -> ${target} touches a path already modified in this transaction`,
      );
    }
    const sourceBefore = await fingerprintPath(path.resolve(this.dataRoot, source));
    if (sourceBefore.kind === "absent") {
      throw new Error(`concurrency: rename source "${source}" does not exist`);
    }
    const targetBefore = await fingerprintPath(path.resolve(this.dataRoot, target));
    if (targetBefore.kind !== "absent") {
      throw new Error(`concurrency: rename target "${target}" already exists`);
    }
    this.touched.add(source);
    this.touched.add(target);
    this.pending.push({
      op: "rename",
      source,
      target,
      before: { target: ABSENT_FINGERPRINT, source: sourceBefore },
      after: { target: sourceBefore, source: ABSENT_FINGERPRINT },
    });
  }
}

function assertMapsWritable(mapDirs: readonly string[]): void {
  for (const mapDir of mapDirs) {
    if (isMapIsolated(mapDir)) {
      const rec = getMapIsolation(mapDir);
      throw new MapIsolatedError(
        `map "${mapDir}" is isolated (transaction ${rec?.txId ?? "unknown"}: ${rec?.reason ?? "unknown"})`,
        { operationId: rec?.txId ?? null },
      );
    }
  }
}

function readRevisions(mapDirs: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const mapDir of mapDirs) out[toScopeKey(mapDir)] = getMapRevision(mapDir);
  return out;
}

function abortError(what: string): MapBusyError {
  return new MapBusyError("aborted", `transaction aborted ${what}`, { waitedMs: 0 });
}

export async function runFileTransaction<T>(
  options: RunTransactionOptions<T>,
): Promise<TransactionResult<T>> {
  const paths = resolveInternalPaths(options.dataDir);
  const { dataRoot } = paths;
  const mapDirs = [...new Set(options.mapDirs.map((dir) => resolvePhysicalPath(dir)))];
  const mapRels = mapDirs.map((dir) => toDataRelative(dataRoot, dir));
  const gateMode: LockMode = options.gateMode ?? "exclusive";
  const lockRequests: LockRequest[] = [
    ...mapDirs.map((dir) => ({ key: makeLockKey("gate", toScopeKey(dir), ""), mode: gateMode })),
    ...(options.extraLocks ?? []),
  ];
  const lockManager = options.lockManager ?? defaultLockManager;
  const txId = options.txId ?? randomUUID();
  const hooks = options.hooks;

  return lockManager.withLocks(
    lockRequests,
    {
      txId,
      label: options.label,
      deadlineAt: options.deadlineAt,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
    },
    async (ctx) => {
      assertHeld(
        mapDirs.map((dir) => makeLockKey("gate", toScopeKey(dir), "")),
        gateMode,
      );
      assertMapsWritable(mapDirs);
      if (options.signal?.aborted) throw abortError("before prepare");
      await ensureConcurrencyFormat(paths);

      const builder = new Builder(dataRoot);
      const value = await options.prepare(builder);
      await hooks?.afterPrepare?.();
      if (!builder.changed) {
        return {
          committed: false,
          changed: false,
          txId: ctx.txId,
          value,
          revisions: readRevisions(mapDirs),
          appliedSteps: 0,
        };
      }

      if (options.signal?.aborted) throw abortError("before staging");
      // A transaction only touches files inside the data root; verify the staging
      // and target paths share one filesystem before DECIDED.
      const stagingDir = stagingDirOf(paths, txId);
      const journalDir = path.join(paths.journalRoot, txId);
      const payloadDir = path.join(stagingDir, "payload");
      const steps: JournalStep[] = [];

      try {
        await fse.ensureDir(payloadDir);
        await fse.ensureDir(journalDir);
        for (let index = 0; index < builder.steps.length; index++) {
          const pending = builder.steps[index]!;
          const step: JournalStep = {
            index,
            op: pending.op,
            target: pending.target,
            ...(pending.source !== undefined ? { source: pending.source } : {}),
            before: pending.before,
            after: pending.after,
          };
          if (pending.op === "write" && pending.content) {
            const payloadName = `payload/${index}`;
            const payloadAbs = path.join(stagingDir, payloadName);
            await writeFileDurable(payloadAbs, pending.content);
            steps.push({ ...step, payload: payloadName });
          } else {
            steps.push(step);
          }
        }
      } catch (err) {
        // Staging failed before any decision: clean up internal files only.
        await fse.remove(stagingDir).catch(() => undefined);
        await fse.remove(journalDir).catch(() => undefined);
        throw err;
      }

      const manifest: JournalManifest = {
        version: JOURNAL_FORMAT_VERSION,
        txId,
        createdAt: new Date().toISOString(),
        label: options.label ?? null,
        maps: mapRels,
        steps,
      };
      const manifestText = serializeManifest(manifest);
      const manifestSha256 = sha256Hex(manifestText);
      try {
        await writeFileAtomic(path.join(journalDir, "manifest.json"), manifestText);
      } catch (err) {
        await fse.remove(stagingDir).catch(() => undefined);
        await fse.remove(journalDir).catch(() => undefined);
        throw err;
      }

      // From here on publishTransaction owns pre-decide cleanup and MUST NOT
      // have the journal removed after DECIDED landed.
      return await publishTransaction({
        paths,
        txId,
        mapDirs,
        manifest,
        manifestSha256,
        stagingDir,
        journalDir,
        steps,
        hooks,
        signal: options.signal,
        value,
        bumpRevision: options.bumpRevision !== false,
      });
    },
  );
}

interface PublishParams<T> {
  paths: InternalPaths;
  txId: string;
  mapDirs: readonly string[];
  manifest: JournalManifest;
  manifestSha256: string;
  stagingDir: string;
  journalDir: string;
  steps: readonly JournalStep[];
  hooks: TransactionHooks | undefined;
  signal: AbortSignal | undefined;
  value: T;
  bumpRevision: boolean;
}

async function publishTransaction<T>(params: PublishParams<T>): Promise<TransactionResult<T>> {
  const {
    paths,
    txId,
    mapDirs,
    manifest,
    manifestSha256,
    stagingDir,
    journalDir,
    steps,
    hooks,
    signal,
    value,
    bumpRevision,
  } = params;
  const { dataRoot } = paths;
  let publishOpen = false;
  let decidedLanded = false;

  const closePublish = (committed: boolean) => {
    if (!publishOpen) return;
    publishOpen = false;
    for (const mapDir of mapDirs) endMapPublish(mapDir, committed && bumpRevision);
  };

  try {
    if (signal?.aborted) throw abortError("before deciding");
    assertMapsWritable(mapDirs);
    await hooks?.beforeDecide?.();
    if (signal?.aborted) throw abortError("before deciding");

    // Enter publish section synchronously before any visible write.
    for (const mapDir of mapDirs) beginMapPublish(mapDir);
    publishOpen = true;

    const decided: DecidedRecord = {
      version: 1,
      txId,
      manifestSha256,
      decidedAt: new Date().toISOString(),
    };
    const decidedPath = path.join(journalDir, "DECIDED.json");
    const decidedTmp = path.join(journalDir, "DECIDED.tmp");
    try {
      await writeJsonAtomic(decidedTmp, decided);
      await fse.rename(decidedTmp, decidedPath);
      decidedLanded = true;
    } catch (err) {
      // Decide whether the record actually landed before choosing rollback vs isolation.
      let landed = false;
      try {
        const text = await fse.readFile(decidedPath, "utf-8");
        const parsed = JSON.parse(text) as Partial<DecidedRecord>;
        landed = parsed.manifestSha256 === manifestSha256 && parsed.txId === txId;
      } catch {
        landed = false;
      }
      if (landed) {
        // The record is durable; continue as decided.
        decidedLanded = true;
      } else {
        closePublish(false);
        const tmpExists = await fse.pathExists(decidedTmp);
        if (tmpExists) {
          await isolateMapsForTx(paths, mapDirs, txId, "decided record state unknown");
          throw new MapRecoveryPendingError(
            `transaction ${txId} could not determine whether DECIDED landed; maps isolated`,
            { operationId: txId },
          );
        }
        await fse.remove(stagingDir).catch(() => undefined);
        await fse.remove(journalDir).catch(() => undefined);
        throw err;
      }
    }
    await hooks?.afterDecide?.();

    // Apply steps; one immediate retry on ordinary I/O failure.
    let attempt = 0;
    let appliedSteps = 0;
    for (;;) {
      appliedSteps = 0;
      try {
        for (const step of steps) {
          const result = await applyJournalStep(step, dataRoot, stagingDir, hooks);
          if (result === "applied") appliedSteps += 1;
          else appliedSteps += 1;
        }
        break;
      } catch (err) {
        if (err instanceof MapIsolatedError) {
          closePublish(false);
          throw err;
        }
        attempt += 1;
        if (attempt === 1) {
          logWarn("concurrency: transaction apply failed; retrying once", {
            txId,
            err: err instanceof Error ? err.message : String(err),
          });
          continue;
        }
        await isolateMapsForTx(
          paths,
          mapDirs,
          txId,
          `apply failed after retry: ${err instanceof Error ? err.message : String(err)}`,
        ).catch((isoErr: unknown) => {
          logWarn("concurrency: failed to persist isolation marker", {
            txId,
            err: isoErr instanceof Error ? isoErr.message : String(isoErr),
          });
        });
        closePublish(false);
        throw new MapIsolatedError(
          `transaction ${txId} failed to apply after retry; participating maps isolated`,
          { operationId: txId },
        );
      }
    }
    await hooks?.afterAllSteps?.();

    // Mark DONE, then publish revision/identity counters (one bump per map via endPublish).
    const done: DoneRecord = { version: 1, txId, doneAt: new Date().toISOString() };
    await writeJsonAtomic(path.join(journalDir, "DONE.json"), done);
    closePublish(true);

    const revisions: Record<string, number> = {};
    for (const mapDir of mapDirs) revisions[toScopeKey(mapDir)] = getMapRevision(mapDir);

    await hooks?.afterDone?.();

    // Cleanup after DONE is best-effort; startup recovery sweeps leftovers.
    await fse.remove(stagingDir).catch((cleanupErr: unknown) => {
      logWarn("concurrency: failed to clean staging after DONE (recovery will sweep)", {
        txId,
        err: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
      });
    });
    await fse.remove(journalDir).catch((cleanupErr: unknown) => {
      logWarn("concurrency: failed to clean journal dir after DONE (recovery will sweep)", {
        txId,
        err: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
      });
    });

    return {
      committed: true,
      changed: true,
      txId,
      value,
      revisions,
      appliedSteps,
    };
  } catch (err) {
    closePublish(false);
    if (err instanceof MapRecoveryPendingError || err instanceof MapIsolatedError) {
      throw err;
    }
    if (!decidedLanded) {
      // Aborted or failed before the durable decision: remove our internal
      // staging/journal immediately; no business target was written.
      await fse.remove(stagingDir).catch((cleanupErr: unknown) => {
        logWarn("concurrency: failed to clean staging after pre-decide failure", {
          txId,
          err: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
        });
      });
      await fse.remove(journalDir).catch((cleanupErr: unknown) => {
        logWarn("concurrency: failed to clean journal after pre-decide failure", {
          txId,
          err: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
        });
      });
    }
    throw err;
  }
}
