/**
 * Per-user FIFO write lock with reentrance tracking and bounded wait.
 *
 * Extracted from MapService so that the concurrency primitive is independent of
 * the map-data service. This breaks the previous map-service ↔ git-state-service
 * dependency ring: git-state now depends on {@link MapWriteLock} (the minimal
 * lock+revision surface) instead of the full MapService type.
 *
 * Design notes (preserved from the original MapService implementation):
 *
 * We use an explicit FIFO waiter queue rather than the simpler "chained Promise"
 * pattern because chained promises cannot cleanly support wait-timeout-with-
 * give-up: a waiter that times out would either resolve its promise (falsely
 * signalling the lock is free to the next waiter) or never resolve it (hanging
 * the next waiter forever). With an explicit queue, a timed-out waiter removes
 * itself and rejects only its own promise — the lock holder and other waiters
 * are unaffected.
 *
 * Reentrance is tracked via an AsyncLocalStorage slot — each concurrent call
 * stack that holds a lock gets a Set<string> of userIds it holds. A nested call
 * from the *same* async context runs immediately (no re-acquire), preventing
 * deadlock from nested withWriteLock calls.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { logInfo, logWarn } from "../logger.js";

/** Info about which session currently holds a user's write lock. */
export interface LockHolder {
  sessionId: string;
  acquiredAt: number;
}

/** Thrown when a `withWriteLockTimed` call waits past its timeout without
 *  acquiring the lock. The caller never held the lock, so there is nothing
 *  to clean up — the pending Promise simply resolves when the real holder
 *  releases. This is the "queue give-up" signal: a chat turn or edit that
 *  waits too long aborts with this error instead of holding an SSE connection
 *  open indefinitely. */
export class LockAcquireTimeoutError extends Error {
  readonly userId: string;
  readonly waitMs: number;
  readonly holder: LockHolder | null;
  constructor(userId: string, waitMs: number, holder: LockHolder | null) {
    super(`write lock acquire timed out after ${waitMs}ms for user ${userId}${holder ? ` (held by session ${holder.sessionId})` : ""}`);
    this.name = "LockAcquireTimeoutError";
    this.userId = userId;
    this.waitMs = waitMs;
    this.holder = holder;
  }
}

/** AbortError with a descriptive message. AbortSignal.abort() alone produces
 *  "This operation was aborted" without context; callers (chat route) use the
 *  name to distinguish "user cancelled while queued" from lock_timeout. */
export function abortError(message: string): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

/** A single waiter in a per-user FIFO lock queue. */
interface Waiter {
  resolve: () => void;
  reject: (err: unknown) => void;
  /** Timer for the wait-timeout, if any. Cleared on acquire. */
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * Minimal write-lock surface that a collaborator (e.g. GitStateService) needs.
 * Depend on THIS interface, not the concrete MapService, to avoid coupling
 * (and the former dependency ring).
 */
export interface MapWriteLock {
  /** Serialize a write operation for a user; wait forever for the lock. */
  withWriteLock<T>(userId: string, fn: () => Promise<T>, holderId?: string): Promise<T>;
  /** Bump the content revision counter for a user (surfaces to polling clients). */
  bumpRevision(userId: string): number;
  /** Optional: bump map identity generation after a whole-map revert/rollback. */
  bumpMapIncarnation?(userId: string): number;
}

/** Per-user write lock: FIFO queue + reentrance tracking + holder observation. */
export class WriteLock {
  /** Per-user lock state. `holding` is true while some caller is inside `fn`.
   *  `queue` holds waiters in arrival order; when the holder releases, the
   *  queue head is dequeued and resolved (becoming the next holder). */
  private lockState = new Map<string, { holding: boolean; queue: Waiter[] }>();
  /** Per-async-context reentrance tracking. */
  private _lockAls = new AsyncLocalStorage<Set<string>>();
  /** Current write-lock holder per user, for lock-conflict UI. Set on acquire,
   *  cleared on release. In-memory only — resets on backend restart. */
  private readonly lockHolders = new Map<string, { sessionId: string; acquiredAt: number }>();

  /** Serialize write operations for a given user. Waits forever for the lock;
   *  execution time after acquiring is unlimited. Use {@link withWriteLockTimed}
   *  for a bounded wait. Reentrant within the same async context. */
  async withWriteLock<T>(userId: string, fn: () => Promise<T>, holderId?: string): Promise<T> {
    return this.withWriteLockTimed(userId, fn, { timeoutMs: undefined, holderId });
  }

  /** Same serialization as {@link withWriteLock}, but the *wait* for the lock
   *  is bounded by `timeoutMs`. If not acquired within the timeout, rejects
   *  with {@link LockAcquireTimeoutError}. Once acquired, `fn` runs to
   *  completion regardless of duration (the timeout is a *queue give-up*, not
   *  a hold-time cap). `holderId` (e.g. a sessionId) is recorded for the
   *  duration of the hold, surfaced via {@link getLockHolder}.
   *
   *  `signal` (optional): if provided, aborting the signal while this call is
   *  still *queued* removes the waiter from the queue and rejects with an
   *  AbortError immediately (application-layer abort channel — lets a chat
   *  turn that is stuck waiting for the write lock be cancelled without
   *  waiting for the current holder or the timeout). After the lock is
   *  acquired, the signal is ignored (the listener is removed); aborting mid-
   *  the executed `fn` has no effect (tools run to completion by design). */
  async withWriteLockTimed<T>(
    userId: string,
    fn: () => Promise<T>,
    opts: { timeoutMs?: number; holderId?: string; onWait?: (holder: LockHolder | null) => void; signal?: AbortSignal } = {},
  ): Promise<T> {
    // Reentrant check: if this specific async context already holds the lock,
    // run the callback directly (no deadlock from nested withWriteLock calls).
    if (this._lockAls.getStore()?.has?.(userId)) {
      return fn();
    }

    const state = this.lockState.get(userId) ?? { holding: false, queue: [] as Waiter[] };
    if (!this.lockState.has(userId)) this.lockState.set(userId, state);

    // Fast path: lock is free, take it immediately.
    if (!state.holding && state.queue.length === 0) {
      // But a signal that already aborted must NOT be ignored: acquiring the
      // lock would run fn (preCommit / agent flow) for a turn the user has
      // already cancelled. Same semantics as a queued abort — reject right
      // away. (The queued path below handles the signal; this closes the
      // fast-path gap when the abort request lands between register() and
      // withWriteLockTimed().)
      if (opts.signal?.aborted) {
        logWarn("map-service: withWriteLockTimed — aborted before acquire (fast path)", { userId });
        throw abortError("write lock acquire aborted by abort signal");
      }
      return this.runHolding(userId, state, fn, opts.holderId);
    }

    // Slow path: enqueue and wait. Notify the caller that it is now queued,
    // with the current holder so it can surface "session X is modifying" to the user.
    opts.onWait?.(this.lockHolders.get(userId) ?? null);
    logInfo("map-service: write lock queued", {
      userId,
      holderId: opts.holderId ?? null,
      currentHolderSessionId: this.lockHolders.get(userId)?.sessionId ?? null,
      queueLenBefore: state.queue.length,
      timeoutMs: opts.timeoutMs ?? null,
    });

    let resolveWait!: () => void;
    let rejectWait!: (err: unknown) => void;
    const waitPromise = new Promise<void>((res, rej) => {
      resolveWait = res;
      rejectWait = rej;
    });
    const waiter: Waiter = {
      resolve: resolveWait,
      reject: rejectWait,
      timer: null,
    };

    const useTimeout = opts.timeoutMs !== undefined && opts.timeoutMs > 0 && opts.timeoutMs !== Infinity;
    if (useTimeout) {
      waiter.timer = setTimeout(() => {
        // Give up: remove ourselves from the queue (if still there) and reject.
        const idx = state.queue.indexOf(waiter);
        if (idx >= 0) state.queue.splice(idx, 1);
        const holder = this.lockHolders.get(userId) ?? null;
        logWarn("map-service: withWriteLockTimed — acquire timed out", {
          userId, waitMs: opts.timeoutMs, holderSessionId: holder?.sessionId ?? null,
          queueLenAfter: state.queue.length,
        });
        rejectWait(new LockAcquireTimeoutError(userId, opts.timeoutMs!, holder));
      }, opts.timeoutMs!);
      // NOTE: deliberately NOT calling timer.unref() here. An unref'd timer does
      // not keep the event loop alive, which makes node --test report "Promise
      // resolution is still pending but the event loop has already resolved"
      // for tests that await a timed-out lock acquisition. The timer must remain
      // ref'd so the wait Promise actually settles before the loop drains.
    }

    // Application-layer abort channel: if the caller's signal aborts while we
    // are still queued, remove ourselves and reject immediately with AbortError.
    // The listener is removed once the lock is acquired (see below), so an
    // abort that fires while `fn` runs is ignored by design (tools run to
    // completion; the agent-flow round boundary is where aborts take effect).
    // NOTE: the waiter must be in the queue BEFORE the listener can fire
    // (and before the pre-aborted check below), or a pre-aborted signal would
    // splice a waiter that is not yet queued and then push a dead waiter.
    state.queue.push(waiter);
    let onAbort: (() => void) | null = null;
    if (opts.signal) {
      onAbort = () => {
        const idx = state.queue.indexOf(waiter);
        if (idx >= 0) state.queue.splice(idx, 1);
        if (waiter.timer) {
          clearTimeout(waiter.timer);
          waiter.timer = null;
        }
        logWarn("map-service: withWriteLockTimed — wait aborted by signal", {
          userId,
          holderId: opts.holderId ?? null,
          holderSessionId: this.lockHolders.get(userId)?.sessionId ?? null,
          queueLenAfter: state.queue.length,
        });
        rejectWait(abortError("write lock wait aborted by abort signal"));
      };
      opts.signal.addEventListener("abort", onAbort, { once: true });
      if (opts.signal.aborted) onAbort();
    }

    try {
      await waitPromise; // resolved when we become the holder, or rejected on timeout
    } catch (err) {
      // Timed out (or holder errored). We never held the lock — nothing to release.
      throw err;
    } finally {
      // We either acquired the lock or settled (aborted/timed out). The abort
      // listener must not outlive the wait — an abort after this point would
      // otherwise call rejectWait on an already-settled promise (harmless but
      // leaks the listener until the signal is GC'd).
      if (onAbort && opts.signal) {
        opts.signal.removeEventListener("abort", onAbort);
      }
    }
    // We are now the holder (the previous holder dequeued us and resolved).
    return this.runHolding(userId, state, fn, opts.holderId);
  }

  /** Run fn while holding the lock, then release by promoting the next waiter
   *  (or marking the lock free). Assumes the caller just acquired the lock. */
  private async runHolding<T>(
    userId: string,
    state: { holding: boolean; queue: Waiter[] },
    fn: () => Promise<T>,
    holderId: string | undefined,
  ): Promise<T> {
    state.holding = true;
    if (holderId) {
      this.lockHolders.set(userId, { sessionId: holderId, acquiredAt: Date.now() });
    }
    logInfo("map-service: write lock acquired", {
      userId,
      holderId: holderId ?? null,
      waitersWaiting: state.queue.length,
    });
    let fnThrew = false;
    try {
      return await this._lockAls.run(new Set([userId]), fn);
    } catch (err) {
      fnThrew = true;
      // fn threw — the lock is STILL released (finally runs), but record WHY so
      // a stuck lock can be traced to the failing operation.
      logWarn("map-service: write lock fn errored — releasing lock anyway", {
        userId,
        holderId: holderId ?? null,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    } finally {
      if (holderId) this.lockHolders.delete(userId);
      // Promote the next waiter, or free the lock.
      const next = state.queue.shift();
      logInfo("map-service: write lock releasing", {
        userId,
        holderId: holderId ?? null,
        fnThrew,
        nextQueued: !!next,
        waitersRemaining: state.queue.length,
      });
      if (next) {
        if (next.timer) clearTimeout(next.timer);
        // Resolve the next waiter — it becomes the holder. We do NOT clear
        // `holding`: the next waiter's runHolding will keep it true.
        next.resolve();
      } else {
        state.holding = false;
      }
    }
  }

  /** Who currently holds the write lock for this user (if anyone). In-memory
   *  only; null on backend restart. */
  getLockHolder(userId: string): LockHolder | null {
    return this.lockHolders.get(userId) ?? null;
  }

  /** Read-only snapshot of every user's write-lock state, for the debug
   *  dashboard. Purely observational — does not acquire or release anything,
   *  does not block. In-memory only. */
  snapshotLocks(): Array<{
    userId: string;
    holding: boolean;
    holderSessionId: string | null;
    acquiredAt: number | null;
    queueLength: number;
  }> {
    const out: Array<{
      userId: string;
      holding: boolean;
      holderSessionId: string | null;
      acquiredAt: number | null;
      queueLength: number;
    }> = [];
    for (const [userId, state] of this.lockState) {
      const holder = this.lockHolders.get(userId);
      out.push({
        userId,
        holding: state.holding,
        holderSessionId: holder?.sessionId ?? null,
        acquiredAt: holder?.acquiredAt ?? null,
        queueLength: state.queue.length,
      });
    }
    return out;
  }
}
