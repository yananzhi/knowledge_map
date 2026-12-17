/**
 * Global error handler utilities for Electron main process.
 *
 * Separated from main.ts so the pattern-matching logic can be unit-tested
 * without importing Electron.
 */

/** Patterns that indicate a fatal error — the app cannot continue running. */
const FATAL_ERROR_PATTERNS: readonly RegExp[] = [
  /EACCES/, // Permission denied
  /ENOSPC/, // No space left on device
  /data directory/i, // Data directory unavailable
] as const;

/**
 * Determine whether an error is fatal (app should quit)
 * or recoverable (show dialog, let user continue).
 */
export function isFatalError(error: Error): boolean {
  return FATAL_ERROR_PATTERNS.some((p) => p.test(error.message));
}
