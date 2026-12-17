import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { usePageVersionPoller } from "./usePageVersionPoller.js";
import { parsePageFileUrl } from "./pageFileUrl.js";
import type { Tab } from "../components/TabBar/TabBar.js";

const T = (id: string, url?: string): Tab => ({ id, title: id, url });

describe("Scheme C reviewer suspicion points", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function tick(ms: number): Promise<void> {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  }

  it("S1-boundary: tab URL with cache-buster query is still polled", () => {
    expect(parsePageFileUrl("/api/pages/u1/node-a/node-a.html?refresh=3")).toEqual({
      nodeId: "node-a",
      file: "node-a.html",
    });
  });

  it("S1-boundary: tab URL with hash fragment is still polled", () => {
    expect(parsePageFileUrl("/api/pages/u1/node-a/viz/demo.html#section-2")).toEqual({
      nodeId: "node-a",
      file: "viz/demo.html",
    });
  });

  it("S4-state: duplicate tabs sharing one version key are all flagged", async () => {
    let current: Record<string, string | null> = { "node-a/node-a.html": "v1" };
    const fetchVersions = vi.fn(async () => ({ ...current }));
    const onStale = vi.fn();
    const url = "/api/pages/u1/node-a/node-a.html";
    renderHook(() => usePageVersionPoller({
      userId: "u1",
      tabs: [T("t1", url), T("t2", url)],
      onStale,
      intervalMs: 1000,
      fetchVersions,
    }));
    await tick(0);
    expect(onStale).not.toHaveBeenCalled();
    // One request for the shared key, not two.
    const files = fetchVersions.mock.calls[0][1] as Array<{ nodeId: string; file: string }>;
    expect(files).toHaveLength(1);

    current = { "node-a/node-a.html": "v2" };
    await tick(1000);
    expect(onStale).toHaveBeenCalledWith(["t1", "t2"]);
  });

  it("S4-state: closing ALL tabs resets baseline, reopen with new version stays silent", async () => {
    let current: Record<string, string | null> = { "node-a/node-a.html": "v1" };
    const fetchVersions = vi.fn(async () => ({ ...current }));
    const onStale = vi.fn();
    const url = "/api/pages/u1/node-a/node-a.html";
    const hook = renderHook(
      (p: { tabs: Tab[] }) => usePageVersionPoller({
        userId: "u1",
        tabs: p.tabs,
        onStale,
        intervalMs: 1000,
        fetchVersions,
      }),
      { initialProps: { tabs: [T("t1", url)] } },
    );
    await tick(0);
    expect(onStale).not.toHaveBeenCalled();

    // Close all tabs — no request, baseline must not grow stale.
    hook.rerender({ tabs: [] });
    await tick(1000);

    // Reopen after the file changed on the server: freshly loaded tab,
    // so the first sighting must baseline silently, not flag.
    current = { "node-a/node-a.html": "v2" };
    hook.rerender({ tabs: [T("t3", url)] });
    await tick(1000);
    expect(onStale).not.toHaveBeenCalled();
  });

  it("S5-race: repeated visible visibilitychange does not stack intervals", async () => {
    const fetchVersions = vi.fn(async () => ({ "node-a/node-a.html": "v1" }));
    const onStale = vi.fn();
    renderHook(() => usePageVersionPoller({
      userId: "u1",
      tabs: [T("t1", "/api/pages/u1/node-a/node-a.html")],
      onStale,
      intervalMs: 1000,
      fetchVersions,
    }));
    await tick(0);
    expect(fetchVersions).toHaveBeenCalledTimes(1);
    // Spurious visible events while already visible (browser quirk).
    document.dispatchEvent(new Event("visibilitychange"));
    document.dispatchEvent(new Event("visibilitychange"));
    await tick(1000);
    // Exactly one request per tick, not three stacked intervals.
    expect(fetchVersions).toHaveBeenCalledTimes(2);
  });

  it("S5-race: slow request overlapping the next tick does not double-fetch", async () => {
    let release!: (v: Record<string, string | null>) => void;
    const fetchVersions = vi.fn(
      () => new Promise<Record<string, string | null>>((res) => { release = res; }),
    );
    const onStale = vi.fn();
    renderHook(() => usePageVersionPoller({
      userId: "u1",
      tabs: [T("t1", "/api/pages/u1/node-a/node-a.html")],
      onStale,
      intervalMs: 1000,
      fetchVersions,
    }));
    await tick(0);
    expect(fetchVersions).toHaveBeenCalledTimes(1);
    // Next tick fires while the first request is still in flight → skip.
    await tick(1000);
    expect(fetchVersions).toHaveBeenCalledTimes(1);
    // Late arrival still establishes the baseline silently; the skipped tick
    // is not retried immediately — polling resumes on the next tick.
    await act(async () => { release({ "node-a/node-a.html": "v1" }); });
    await tick(0);
    expect(onStale).not.toHaveBeenCalled();
    expect(fetchVersions).toHaveBeenCalledTimes(1);
    await tick(1000);
    expect(fetchVersions).toHaveBeenCalledTimes(2);
  });
});
