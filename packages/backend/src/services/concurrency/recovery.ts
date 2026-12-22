/**
 * Startup recovery of `.kw-concurrency` (design §4.2, T09).
 *
 * Ownership of the data root is a precondition (no live writer). Scan:
 *   - journal/<txId>/ with DONE           -> sweep journal + staging
 *   - journal/<txId>/ with DECIDED        -> roll forward idempotently; on
 *                                            unrecoverable state isolate its maps
 *   - journal/<txId>/ without DECIDED     -> rollback (internal cleanup only)
 *   - leftover staging/<txId> w/o journal -> sweep
 * A decided/manifest-corrupt journal whose affected maps cannot be determined
 * blocks startup (RecoveryUnresolvedError).
 */
import fse from "fs-extra";
import path from "node:path";
import { logWarn } from "../logger.js";
import { RecoveryUnresolvedError } from "./errors.js";
import { writeJsonAtomic } from "./fs-atomic.js";
import {
  ensureConcurrencyFormat,
  resolveDataRelative,
  resolveInternalPaths,
  stagingDirOf,
  toDataRelative,
  type InternalPaths,
} from "./internal-paths.js";
import { isolateMapsForTx, loadPersistedIsolation, listRuntimeIsolatedMaps } from "./isolation.js";
import {
  JOURNAL_FORMAT_VERSION,
  applyJournalStep,
  sha256Hex,
  type DecidedRecord,
  type DoneRecord,
  type JournalManifest,
  type JournalStep,
} from "./journal-model.js";
import { bumpMapRevision } from "./runtime-state.js";

export interface RecoverySummary {
  readonly rolledForward: string[];
  readonly rolledBack: string[];
  readonly cleanedDone: string[];
  readonly cleanedStaging: string[];
  readonly failed: Array<{ txId: string; message: string }>;
  readonly isolatedMaps: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseManifest(raw: unknown, txId: string): JournalManifest {
  if (!isRecord(raw)) throw new RecoveryUnresolvedError(`journal ${txId}: manifest is not an object`);
  if (raw.version !== JOURNAL_FORMAT_VERSION) {
    throw new RecoveryUnresolvedError(`journal ${txId}: unsupported manifest version ${String(raw.version)}`);
  }
  if (raw.txId !== txId) {
    throw new RecoveryUnresolvedError(`journal ${txId}: manifest txId mismatch (${String(raw.txId)})`);
  }
  // Empty maps are valid for non-map data transactions such as ChatService
  // session JSON + _index.json atomic updates (no map gate acquired).
  if (!Array.isArray(raw.maps) || raw.maps.some((m) => typeof m !== "string")) {
    throw new RecoveryUnresolvedError(`journal ${txId}: manifest maps invalid`);
  }
  if (!Array.isArray(raw.steps)) {
    throw new RecoveryUnresolvedError(`journal ${txId}: manifest steps invalid`);
  }
  const steps: JournalStep[] = [];
  for (let i = 0; i < raw.steps.length; i++) {
    const step = raw.steps[i];
    if (!isRecord(step)) throw new RecoveryUnresolvedError(`journal ${txId}: step ${i} is not an object`);
    const op = step.op;
    if (op !== "write" && op !== "delete" && op !== "mkdir" && op !== "rename") {
      throw new RecoveryUnresolvedError(`journal ${txId}: step ${i} has invalid op ${String(op)}`);
    }
    if (step.index !== i) throw new RecoveryUnresolvedError(`journal ${txId}: step index mismatch at ${i}`);
    if (typeof step.target !== "string") throw new RecoveryUnresolvedError(`journal ${txId}: step ${i} missing target`);
    if (op === "rename" && typeof step.source !== "string") {
      throw new RecoveryUnresolvedError(`journal ${txId}: step ${i} rename missing source`);
    }
    if (!isRecord(step.before) || !isRecord(step.after)) {
      throw new RecoveryUnresolvedError(`journal ${txId}: step ${i} missing fingerprints`);
    }
    steps.push(step as unknown as JournalStep);
  }
  return {
    version: 1,
    txId,
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : new Date(0).toISOString(),
    label: typeof raw.label === "string" ? raw.label : null,
    maps: raw.maps as string[],
    steps,
  };
}

async function readJsonFileStrict(file: string, what: string): Promise<unknown> {
  let text: string;
  try {
    text = await fse.readFile(file, "utf-8");
  } catch (err) {
    throw new RecoveryUnresolvedError(
      `${what}: cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (err) {
    throw new RecoveryUnresolvedError(`${what}: invalid JSON in ${file}`, { cause: err });
  }
}

function mapDirsFromManifest(paths: InternalPaths, manifest: JournalManifest): string[] {
  const dirs: string[] = [];
  for (const rel of manifest.maps) {
    if (rel === "." || rel === "") {
      throw new RecoveryUnresolvedError(`journal ${manifest.txId}: map path may not be the data root`);
    }
    try {
      dirs.push(resolveDataRelative(paths.dataRoot, rel));
    } catch (err) {
      throw new RecoveryUnresolvedError(
        `journal ${manifest.txId}: illegal map path "${rel}"`,
        { cause: err },
      );
    }
  }
  return dirs;
}

async function safeRemove(target: string, ctx: Record<string, unknown>): Promise<void> {
  try {
    await fse.remove(target);
  } catch (err) {
    logWarn("concurrency-recovery: cleanup failed", {
      ...ctx,
      target,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function recoverConcurrencyState(dataDirOrRoot: string): Promise<RecoverySummary> {
  const paths = resolveInternalPaths(dataDirOrRoot);
  await ensureConcurrencyFormat(paths);
  await loadPersistedIsolation(paths);

  const rolledForward: string[] = [];
  const rolledBack: string[] = [];
  const cleanedDone: string[] = [];
  const cleanedStaging: string[] = [];
  const failed: Array<{ txId: string; message: string }> = [];
  const keptTxIds = new Set<string>();

  let journalEntries: import("node:fs").Dirent[] = [];
  try {
    journalEntries = await fse.readdir(paths.journalRoot, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      throw new RecoveryUnresolvedError(
        `concurrency-recovery: cannot read journal root: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
  }

  for (const entry of journalEntries) {
    if (!entry.isDirectory()) {
      if (entry.name.startsWith(".") || entry.name.endsWith(".tmp")) {
        await safeRemove(path.join(paths.journalRoot, entry.name), { txId: entry.name });
        continue;
      }
      throw new RecoveryUnresolvedError(`concurrency-recovery: unknown entry in journal root: ${entry.name}`);
    }
    const txId = entry.name;
    const journalDir = path.join(paths.journalRoot, txId);
    const stagingDir = stagingDirOf(paths, txId);
    const manifestPath = path.join(journalDir, "manifest.json");
    const decidedPath = path.join(journalDir, "DECIDED.json");
    const donePath = path.join(journalDir, "DONE.json");

    const hasDecided = await fse.pathExists(decidedPath);
    const hasDone = await fse.pathExists(donePath);
    const hasManifest = await fse.pathExists(manifestPath);

    if (!hasDecided && !hasDone) {
      // Prepared only (manifest may even be half-written): no DECIDED record means
      // no visible write ever began, so rollback is internal cleanup only.
      await safeRemove(stagingDir, { txId });
      await safeRemove(journalDir, { txId });
      rolledBack.push(txId);
      cleanedStaging.push(txId);
      continue;
    }

    if (hasDone) {
      let doneValid = false;
      try {
        const doneRaw = await readJsonFileStrict(donePath, `journal ${txId} DONE`);
        doneValid = isRecord(doneRaw) && doneRaw.txId === txId;
      } catch {
        doneValid = false;
      }
      if (doneValid) {
        await safeRemove(stagingDir, { txId });
        await safeRemove(journalDir, { txId });
        cleanedDone.push(txId);
        cleanedStaging.push(txId);
        continue;
      }
      if (!hasDecided) {
        throw new RecoveryUnresolvedError(
          `journal ${txId}: DONE record is corrupt and no DECIDED record exists; state unknown`,
        );
      }
      // DONE corrupt but DECIDED present: treat as still decided and roll forward.
    }

    if (!hasManifest) {
      throw new RecoveryUnresolvedError(
        `concurrency-recovery: journal ${txId} has DECIDED but no manifest; scope unknown`,
      );
    }

    const manifestRaw = await readJsonFileStrict(manifestPath, `journal ${txId}`);
    const manifest = parseManifest(manifestRaw, txId);
    const mapDirs = mapDirsFromManifest(paths, manifest);

    // DECIDED present: verify manifest hash, then roll forward.
    let decided: DecidedRecord | null = null;
    try {
      const manifestText = await fse.readFile(manifestPath, "utf-8");
      const decidedRaw = await readJsonFileStrict(decidedPath, `journal ${txId} DECIDED`);
      if (
        isRecord(decidedRaw) &&
        decidedRaw.txId === txId &&
        typeof decidedRaw.manifestSha256 === "string" &&
        typeof decidedRaw.decidedAt === "string"
      ) {
        if (decidedRaw.manifestSha256 === sha256Hex(manifestText)) {
          decided = {
            version: 1,
            txId,
            manifestSha256: decidedRaw.manifestSha256,
            decidedAt: decidedRaw.decidedAt,
          };
        }
      }
    } catch (err) {
      logWarn("concurrency-recovery: DECIDED verification error", {
        txId,
        err: err instanceof Error ? err.message : String(err),
      });
    }

    if (!decided) {
      const reason = "corrupt DECIDED/manifest digest";
      await isolateMapsForTx(paths, mapDirs, txId, reason).catch((err: unknown) => {
        logWarn("concurrency-recovery: persist isolation failed", {
          txId,
          err: err instanceof Error ? err.message : String(err),
        });
      });
      failed.push({ txId, message: reason });
      keptTxIds.add(txId);
      continue;
    }

    try {
      for (const step of manifest.steps) {
        await applyJournalStep(step, paths.dataRoot, stagingDir);
      }
      const done: DoneRecord = { version: 1, txId, doneAt: new Date().toISOString() };
      await writeJsonAtomic(donePath, done);
      for (const mapDir of mapDirs) bumpMapRevision(mapDir);
      await safeRemove(stagingDir, { txId });
      await safeRemove(journalDir, { txId });
      rolledForward.push(txId);
      cleanedStaging.push(txId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logWarn("concurrency-recovery: roll-forward failed; isolating affected maps", {
        txId,
        maps: manifest.maps,
        err: message,
      });
      await isolateMapsForTx(paths, mapDirs, txId, `recovery failed: ${message}`).catch((isoErr: unknown) => {
        logWarn("concurrency-recovery: persist isolation failed", {
          txId,
          err: isoErr instanceof Error ? isoErr.message : String(isoErr),
        });
      });
      failed.push({ txId, message });
      keptTxIds.add(txId);
    }
  }

  // Sweep staging directories that no retained journal references.
  let stagingEntries: import("node:fs").Dirent[] = [];
  try {
    stagingEntries = await fse.readdir(paths.stagingRoot, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      throw new RecoveryUnresolvedError(
        `concurrency-recovery: cannot read staging root: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
  }
  for (const entry of stagingEntries) {
    if (keptTxIds.has(entry.name) && entry.isDirectory()) continue;
    const target = path.join(paths.stagingRoot, entry.name);
    await safeRemove(target, { staging: entry.name });
    if (!entry.isDirectory() || !keptTxIds.has(entry.name)) cleanedStaging.push(entry.name);
  }

  const isolatedMaps = listRuntimeIsolatedMaps().map(({ mapDir }) => {
    try {
      return toDataRelative(paths.dataRoot, mapDir);
    } catch {
      return mapDir;
    }
  });

  return {
    rolledForward,
    rolledBack,
    cleanedDone,
    cleanedStaging,
    failed,
    isolatedMaps,
  };
}
