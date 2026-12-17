import { useEffect, useRef } from "react";
import { apiGetPageVersions } from "../services/api/pages.js";
import { parsePageFileUrl, pageVersionKey } from "./pageFileUrl.js";
import type { PageFileRef } from "./pageFileUrl.js";
import type { Tab } from "../components/TabBar/TabBar.js";

export interface UsePageVersionPollerOptions {
  userId: string;
  /** All open tabs; only /api/pages/... tabs are polled. */
  tabs: Tab[];
  /** Invoked with the ids of tabs whose page version changed. */
  onStale: (tabIds: string[]) => void;
  intervalMs?: number;
  /** Injectable fetcher for testability. Defaults to apiGetPageVersions. */
  fetchVersions?: (userId: string, files: PageFileRef[]) => Promise<Record<string, string | null>>;
}

/**
 * Central single-poller for per-page freshness (Scheme C).
 *
 * One tick sends ONE batch request with all open page files, no matter how
 * many tabs are open — never N parallel polls. Only tabs whose version
 * changed are reported via onStale, so editing page A never dirties page B.
 *
 * - First poll (and after userId change) establishes a baseline silently.
 * - Tabs opened later baseline silently on their first sighting.
 * - Zero page tabs → no request at all.
 * - Hidden tab pauses; visible resumes with an immediate catch-up poll.
 * - Failures are swallowed — baseline untouched, retry next tick.
 */
export function usePageVersionPoller({
  userId,
  tabs,
  onStale,
  intervalMs = 3000,
  fetchVersions = apiGetPageVersions,
}: UsePageVersionPollerOptions): void {
  const baselineRef = useRef<Map<string, string | null>>(new Map());
  const onStaleRef = useRef(onStale);
  onStaleRef.current = onStale;
  const fetchRef = useRef(fetchVersions);
  fetchRef.current = fetchVersions;
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;

  const prevUserIdRef = useRef(userId);
  if (prevUserIdRef.current !== userId) {
    prevUserIdRef.current = userId;
    baselineRef.current = new Map();
  }

  useEffect(() => {
    let intervalId: ReturnType<typeof setInterval> | null = null;
    let cancelled = false;
    // Guard against overlapping requests: a tick that fires while the
    // previous batch is still in flight is skipped, so a slow response can
    // never arrive out of order and poison the baseline with a stale version.
    let inFlight = false;

    const poll = async (): Promise<void> => {
      if (inFlight) return;
      // Collect open page files (dedupe by version key, keep tab mapping).
      const current = tabsRef.current;
      const keyToTabIds = new Map<string, string[]>();
      const files: PageFileRef[] = [];
      const seen = new Set<string>();
      for (const t of current) {
        if (!t.url) continue;
        const ref = parsePageFileUrl(t.url);
        if (!ref) continue;
        const key = pageVersionKey(ref);
        const ids = keyToTabIds.get(key);
        if (ids) {
          ids.push(t.id);
        } else {
          keyToTabIds.set(key, [t.id]);
        }
        if (!seen.has(key)) {
          seen.add(key);
          files.push(ref);
        }
      }
      if (files.length === 0) {
        // No open pages — drop the baseline so a later reopen re-baselines
        // silently instead of comparing against a stale version (which would
        // flag a freshly loaded tab) and so the map never grows unbounded.
        baselineRef.current.clear();
        return;
      }
      inFlight = true;
      try {
        const versions = await fetchRef.current(userId, files);
        if (cancelled) return;
        const baseline = baselineRef.current;
        const changedTabIds: string[] = [];
        // New keys baseline silently on first sighting (newly opened tabs).
        for (const f of files) {
          const key = pageVersionKey(f);
          const next = key in versions ? versions[key] : null;
          if (!baseline.has(key)) {
            baseline.set(key, next);
          } else if (baseline.get(key) !== next) {
            baseline.set(key, next);
            const ids = keyToTabIds.get(key);
            if (ids) changedTabIds.push(...ids);
          }
        }
        // Drop closed tabs from the baseline so it doesn't grow unbounded.
        for (const key of [...baseline.keys()]) {
          if (!seen.has(key)) baseline.delete(key);
        }
        if (changedTabIds.length > 0) onStaleRef.current(changedTabIds);
      } catch (err) {
        console.warn("[usePageVersionPoller] version poll failed (will retry next tick):", err instanceof Error ? err.message : String(err));
      } finally {
        inFlight = false;
      }
    };

    const start = (): void => {
      // Already running (e.g. a spurious visible event while visible) —
      // never stack two intervals.
      if (intervalId !== null) return;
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
      } else {
        start();
      }
    };

    if (!document.hidden) {
      start();
    }
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      cancelled = true;
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [userId, intervalMs]);
}
