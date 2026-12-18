import { useEffect, useRef } from "react";
import type { NoteRevision, NoteScope } from "@knowledge-world/shared";
import { apiReadNoteRevision } from "../services/api/index.js";

export const NOTE_HEARTBEAT_INTERVAL_MS = 5000;
export const NOTE_HEARTBEAT_ERROR_DELAYS_MS = [5000, 10000, 30000] as const;

const FATAL_CODES = new Set(["NOTE_NOT_FOUND", "NOTE_IDENTITY_CHANGED"]);

export interface NoteRevisionHeartbeatOptions {
  /** Only true when the note page is ready and is the active page. */
  readonly enabled: boolean;
  /** Temporarily paused (history panel / conflict view / conflict state). */
  readonly paused: boolean;
  readonly scope: NoteScope;
  /** Original nodeId prop (may be a soft link). */
  readonly nodeId: string;
  readonly noteUid: string;
  readonly intervalMs?: number;
  /** Current local base revision; captured at probe start and re-checked on response. */
  readonly getRevision: () => string;
  /** Optional load generation; a change while a probe is in flight discards the response. */
  readonly getGeneration?: () => number;
  readonly onRevision: (revision: NoteRevision) => void;
  readonly onFatal?: (error: unknown) => void;
}

function errorCodeOf(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("code" in error)) return null;
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

function isPageVisible(): boolean {
  if (typeof document === "undefined") return true;
  return !document.hidden;
}

/**
 * Per-note revision heartbeat.
 *
 * Only the active, visible note page polls; switching away / hiding stops the
 * timer and invalidates any in-flight probe. At most one probe is in flight.
 * Network / 5xx errors are swallowed and backed off (5s -> 10s -> 30s), while
 * fatal identity errors stop polling and notify the caller.
 */
export function useNoteRevisionHeartbeat(options: NoteRevisionHeartbeatOptions): void {
  const {
    enabled,
    paused,
    scope,
    nodeId,
    noteUid,
    intervalMs = NOTE_HEARTBEAT_INTERVAL_MS,
  } = options;

  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const getRevisionRef = useRef(options.getRevision);
  getRevisionRef.current = options.getRevision;
  const getGenerationRef = useRef(options.getGeneration);
  getGenerationRef.current = options.getGeneration;
  const onRevisionRef = useRef(options.onRevision);
  onRevisionRef.current = options.onRevision;
  const onFatalRef = useRef(options.onFatal);
  onFatalRef.current = options.onFatal;

  const scopeKey = `${scope.userId}\0${scope.mapId ?? ""}`;

  useEffect(() => {
    if (!enabled || paused) return;
    let cancelled = false;
    let fatalStopped = false;
    let epoch = 0;
    let timerId: number | null = null;
    let inFlight = false;
    let pendingProbe = false;
    let errorCount = 0;

    const clearTimer = (): void => {
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
    };

    const schedule = (delayMs: number): void => {
      if (cancelled || fatalStopped) return;
      clearTimer();
      timerId = window.setTimeout(() => {
        timerId = null;
        void probe();
      }, delayMs);
    };

    const probe = async (): Promise<void> => {
      if (cancelled || fatalStopped) return;
      if (!isPageVisible()) return;
      if (inFlight) {
        pendingProbe = true;
        return;
      }
      inFlight = true;
      const probeEpoch = epoch;
      const startRevision = getRevisionRef.current();
      const startGeneration = getGenerationRef.current?.() ?? 0;
      let nextDelay: number = intervalMs;
      let stale = false;
      try {
        const result = await apiReadNoteRevision(scopeRef.current, nodeId, noteUid);
        if (cancelled || fatalStopped || probeEpoch !== epoch) {
          stale = true;
        } else {
          errorCount = 0;
          const currentRevision = getRevisionRef.current();
          const currentGeneration = getGenerationRef.current?.() ?? 0;
          if (
            result.revision !== startRevision
            && currentRevision === startRevision
            && currentGeneration === startGeneration
            && isPageVisible()
          ) {
            onRevisionRef.current(result);
          }
        }
      } catch (error) {
        if (cancelled || fatalStopped || probeEpoch !== epoch) {
          stale = true;
        } else {
          const code = errorCodeOf(error);
          if (code !== null && FATAL_CODES.has(code)) {
            fatalStopped = true;
            clearTimer();
            onFatalRef.current?.(error);
          } else {
            const delay = NOTE_HEARTBEAT_ERROR_DELAYS_MS[
              Math.min(errorCount, NOTE_HEARTBEAT_ERROR_DELAYS_MS.length - 1)
            ] ?? NOTE_HEARTBEAT_INTERVAL_MS;
            errorCount += 1;
            nextDelay = delay;
          }
        }
      } finally {
        inFlight = false;
      }
      if (cancelled || fatalStopped) return;
      if (pendingProbe) {
        pendingProbe = false;
        if (isPageVisible()) schedule(0);
        return;
      }
      if (stale) return;
      schedule(nextDelay);
    };

    const triggerImmediate = (resetBackoff: boolean): void => {
      if (cancelled || fatalStopped) return;
      if (resetBackoff) errorCount = 0;
      clearTimer();
      if (!isPageVisible()) return;
      if (inFlight) {
        pendingProbe = true;
        return;
      }
      void probe();
    };

    const onVisibilityChange = (): void => {
      if (cancelled || fatalStopped) return;
      if (document.hidden) {
        epoch += 1;
        pendingProbe = false;
        clearTimer();
      } else {
        triggerImmediate(true);
      }
    };

    const onOnline = (): void => {
      if (cancelled || fatalStopped) return;
      errorCount = 0;
      triggerImmediate(true);
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("online", onOnline);

    if (isPageVisible()) {
      void probe();
    }

    return () => {
      cancelled = true;
      epoch += 1;
      clearTimer();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("online", onOnline);
    };
  }, [enabled, paused, scopeKey, nodeId, noteUid, intervalMs]);
}
