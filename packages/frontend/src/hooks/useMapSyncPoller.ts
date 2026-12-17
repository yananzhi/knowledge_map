import { useEffect, useRef } from "react";
import { apiGetMapRevision } from "../services/api/index.js";

export interface UseMapSyncPollerOptions {
  /** User whose map revision to poll. */
  userId: string;
  /** Invoked when the revision changes (map is stale). */
  onStale: () => void;
  /** Pause polling (e.g. while a chat is streaming in this window — the SSE
   *  reactive refresh handles same-window updates; polling still runs in OTHER
   *  windows/tabs since they don't share this flag). */
  paused?: boolean;
  /** Poll interval in ms. Default 3000. */
  intervalMs?: number;
  /** Injectable fetcher for testability. Defaults to apiGetMapRevision. */
  fetchRevision?: (userId: string) => Promise<number>;
}

/**
 * Polls the backend map content revision and calls `onStale` when it changes.
 *
 * - On first fetch (and after a userId change) it establishes a baseline
 *   WITHOUT triggering a refresh, so loading the map and starting the poller
 *   doesn't cause a spurious reload.
 * - Pauses when the tab is hidden (`visibilitychange`) and when `paused` is true.
 * - On resume (tab visible / unpaused) it polls immediately to catch up.
 * - Request failures are swallowed — the next tick retries.
 *
 * The revision is in-memory on the backend and resets to 0 on backend restart;
 * any cached value > 0 will mismatch 0 and trigger one refresh (correct, since
 * data may have changed across a restart).
 */
export function useMapSyncPoller({
  userId,
  onStale,
  paused = false,
  intervalMs = 3000,
  fetchRevision = apiGetMapRevision,
}: UseMapSyncPollerOptions): void {
  // Last seen revision. null = "baseline not yet established for this user".
  const lastRevisionRef = useRef<number | null>(null);
  // Keep latest callbacks without re-subscribing the effect on every render.
  const onStaleRef = useRef(onStale);
  onStaleRef.current = onStale;
  const fetchRef = useRef(fetchRevision);
  fetchRef.current = fetchRevision;

  // Reset baseline when the user changes (during render, before the effect).
  const prevUserIdRef = useRef(userId);
  if (prevUserIdRef.current !== userId) {
    prevUserIdRef.current = userId;
    lastRevisionRef.current = null;
  }

  useEffect(() => {
    let intervalId: ReturnType<typeof setInterval> | null = null;
    let cancelled = false;

    const poll = async (): Promise<void> => {
      try {
        const rev = await fetchRef.current(userId);
        if (cancelled) return;
        const last = lastRevisionRef.current;
        if (last === null) {
          // First fetch for this user — establish baseline, no refresh.
          lastRevisionRef.current = rev;
        } else if (rev !== last) {
          lastRevisionRef.current = rev;
          onStaleRef.current();
        }
      } catch (err) {
        // Silent — retry on the next tick. Don't disrupt the baseline.
        console.warn("[useMapSyncPoller] revision poll failed (will retry next tick):", err instanceof Error ? err.message : String(err));
      }
    };

    const start = (): void => {
      // Immediate poll to catch up, then interval.
      void poll();
      intervalId = setInterval(() => { void poll(); }, intervalMs);
    };
    const stop = (): void => {
      if (intervalId !== null) {
        clearInterval(intervalId);
        intervalId = null;
      }
    };

    const onVisibility = (): void => {
      if (document.hidden) {
        stop();
      } else if (!paused) {
        start();
      }
    };

    if (!paused && !document.hidden) {
      start();
    }
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      cancelled = true;
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [userId, intervalMs, paused]);
}
