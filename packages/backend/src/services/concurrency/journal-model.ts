/**
 * Journal record model + step application shared by the transaction runner
 * and startup recovery (design §4.2). All paths stored in records are
 * POSIX-separated paths relative to the data root.
 */
import fse from "fs-extra";
import path from "node:path";
import { createHash } from "node:crypto";
import { atomicRename } from "./atomic-rename.js";
import {
  fingerprintPath,
  fingerprintsEqual,
  writeFileDurable,
  type FileFingerprint,
} from "./fs-atomic.js";
import { resolveDataRelative } from "./internal-paths.js";
import { ThirdStateError } from "./errors.js";

export const JOURNAL_FORMAT_VERSION = 1;

export type StepOperation = "write" | "delete" | "mkdir" | "rename";

export interface StepSide {
  readonly target: FileFingerprint;
  readonly source?: FileFingerprint;
}

export interface JournalStep {
  readonly index: number;
  readonly op: StepOperation;
  readonly target: string;
  readonly source?: string;
  readonly before: StepSide;
  readonly after: StepSide;
  readonly payload?: string;
}

export interface JournalManifest {
  readonly version: 1;
  readonly txId: string;
  readonly createdAt: string;
  readonly label: string | null;
  readonly maps: readonly string[];
  readonly steps: readonly JournalStep[];
}

export interface DecidedRecord {
  readonly version: 1;
  readonly txId: string;
  readonly manifestSha256: string;
  readonly decidedAt: string;
}

export interface DoneRecord {
  readonly version: 1;
  readonly txId: string;
  readonly doneAt: string;
}

export function serializeManifest(manifest: JournalManifest): string {
  return JSON.stringify(manifest, null, 2);
}

export function sha256Hex(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

export interface StepCurrentState {
  readonly state: "before" | "after" | "third";
  readonly target: FileFingerprint;
  readonly source?: FileFingerprint;
}

export async function evaluateStepState(
  step: JournalStep,
  dataRoot: string,
): Promise<StepCurrentState> {
  const targetPath = resolveDataRelative(dataRoot, step.target);
  const target = await fingerprintPath(targetPath);
  let source: FileFingerprint | undefined;
  if (step.op === "rename") {
    if (!step.source) throw new Error(`journal step ${step.index}: rename without source`);
    source = await fingerprintPath(resolveDataRelative(dataRoot, step.source));
  }
  const matchesAfter =
    fingerprintsEqual(target, step.after.target) &&
    (step.op !== "rename" ||
      (source !== undefined &&
        step.after.source !== undefined &&
        fingerprintsEqual(source, step.after.source)));
  if (matchesAfter) return { state: "after", target, source };
  const matchesBefore =
    fingerprintsEqual(target, step.before.target) &&
    (step.op !== "rename" ||
      (source !== undefined &&
        step.before.source !== undefined &&
        fingerprintsEqual(source, step.before.source)));
  if (matchesBefore) return { state: "before", target, source };
  return { state: "third", target, source };
}

export interface ApplyStepHooks {
  beforeStep?: (index: number) => void | Promise<void>;
  afterStep?: (index: number) => void | Promise<void>;
}

/**
 * Apply (or confirm already-applied) one journal step. Idempotent: returns
 * "already-applied" when the disk already matches the after-image.
 */
export async function applyJournalStep(
  step: JournalStep,
  dataRoot: string,
  stagingDir: string,
  hooks?: ApplyStepHooks,
): Promise<"applied" | "already-applied"> {
  await hooks?.beforeStep?.(step.index);
  const state = await evaluateStepState(step, dataRoot);
  if (state.state === "after") {
    await hooks?.afterStep?.(step.index);
    return "already-applied";
  }
  if (state.state === "third") {
    throw new ThirdStateError(
      `journal step ${step.index} (${step.op} ${step.target}) is in a third state`,
      step.index,
      step.target,
    );
  }

  const targetPath = resolveDataRelative(dataRoot, step.target);
  const targetDir = path.dirname(targetPath);
  switch (step.op) {
    case "write": {
      if (!step.payload) throw new Error(`journal step ${step.index}: write without payload`);
      const payloadPath = path.resolve(stagingDir, step.payload);
      const payload = await fse.readFile(payloadPath);
      await fse.ensureDir(targetDir);
      const tmp = path.join(
        targetDir,
        `.${path.basename(targetPath)}.tx-${step.index}-${process.pid}-${Date.now()}`,
      );
      try {
        await writeFileDurable(tmp, payload);
        await atomicRename(tmp, targetPath);
      } catch (err) {
        await fse.remove(tmp).catch(() => undefined);
        throw err;
      }
      break;
    }
    case "delete": {
      const tombstoneDir = path.join(stagingDir, "tombstone");
      await fse.ensureDir(tombstoneDir);
      const tombstone = path.join(tombstoneDir, `${step.index}`);
      try {
        await atomicRename(targetPath, tombstone);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "ENOENT") throw err;
      }
      break;
    }
    case "mkdir": {
      await fse.ensureDir(targetPath);
      break;
    }
    case "rename": {
      if (!step.source) throw new Error(`journal step ${step.index}: rename without source`);
      const sourcePath = resolveDataRelative(dataRoot, step.source);
      await fse.ensureDir(targetDir);
      await atomicRename(sourcePath, targetPath);
      break;
    }
  }

  const verified = await evaluateStepState(step, dataRoot);
  if (verified.state !== "after") {
    throw new Error(
      `journal step ${step.index} (${step.op} ${step.target}) did not reach after-image (state=${verified.state})`,
    );
  }
  await hooks?.afterStep?.(step.index);
  return "applied";
}
