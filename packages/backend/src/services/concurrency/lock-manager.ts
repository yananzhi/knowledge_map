/**
 * Hierarchical read/write lock manager for map data (design §3.1).
 *
 * Lock keys are structured and always acquired in global order:
 *   catalog < legacy < gate < identity < file   (then normalized scope, resource)
 * Within a key, shared holders may coexist; an exclusive holder is alone.
 * Waiters are served FIFO, and a shared request only joins when it is at the
 * queue head and no exclusive wait is ahead of it (writer priority).
 *
 * Every acquisition has an absolute deadline (interactive 10s, maintenance 60s)
 * and honours AbortSignal while queued. Waiter removal on timeout/abort never
 * affects held locks or other waiters.
 *
 * Transaction context travels through AsyncLocalStorage. Nested acquisition is
 * only accepted when the requested keys/modes are already held by the current
 * context; anything else is a DynamicLockError (no dynamic lock growth). After
 * the callback returns, the context is marked dead and reuse throws.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { DeadContextError, DynamicLockError, MapBusyError } from "./errors.js";
import {
  compareLockKeys,
  lockKeyId,
  lockKeyLabel,
  type LockKey,
  type LockMode,
} from "./scope-key.js";

export const INTERACTIVE_LOCK_TIMEOUT_MS = 10_000;
export const MAINTENANCE_LOCK_TIMEOUT_MS = 60_000;

export interface LockRequest {
  readonly key: LockKey;
  readonly mode: LockMode;
}

export interface LockAcquireOptions {
  /** Relative wait budget; ignored when `deadlineAt` is set. */
  timeoutMs?: number;
  /** Absolute epoch-ms deadline shared across the whole transaction. */
  deadlineAt?: number;
  signal?: AbortSignal;
  txId?: string;
  label?: string;
  /** Overall mode applied to gate keys by callers that construct requests. */
}

export interface TxContext {
  readonly txId: string;
  readonly label: string | undefined;
  readonly held: ReadonlyMap<string, LockMode>;
  readonly startedAt: number;
  alive: boolean;
}

export interface LockTraceEntry {
  readonly txId: string;
  readonly label: string | undefined;
  readonly keys: readonly string[];
  readonly acquiredAt: number;
  readonly releasedAt: number;
  readonly waitMs: number;
  readonly holdMs: number;
  readonly waitersAhead: number;
  readonly outcome: "ok" | "busy" | "aborted" | "error";
}

interface KeyWaiter {
  readonly txId: string;
  readonly mode: LockMode;
  readonly enqueuedAt: number;
  resolve: () => void;
  reject: (err: unknown) => void;
  timer: NodeJS.Timeout | null;
  signal: AbortSignal | undefined;
  onAbort: (() => void) | null;
  settled: boolean;
}

interface KeyState {
  readonly holders: Map<string, LockMode>;
  readonly queue: KeyWaiter[];
}

const txContextStorage = new AsyncLocalStorage<TxContext>();

/** Current transaction context, if any (may be dead after its callback returned). */
export function currentTxContext(): TxContext | undefined {
  return txContextStorage.getStore();
}

function modeCovers(held: LockMode, requested: LockMode): boolean {
  return held === "exclusive" || requested === "shared";
}

/**
 * Assert that the current transaction context is alive and already holds every
 * listed key at (at least) the requested mode. Throws DeadContextError for a
 * stale context, DynamicLockError when the current context did not pre-acquire
 * the key.
 */
export function assertHeld(keys: readonly LockKey[], mode: LockMode = "shared"): void {
  const ctx = txContextStorage.getStore();
  if (!ctx) {
    throw new DynamicLockError("no active transaction context: acquire declared locks first");
  }
  if (!ctx.alive) {
    throw new DeadContextError(`transaction context ${ctx.txId} is no longer alive`);
  }
  for (const key of keys) {
    const held = ctx.held.get(lockKeyId(key));
    if (!held) {
      throw new DynamicLockError(
        `lock ${lockKeyLabel(key)} was not declared before entering transaction ${ctx.txId}`,
      );
    }
    if (!modeCovers(held, mode)) {
      throw new DynamicLockError(
        `lock ${lockKeyLabel(key)} is held as ${held}, cannot use as ${mode} in transaction ${ctx.txId}`,
      );
    }
  }
}

/** True when the current context is alive and holds all keys in the mode. */
export function hasHeld(keys: readonly LockKey[], mode: LockMode = "shared"): boolean {
  const ctx = txContextStorage.getStore();
  if (!ctx?.alive) return false;
  return keys.every((key) => {
    const held = ctx.held.get(lockKeyId(key));
    return held !== undefined && modeCovers(held, mode);
  });
}

export class LockManager {
  private readonly states = new Map<string, KeyState>();
  private readonly trace: LockTraceEntry[] = [];
  private readonly maxTraceEntries: number;

  constructor(options: { maxTraceEntries?: number } = {}) {
    this.maxTraceEntries = options.maxTraceEntries ?? 200;
  }

  /**
   * Acquire all requests (in global key order) and run `fn` inside a fresh
   * transaction context. On failure, release any acquired keys in reverse.
   */
  async withLocks<T>(
    requests: readonly LockRequest[],
    options: LockAcquireOptions,
    fn: (ctx: TxContext) => Promise<T> | T,
  ): Promise<T> {
    const existing = txContextStorage.getStore();
    if (existing) {
      if (!existing.alive) {
        throw new DeadContextError(`transaction context ${existing.txId} is no longer alive`);
      }
      for (const request of requests) {
        const held = existing.held.get(lockKeyId(request.key));
        if (!held) {
          throw new DynamicLockError(
            `cannot acquire ${lockKeyLabel(request.key)} inside transaction ${existing.txId}: locks must be declared up-front`,
          );
        }
        if (!modeCovers(held, request.mode)) {
          throw new DynamicLockError(
            `cannot upgrade ${lockKeyLabel(request.key)} from ${held} to ${request.mode} inside transaction ${existing.txId}`,
          );
        }
      }
      return await fn(existing);
    }

    const normalized = normalizeRequests(requests);
    const txId = options.txId ?? randomUUID();
    const startedAt = Date.now();
    const deadlineAt =
      options.deadlineAt !== undefined
        ? options.deadlineAt
        : startedAt + (options.timeoutMs ?? INTERACTIVE_LOCK_TIMEOUT_MS);
    const acquired: LockRequest[] = [];
    let waitMs = 0;
    let waitersAhead = 0;

    try {
      for (const request of normalized) {
        const remaining = deadlineAt - Date.now();
        if (remaining <= 0) {
          throw new MapBusyError("queue_timeout", `lock acquire deadline exceeded before ${lockKeyLabel(request.key)}`, {
            resource: lockKeyLabel(request.key),
            waitedMs: Date.now() - startedAt,
          });
        }
        const queuedAt = Date.now();
        const waitInfo = await this.acquireKey(request, txId, deadlineAt, options.signal);
        waitMs += Date.now() - queuedAt;
        waitersAhead += waitInfo.waitersAhead;
        acquired.push(request);
      }
    } catch (err) {
      for (const request of [...acquired].reverse()) {
        this.releaseKey(request.key, txId);
      }
      this.recordTrace({
        txId,
        label: options.label,
        keys: normalized.map((r) => lockKeyLabel(r.key)),
        acquiredAt: startedAt,
        releasedAt: Date.now(),
        waitMs,
        holdMs: 0,
        waitersAhead,
        outcome: err instanceof MapBusyError ? (err.reason === "aborted" ? "aborted" : "busy") : "error",
      });
      throw err;
    }

    const held = new Map<string, LockMode>();
    for (const request of normalized) held.set(lockKeyId(request.key), request.mode);
    const ctx: TxContext = {
      txId,
      label: options.label,
      held,
      startedAt,
      alive: true,
    };
    const contextAcquiredAt = Date.now();
    let outcome: LockTraceEntry["outcome"] = "ok";
    try {
      return await txContextStorage.run(ctx, async () => await fn(ctx));
    } catch (err) {
      outcome = err instanceof DeadContextError ? "error" : "error";
      throw err;
    } finally {
      ctx.alive = false;
      const releasedAt = Date.now();
      for (const request of [...normalized].reverse()) {
        this.releaseKey(request.key, txId);
      }
      this.recordTrace({
        txId,
        label: options.label,
        keys: normalized.map((r) => lockKeyLabel(r.key)),
        acquiredAt: contextAcquiredAt,
        releasedAt,
        waitMs,
        holdMs: releasedAt - contextAcquiredAt,
        waitersAhead,
        outcome,
      });
    }
  }

  /** Acquire one key; resolves with queue position stats when granted. */
  private acquireKey(
    request: LockRequest,
    txId: string,
    deadlineAt: number,
    signal: AbortSignal | undefined,
  ): Promise<{ waitersAhead: number }> {
    const id = lockKeyId(request.key);
    let state = this.states.get(id);
    if (!state) {
      state = { holders: new Map(), queue: [] };
      this.states.set(id, state);
    }
    if (state.holders.size === 0 && state.queue.length === 0) {
      if (signal?.aborted) {
        return Promise.reject(
          new MapBusyError("aborted", `lock acquire aborted before ${lockKeyLabel(request.key)}`, {
            resource: lockKeyLabel(request.key),
            waitedMs: 0,
          }),
        );
      }
      state.holders.set(txId, request.mode);
      return Promise.resolve({ waitersAhead: 0 });
    }

    return new Promise((resolve, reject) => {
      const enqueuedAt = Date.now();
      const waitersAhead = state!.queue.length;
      const waiter: KeyWaiter = {
        txId,
        mode: request.mode,
        enqueuedAt,
        resolve: () => resolve({ waitersAhead }),
        reject,
        timer: null,
        signal,
        onAbort: null,
        settled: false,
      };
      // resolve/reject are assigned below after building the settle helpers.
      const settleReject = (err: unknown) => {
        if (waiter.settled) return;
        const idx = state!.queue.indexOf(waiter);
        if (idx >= 0) state!.queue.splice(idx, 1);
        waiter.settled = true;
        if (waiter.timer) clearTimeout(waiter.timer);
        if (signal && waiter.onAbort) signal.removeEventListener("abort", waiter.onAbort);
        reject(err);
        // Removing the head may unblock waiters behind it.
        this.drain(request.key);
      };
      waiter.reject = settleReject;
      waiter.resolve = () => {
        if (waiter.settled) return;
        waiter.settled = true;
        if (waiter.timer) clearTimeout(waiter.timer);
        if (signal && waiter.onAbort) signal.removeEventListener("abort", waiter.onAbort);
        resolve({ waitersAhead });
      };

      const remaining = Math.max(0, deadlineAt - Date.now());
      waiter.timer = setTimeout(() => {
        settleReject(
          new MapBusyError("queue_timeout", `lock ${lockKeyLabel(request.key)} not acquired within budget`, {
            resource: lockKeyLabel(request.key),
            waitedMs: Date.now() - enqueuedAt,
          }),
        );
      }, remaining);
      // Timer intentionally stays ref'd so pending waits settle before the event loop drains (write-lock precedent).

      if (signal) {
        const onAbort = () => {
          settleReject(
            new MapBusyError("aborted", `lock ${lockKeyLabel(request.key)} wait aborted`, {
              resource: lockKeyLabel(request.key),
              waitedMs: Date.now() - enqueuedAt,
            }),
          );
        };
        waiter.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) {
          onAbort();
          return;
        }
      }

      state!.queue.push(waiter);
      this.drain(request.key);
    });
  }

  private releaseKey(key: LockKey, txId: string): void {
    const id = lockKeyId(key);
    const state = this.states.get(id);
    if (!state) return;
    state.holders.delete(txId);
    this.drain(key);
    if (state.holders.size === 0 && state.queue.length === 0) {
      this.states.delete(id);
    }
  }

  private drain(key: LockKey): void {
    const id = lockKeyId(key);
    const state = this.states.get(id);
    if (!state) return;
    for (;;) {
      const head = state.queue[0];
      if (!head) break;
      if (state.holders.size === 0) {
        if (head.mode === "exclusive") {
          state.queue.shift();
          state.holders.set(head.txId, "exclusive");
          head.resolve();
          // Exclusive holder: stop until released.
          break;
        }
        // Grant all consecutive shared waiters at the head.
        while (state.queue.length > 0 && state.queue[0]!.mode === "shared") {
          const next = state.queue.shift()!;
          state.holders.set(next.txId, "shared");
          next.resolve();
        }
        continue;
      }
      // Some holders exist: shared requests may join only while no exclusive holder exists.
      const hasExclusive = [...state.holders.values()].some((m) => m === "exclusive");
      if (!hasExclusive && head.mode === "shared") {
        while (state.queue.length > 0 && state.queue[0]!.mode === "shared") {
          const next = state.queue.shift()!;
          state.holders.set(next.txId, "shared");
          next.resolve();
        }
        continue;
      }
      break;
    }
  }

  private recordTrace(entry: LockTraceEntry): void {
    this.trace.push(entry);
    if (this.trace.length > this.maxTraceEntries) this.trace.shift();
  }

  /** Read-only diagnostic snapshot (debug dashboard / tests). */
  snapshot(): Array<{
    key: string;
    holders: Array<{ txId: string; mode: LockMode }>;
    waiting: Array<{ txId: string; mode: LockMode; waitingMs: number }>;
  }> {
    const out: Array<{
      key: string;
      holders: Array<{ txId: string; mode: LockMode }>;
      waiting: Array<{ txId: string; mode: LockMode; waitingMs: number }>;
    }> = [];
    for (const [id, state] of this.states) {
      const now = Date.now();
      const key = id.split("\u0000").join(":");
      out.push({
        key,
        holders: [...state.holders.entries()].map(([txId, mode]) => ({ txId, mode })),
        waiting: state.queue.map((w) => ({ txId: w.txId, mode: w.mode, waitingMs: now - w.enqueuedAt })),
      });
    }
    return out;
  }

  snapshotTrace(): readonly LockTraceEntry[] {
    return [...this.trace];
  }
}

function normalizeRequests(requests: readonly LockRequest[]): LockRequest[] {
  const byId = new Map<string, LockRequest>();
  for (const request of requests) {
    const id = lockKeyId(request.key);
    const existing = byId.get(id);
    if (!existing || existing.mode === "shared") {
      byId.set(id, request);
    }
  }
  return [...byId.values()].sort((a, b) => compareLockKeys(a.key, b.key));
}

/** Process-wide manager shared by every MapService/coordinator instance. */
export const defaultLockManager = new LockManager();
