/**
 * Fatal error handlers — prevent the backend process from dying silently on an
 * uncaught exception or unhandled Promise rejection.
 *
 * Background (并发互斥状态机与异常分析 — Case C9):
 *   server-main.ts previously registered NO `uncaughtException` /
 *   `unhandledRejection` handlers. Node's default behavior on an uncaught
 *   exception is to crash the process. Because the per-user write lock
 *   (`MapService.lockState` / `lockHolders`) is purely in-memory, a crash
 *   wipes the lock (no leaked lock — good) BUT:
 *     - any in-flight SSE turn is severed with no terminal event,
 *     - the process is gone, so the frontend's polling recovery can never
 *       succeed, and there is no log trail explaining why the process died.
 *
 *   This module installs handlers that:
 *     1. log the error with full stack (so the death is diagnosable), and
 *     2. trigger a graceful shutdown (the existing `app.close()` path that
 *        closes connections cleanly) instead of a hard crash, so the parent
 *        process / Electron supervisor can restart it.
 *
 *   We do NOT swallow the error and continue: continuing after an uncaught
 *   exception leaves the process in an unknown state (locks may be half-released,
 *   invariants broken). Graceful shutdown + supervisor restart is the safe
 *   choice. A guard flag prevents double-shutdown if both handlers fire.
 *
 * Reentrancy: `install()` is idempotent — calling it twice (e.g. in tests)
 * does not double-register listeners.
 */

import { logError } from "./logger.js";

export interface FatalHandlerOptions {
  /** Called once after a fatal error is logged, before the process exits.
   *  The caller passes its `gracefulShutdown` (which closes the Fastify app
   *  and calls process.exit(0)). Kept as a callback so this module stays free
   *  of a hard dependency on server-main's app instance. */
  onFatal?: (reason: "uncaughtException" | "unhandledRejection", err: unknown) => void;
}

let installed = false;
let shuttingDown = false;

/** Core fatal-handling logic, extracted so it can be unit-tested without
 *  emitting real process events (which conflict with the test runner's own
 *  unhandledRejection handling). Public for tests; production callers reach
 *  it indirectly via the process listeners installed by {@link installFatalHandlers}. */
export function handleFatal(
  reason: "uncaughtException" | "unhandledRejection",
  err: unknown,
  opts: FatalHandlerOptions,
): void {
  // Guard against double-shutdown: if both uncaughtException and
  // unhandledRejection fire for the same root cause, only the first triggers
  // the shutdown sequence.
  if (shuttingDown) return;
  shuttingDown = true;

  const errMsg = err instanceof Error ? err.message : String(err);
  const stack = err instanceof Error ? err.stack : undefined;
  logError(`server: fatal ${reason} — initiating graceful shutdown`, {
    reason,
    error: errMsg,
    stack,
  });

  try {
    opts.onFatal?.(reason, err);
  } catch (callbackErr) {
    // The shutdown callback itself failed — log but proceed; the process
    // must still exit so the supervisor can restart it.
    logError("server: fatal handler onFatal callback threw", {
      callbackError: callbackErr instanceof Error ? callbackErr.message : String(callbackErr),
    });
  }
}

/** Install process-level fatal-error handlers. Idempotent. */
export function installFatalHandlers(opts: FatalHandlerOptions = {}): void {
  if (installed) return;
  installed = true;

  process.on("uncaughtException", (err: Error) => {
    handleFatal("uncaughtException", err, opts);
  });
  process.on("unhandledRejection", (err: unknown) => {
    handleFatal("unhandledRejection", err, opts);
  });
}

/** Test-only: reset the module's installed/shuttingDown flags so a fresh
 *  `install()` can re-register listeners in an isolated test. NEVER call this
 *  in production — it does not remove already-registered listeners. */
export function _resetFatalHandlersForTest(): void {
  installed = false;
  shuttingDown = false;
}

/** Test-only: inspect whether a shutdown is in progress. */
export function _isShuttingDown(): boolean {
  return shuttingDown;
}
