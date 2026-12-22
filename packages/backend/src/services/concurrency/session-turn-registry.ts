/**
 * In-process session turn placeholder (design §6, stage 4).
 *
 * One executor per physical session: normal chat requests queue FIFO behind the
 * current holder and can abort/time out; wake/handoff callers use tryClaim for
 * a single non-blocking attempt. Different sessions are independent.
 */
import { randomUUID } from "node:crypto";
import { LockAcquireTimeoutError, abortError } from "./write-lock.js";

export interface SessionTurnAcquireOptions {
  readonly userId: string;
  readonly sessionId: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly onQueued?: (holder: SessionTurnHolderInfo) => void;
}

export interface SessionTurnHolderInfo {
  readonly turnId: string;
  readonly sessionId: string;
  readonly startedAt: number;
}

export interface SessionTurnLease {
  readonly key: string;
  readonly userId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly acquiredAt: number;
  readonly released: boolean;
  markRunning(): void;
  release(): void;
}

export interface SessionTurnState {
  readonly holder: SessionTurnHolderInfo | null;
  readonly queueLength: number;
}

interface HolderState {
  readonly userId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly acquiredAt: number;
  readonly lease: SessionTurnLease;
  released: boolean;
}

interface Waiter {
  readonly userId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly enqueuedAt: number;
  readonly resolve: (lease: SessionTurnLease) => void;
  readonly reject: (err: unknown) => void;
  readonly cleanup: () => void;
  readonly remove: () => void;
  readonly markCleaned: () => void;
  isCleaned: () => boolean;
}

interface SessionEntry {
  holder: HolderState | null;
  readonly queue: Waiter[];
}

function sessionKey(userId: string, sessionId: string): string {
  return `${userId}\u0000${sessionId}`;
}

export class SessionTurnRegistry {
  private readonly entries = new Map<string, SessionEntry>();

  private entryFor(key: string): SessionEntry {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { holder: null, queue: [] };
      this.entries.set(key, entry);
    }
    return entry;
  }

  private makeHolder(
    key: string,
    userId: string,
    sessionId: string,
    turnId: string,
  ): HolderState {
    const acquiredAt = Date.now();
    let holder!: HolderState;
    const lease: SessionTurnLease = {
      key,
      userId,
      sessionId,
      turnId,
      acquiredAt,
      get released(): boolean {
        return holder.released;
      },
      markRunning: () => {
        // State transitions are observed via ActiveTurnRegistry; the lease is
        // already the session executor once granted.
      },
      release: () => {
        this.releaseHolder(key, holder);
      },
    };
    holder = {
      userId,
      sessionId,
      turnId,
      acquiredAt,
      lease,
      released: false,
    };
    return holder;
  }

  private releaseHolder(key: string, holder: HolderState): void {
    const entry = this.entries.get(key);
    if (!entry || entry.holder !== holder || holder.released) return;
    holder.released = true;
    entry.holder = null;
    this.promote(key, entry);
    if (!entry.holder && entry.queue.length === 0) this.entries.delete(key);
  }

  private promote(key: string, entry: SessionEntry): void {
    while (entry.queue.length > 0) {
      const waiter = entry.queue.shift()!;
      if (waiter.isCleaned()) continue;
      waiter.cleanup();
      const holder = this.makeHolder(key, waiter.userId, waiter.sessionId, waiter.turnId);
      entry.holder = holder;
      waiter.resolve(holder.lease);
      return;
    }
  }

  /** Non-blocking single attempt (wake/handoff). Returns null when busy. */
  tryClaim(userId: string, sessionId: string): SessionTurnLease | null {
    const key = sessionKey(userId, sessionId);
    const entry = this.entryFor(key);
    if (entry.holder) return null;
    const holder = this.makeHolder(key, userId, sessionId, randomUUID());
    entry.holder = holder;
    return holder.lease;
  }

  /** Acquire the session turn slot, waiting FIFO behind the current holder. */
  acquire(opts: SessionTurnAcquireOptions): Promise<SessionTurnLease> {
    const { userId, sessionId, signal } = opts;
    const key = sessionKey(userId, sessionId);
    if (signal?.aborted) {
      return Promise.reject(abortError("session turn aborted before queue"));
    }
    const entry = this.entryFor(key);
    if (!entry.holder) {
      const holder = this.makeHolder(key, userId, sessionId, randomUUID());
      entry.holder = holder;
      return Promise.resolve(holder.lease);
    }

    const turnId = randomUUID();
    const enqueuedAt = Date.now();
    const holderSnapshot: SessionTurnHolderInfo = {
      turnId: entry.holder.turnId,
      sessionId: entry.holder.sessionId,
      startedAt: entry.holder.acquiredAt,
    };
    const timeoutMs = opts.timeoutMs ?? 60_000;

    return new Promise<SessionTurnLease>((resolve, reject) => {
      let cleaned = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const remove = (): void => {
        const idx = entry.queue.indexOf(waiter);
        if (idx >= 0) entry.queue.splice(idx, 1);
      };
      const cleanup = (): void => {
        if (cleaned) return;
        cleaned = true;
        if (timer !== null) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = (): void => {
        if (cleaned) return;
        cleanup();
        remove();
        reject(abortError("session turn aborted while queued"));
      };
      const waiter: Waiter = {
        userId,
        sessionId,
        turnId,
        enqueuedAt,
        resolve,
        reject,
        cleanup,
        remove,
        markCleaned: cleanup,
        isCleaned: () => cleaned,
      };
      entry.queue.push(waiter);
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (cleaned) return;
          cleanup();
          remove();
          const current = entry.holder;
          if (!entry.holder && entry.queue.length === 0) this.entries.delete(key);
          reject(
            new LockAcquireTimeoutError(
              userId,
              Date.now() - enqueuedAt,
              current
                ? { sessionId: current.sessionId, acquiredAt: current.acquiredAt }
                : null,
            ),
          );
        }, timeoutMs);
      }
      try {
        opts.onQueued?.(holderSnapshot);
      } catch {
        // Callbacks are best-effort (SSE notify); never break queueing.
      }
    });
  }

  /** Snapshot helper for status/tests. */
  state(userId: string, sessionId: string): SessionTurnState {
    const entry = this.entries.get(sessionKey(userId, sessionId));
    if (!entry) return { holder: null, queueLength: 0 };
    return {
      holder: entry.holder
        ? {
            turnId: entry.holder.turnId,
            sessionId: entry.holder.sessionId,
            startedAt: entry.holder.acquiredAt,
          }
        : null,
      queueLength: entry.queue.length,
    };
  }

  clear(): void {
    for (const entry of this.entries.values()) {
      for (const waiter of entry.queue) waiter.cleanup();
    }
    this.entries.clear();
  }
}

/** Process-level singleton (placeholder is in-process state per design §6). */
export const sessionTurnRegistry = new SessionTurnRegistry();
