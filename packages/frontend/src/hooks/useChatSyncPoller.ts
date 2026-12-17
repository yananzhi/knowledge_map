import { useEffect, useRef } from "react";
import { apiGetChatRevision } from "../services/api/index.js";

export interface UseChatSyncPollerOptions {
  /** User whose chat revision to poll. */
  userId: string;
  /** Active chat session. Polling is skipped while null (no session open). */
  sessionId: string | null;
  /** Invoked when the revision changes (the session content is stale). */
  onStale: () => void;
  /** Pause polling (e.g. while this window streams via SSE — the reactive
   *  refresh handles same-window updates; OTHER windows/tabs keep polling
   *  since they don't share this flag). */
  paused?: boolean;
  /** Poll interval in ms. Default 3000. */
  intervalMs?: number;
  /** Injectable fetcher for testability. Defaults to apiGetChatRevision
   *  (revision is per-user; sessionId is only used for baseline isolation). */
  fetchRevision?: (userId: string, sessionId: string) => Promise<number>;
}

/**
 * Polls the backend chat revision and calls `onStale` when it changes.
 *
 * Mirror of useMapSyncPoller for chat sessions (multi-page consistency):
 * - First fetch for a (userId, sessionId) pair establishes a baseline WITHOUT
 *   triggering a refresh (loading a session and starting the poller must not
 *   cause a spurious re-pull).
 * - Pauses when the tab is hidden or `paused` is true; resumes with an
 *   immediate catch-up poll (which catches terminal writes right after
 *   done/error/abort since `paused` flips to false then).
 * - Session switch → baseline resets (the new session's current revision is
 *   only cached, never treated as a change).
 * - Failures are swallowed — the next tick retries.
 *
 * The revision is in-memory on the backend and resets to 0 on restart; a
 * cached value > 0 mismatching 0 triggers one refresh (correct — data may
 * have changed across a restart).
 */
export function useChatSyncPoller({
  userId,
  sessionId,
  onStale,
  paused = false,
  intervalMs = 3000,
  fetchRevision = (userId: string) => apiGetChatRevision(userId),
}: UseChatSyncPollerOptions): void {
  // Last seen revision. null = "baseline not yet established for this (user, session)".
  const lastRevisionRef = useRef<number | null>(null);
  const onStaleRef = useRef(onStale);
  onStaleRef.current = onStale;
  const fetchRef = useRef(fetchRevision);
  fetchRef.current = fetchRevision;

  // Reset baseline when the user or session changes (during render, before
  // the effect), so the first fetch for the new pair never triggers a refresh.
  const prevSessionKeyRef = useRef<string | null>(null);
  const sessionKey = userId + "::" + (sessionId ?? "");
  if (prevSessionKeyRef.current !== sessionKey) {
    prevSessionKeyRef.current = sessionKey;
    lastRevisionRef.current = null;
  }

  useEffect(() => {
    let intervalId: ReturnType<typeof setInterval> | null = null;
    let cancelled = false;

    const poll = async (): Promise<void> => {
      const sid = sessionId;
      if (!sid) return;
      try {
        const rev = await fetchRef.current(userId, sid);
        if (cancelled) return;
        const last = lastRevisionRef.current;
        if (last === null) {
          // First fetch for this (user, session) — establish baseline, no refresh.
          lastRevisionRef.current = rev;
        } else if (rev !== last) {
          lastRevisionRef.current = rev;
          onStaleRef.current();
        }
      } catch (err) {
        // Silent — retry on the next tick. Don't disrupt the baseline.
        console.warn("[useChatSyncPoller] revision poll failed (will retry next tick):", err instanceof Error ? err.message : String(err));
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

    if (!paused && !document.hidden && sessionId) {
      start();
    }
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      cancelled = true;
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [userId, sessionId, intervalMs, paused]);
}