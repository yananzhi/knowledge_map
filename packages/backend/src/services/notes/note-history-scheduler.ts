import { createHash, randomUUID } from "node:crypto";
import fse from "fs-extra";
import path from "node:path";
import { z } from "zod";
import { atomicRename } from "../concurrency/atomic-rename.js";
import { logWarn } from "../logger.js";

const SchedulerDateTimeSchema = z.string().datetime({ offset: true });

const PendingEntrySchema = z.object({
  nodeId: z.string().min(1),
  noteUid: z.string().uuid(),
  markdownSha256: z.string().regex(/^[a-f0-9]{64}$/),
  firstDirtyAt: SchedulerDateTimeSchema,
  lastEditedAt: SchedulerDateTimeSchema,
}).strict();

const SchedulerStateSchema = z.object({
  lastTimedCommitAt: SchedulerDateTimeSchema.nullable(),
  pending: z.array(PendingEntrySchema),
}).strict();

function normalizeSchedulerDateTime(value: string): string {
  return new Date(value).toISOString();
}

export type NoteHistoryPendingEntry = z.infer<typeof PendingEntrySchema>;

export interface NoteHistorySchedulerState {
  readonly lastTimedCommitAt: string | null;
  readonly pending: readonly NoteHistoryPendingEntry[];
}

export interface NoteHistoryCommitResult {
  readonly completed: readonly Pick<NoteHistoryPendingEntry, "noteUid" | "markdownSha256">[];
  readonly commitAt: string | null;
}

export interface NoteHistorySchedulerClock {
  now(): Date;
  schedule(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>;
  cancel(timer: ReturnType<typeof setTimeout>): void;
}

export interface NoteHistorySchedulerOptions {
  readonly mapDir: string;
  readonly onDue: (
    pending: readonly NoteHistoryPendingEntry[],
    lastTimedCommitAt: string | null,
  ) => Promise<NoteHistoryCommitResult>;
  readonly clock?: NoteHistorySchedulerClock;
}

const FIRST_CHANGE_LIMIT_MS = 10 * 60 * 1000;
const QUIET_PERIOD_MS = 2 * 60 * 1000;
const TIMED_COMMIT_GAP_MS = 5 * 60 * 1000;
const RETRY_DELAY_MS = 30 * 1000;
const DEFAULT_CLOCK: NoteHistorySchedulerClock = {
  now: () => new Date(),
  schedule: (callback, delayMs) => setTimeout(callback, delayMs),
  cancel: (timer) => clearTimeout(timer),
};

const sharedSchedulers = new Map<string, NoteHistoryScheduler>();

export function calculateNoteHistoryDueAt(
  pending: readonly Pick<NoteHistoryPendingEntry, "firstDirtyAt" | "lastEditedAt">[],
  lastTimedCommitAt: string | null,
): Date | null {
  if (pending.length === 0) return null;
  const first = Math.min(...pending.map((entry) => Date.parse(entry.firstDirtyAt)));
  const last = Math.max(...pending.map((entry) => Date.parse(entry.lastEditedAt)));
  const firstLimit = first + FIRST_CHANGE_LIMIT_MS;
  const quietPeriod = last + QUIET_PERIOD_MS;
  const due = Math.min(firstLimit, quietPeriod);
  const minimumGap = lastTimedCommitAt === null ? Number.NEGATIVE_INFINITY : Date.parse(lastTimedCommitAt) + TIMED_COMMIT_GAP_MS;
  return new Date(Math.max(due, minimumGap));
}

export function hashNoteMarkdown(markdown: string, assetHashes: readonly string[] = []): string {
  const hash = createHash("sha256").update(markdown, "utf8").update("\0");
  for (const assetHash of [...assetHashes].sort()) hash.update(assetHash, "utf8").update("\0");
  return hash.digest("hex");
}

export class NoteHistoryScheduler {
  static forMap(options: NoteHistorySchedulerOptions): NoteHistoryScheduler {
    const mapDir = path.resolve(options.mapDir);
    const key = process.platform === "win32" ? mapDir.toLocaleLowerCase("en-US") : mapDir;
    const existing = sharedSchedulers.get(key);
    if (existing) {
      existing.setHandler(options.onDue);
      return existing;
    }
    const scheduler = new NoteHistoryScheduler({ ...options, mapDir });
    sharedSchedulers.set(key, scheduler);
    return scheduler;
  }

  static stopAll(): void {
    for (const scheduler of sharedSchedulers.values()) scheduler.stop();
    sharedSchedulers.clear();
  }

  /** Drop all persisted work after a whole-map revert; in-flight callbacks become no-ops. */
  static async clearMap(mapDir: string): Promise<void> {
    const resolved = path.resolve(mapDir);
    const key = process.platform === "win32" ? resolved.toLocaleLowerCase("en-US") : resolved;
    const existing = sharedSchedulers.get(key);
    if (existing) {
      existing.stateEpoch += 1;
      existing.stop();
      existing.state = { lastTimedCommitAt: null, pending: [] };
      existing.loadPromise = null;
      existing.retryDelayMs = 0;
      await fse.remove(existing.statePath).catch((error: unknown) => {
        if (!isMissingError(error)) {
          logWarn("note-history-scheduler: failed to remove stale state after map revert", {
            mapDir: resolved,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      });
      return;
    }
    const statePath = path.join(resolved, ".kw-notes", "history-state", "scheduler.json");
    await fse.remove(statePath).catch((error: unknown) => {
      if (!isMissingError(error)) {
        logWarn("note-history-scheduler: failed to remove stale state after map revert", {
          mapDir: resolved,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  }

  /**
   * Drop scheduled history work for deleted node IDs. Cancels the shared
   * in-memory timer when present; otherwise filters the persisted state file.
   */
  static async removeNodes(mapDir: string, nodeIds: readonly string[]): Promise<number> {
    const deleted = new Set(nodeIds);
    if (deleted.size === 0) return 0;
    const resolved = path.resolve(mapDir);
    const key = process.platform === "win32" ? resolved.toLocaleLowerCase("en-US") : resolved;
    const existing = sharedSchedulers.get(key);
    if (existing) return existing.removeNodes(deleted);
    const statePath = path.join(resolved, ".kw-notes", "history-state", "scheduler.json");
    let parsed: z.infer<typeof SchedulerStateSchema>;
    try {
      parsed = SchedulerStateSchema.parse(await fse.readJson(statePath));
    } catch (error) {
      if (!isMissingError(error)) {
        logWarn("note-history-scheduler: failed to read persisted state for deletion", {
          mapDir: resolved,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return 0;
    }
    const pending = parsed.pending.filter((entry) => !deleted.has(entry.nodeId));
    const removed = parsed.pending.length - pending.length;
    if (removed === 0) return 0;
    const directory = path.dirname(statePath);
    const temporaryPath = path.join(directory, `.scheduler-remove-${randomUUID()}.tmp`);
    try {
      await fse.ensureDir(directory);
      await fse.writeFile(
        temporaryPath,
        `${JSON.stringify({ ...parsed, pending }, null, 2)}\n`,
        "utf8",
      );
      await atomicRename(temporaryPath, statePath);
    } catch (error) {
      logWarn("note-history-scheduler: failed to persist deletion cleanup", {
        mapDir: resolved,
        error: error instanceof Error ? error.message : String(error),
      });
      await fse.remove(temporaryPath).catch(() => undefined);
      return 0;
    }
    return removed;
  }

  private readonly statePath: string;
  private readonly clock: NoteHistorySchedulerClock;
  private state: NoteHistorySchedulerState = { lastTimedCommitAt: null, pending: [] };
  private handler: NoteHistorySchedulerOptions["onDue"];
  private loadPromise: Promise<void> | null = null;
  private mutationTail: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private processing = false;
  private retryDelayMs = 0;
  private stateEpoch = 0;

  constructor(options: NoteHistorySchedulerOptions) {
    this.statePath = path.join(options.mapDir, ".kw-notes", "history-state", "scheduler.json");
    this.handler = options.onDue;
    this.clock = options.clock ?? DEFAULT_CLOCK;
  }

  setHandler(handler: NoteHistorySchedulerOptions["onDue"]): void {
    this.handler = handler;
  }

  async recordChange(input: { readonly nodeId: string; readonly noteUid: string; readonly markdown: string; readonly assetHashes?: readonly string[] }): Promise<void> {
    await this.mutate(async () => {
      await this.load();
      const now = this.clock.now().toISOString();
      const hash = hashNoteMarkdown(input.markdown, input.assetHashes);
      const current = this.state.pending.find((entry) => entry.noteUid === input.noteUid);
      const next: NoteHistoryPendingEntry = {
        nodeId: input.nodeId,
        noteUid: input.noteUid,
        markdownSha256: hash,
        firstDirtyAt: current?.firstDirtyAt ?? now,
        lastEditedAt: now,
      };
      const pending = this.state.pending.filter((entry) => entry.noteUid !== input.noteUid);
      pending.push(next);
      this.state = { ...this.state, pending };
      await this.persist();
      this.retryDelayMs = 0;
      this.scheduleTimer();
    });
  }

  async removeNote(noteUid: string): Promise<void> {
    await this.mutate(async () => {
      await this.load();
      const pending = this.state.pending.filter((entry) => entry.noteUid !== noteUid);
      if (pending.length === this.state.pending.length) return;
      this.state = { ...this.state, pending };
      await this.persist();
      this.scheduleTimer();
    });
  }

  async removeNodes(nodeIds: ReadonlySet<string>): Promise<number> {
    let removed = 0;
    await this.mutate(async () => {
      await this.load();
      const pending = this.state.pending.filter((entry) => !nodeIds.has(entry.nodeId));
      removed = this.state.pending.length - pending.length;
      if (removed === 0) return;
      // Invalidate a concurrently running due callback so it cannot commit a
      // deleted node's snapshot after this cleanup.
      this.stateEpoch += 1;
      this.state = { ...this.state, pending };
      await this.persist();
      this.scheduleTimer();
    });
    return removed;
  }

  async getState(): Promise<NoteHistorySchedulerState> {
    await this.mutate(async () => this.load());
    return {
      lastTimedCommitAt: this.state.lastTimedCommitAt,
      pending: this.state.pending.map((entry) => ({ ...entry })),
    };
  }

  stop(): void {
    if (this.timer !== null) this.clock.cancel(this.timer);
    this.timer = null;
  }

  private async load(): Promise<void> {
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = (async () => {
      try {
        const raw: unknown = await fse.readJson(this.statePath);
        const parsed = SchedulerStateSchema.parse(raw);
        this.state = {
          lastTimedCommitAt: parsed.lastTimedCommitAt === null
            ? null
            : normalizeSchedulerDateTime(parsed.lastTimedCommitAt),
          pending: parsed.pending.map((entry) => ({
            ...entry,
            firstDirtyAt: normalizeSchedulerDateTime(entry.firstDirtyAt),
            lastEditedAt: normalizeSchedulerDateTime(entry.lastEditedAt),
          })),
        };
      } catch (error) {
        if (isMissingError(error)) return;
        this.loadPromise = null;
        throw new Error("note-history-scheduler: persisted state is invalid", { cause: error });
      }
    })();
    await this.loadPromise;
    this.scheduleTimer();
  }

  private scheduleTimer(): void {
    if (this.timer !== null) this.clock.cancel(this.timer);
    this.timer = null;
    if (this.processing || this.state.pending.length === 0) return;
    const dueAt = calculateNoteHistoryDueAt(this.state.pending, this.state.lastTimedCommitAt);
    if (!dueAt) return;
    const delay = Math.max(this.retryDelayMs, dueAt.getTime() - this.clock.now().getTime(), 0);
    this.timer = this.clock.schedule(() => {
      this.timer = null;
      void this.processDue();
    }, delay);
    this.timer.unref?.();
  }

  private async processDue(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    const epoch = this.stateEpoch;
    let retry = false;
    try {
      await this.mutate(async () => this.load());
      const pending = this.state.pending.map((entry) => ({ ...entry }));
      if (pending.length === 0) return;
      const result = await this.handler(pending, this.state.lastTimedCommitAt);
      if (epoch !== this.stateEpoch) return;
      await this.mutate(async () => {
        const completed = new Map(result.completed.map((entry) => [entry.noteUid, entry.markdownSha256]));
        const remaining = this.state.pending.filter((entry) => completed.get(entry.noteUid) !== entry.markdownSha256);
        this.state = {
          lastTimedCommitAt: result.commitAt
            ? normalizeSchedulerDateTime(result.commitAt)
            : this.state.lastTimedCommitAt,
          pending: remaining,
        };
        await this.persist();
      });
      retry = this.state.pending.length > 0;
    } catch (error) {
      if (epoch !== this.stateEpoch) return;
      retry = true;
      logWarn("note-history-scheduler: timed history attempt failed", {
        mapDir: path.dirname(path.dirname(path.dirname(this.statePath))),
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.processing = false;
      this.retryDelayMs = retry ? RETRY_DELAY_MS : 0;
      this.scheduleTimer();
    }
  }

  private async persist(): Promise<void> {
    const directory = path.dirname(this.statePath);
    await fse.ensureDir(directory);
    const temporaryPath = path.join(directory, `.scheduler-${randomUUID()}.tmp`);
    try {
      await fse.writeFile(temporaryPath, `${JSON.stringify(this.state, null, 2)}\n`, { flag: "wx" });
      await atomicRename(temporaryPath, this.statePath);
    } finally {
      await fse.remove(temporaryPath).catch(() => undefined);
    }
  }

  private async mutate<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.mutationTail.then(fn);
    this.mutationTail = result.then(() => undefined, () => undefined);
    return result;
  }
}

function isMissingError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
