import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { usePageVersionPoller } from "./usePageVersionPoller.js";
import { parsePageFileUrl } from "./pageFileUrl.js";
import type { Tab } from "../components/TabBar/TabBar.js";

const T = (id: string, url?: string): Tab => ({ id, title: id, url });

describe("usePageVersionPoller (Scheme C central batch poller)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function setup(tabs: Tab[], versions: Record<string, string | null>) {
    const fetchVersions = vi.fn(async (_userId: string, _files: Array<{ nodeId: string; file: string }>) => ({ ...versions }));
    const onStale = vi.fn((_tabIds: string[]) => {});
    const props = { userId: "u1", tabs, onStale, intervalMs: 1000, fetchVersions };
    const hook = renderHook(
      (p: typeof props) => usePageVersionPoller(p),
      { initialProps: props },
    );
    return { fetchVersions, onStale, hook, props };
  }

  async function tick(ms: number): Promise<void> {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  }

  it("first poll establishes baseline without onStale", async () => {
    const { fetchVersions, onStale } = setup(
      [T("t1", "/api/pages/u1/node-a/node-a.html")],
      { "node-a/node-a.html": "v1" },
    );
    await tick(0);
    expect(fetchVersions).toHaveBeenCalledTimes(1);
    expect(onStale).not.toHaveBeenCalled();
  });

  it("single file change reports only the matching tab", async () => {
    const tabs = [
      T("t1", "/api/pages/u1/node-a/node-a.html"),
      T("t2", "/api/pages/u1/node-b/node-b.html"),
    ];
    let current: Record<string, string | null> = { "node-a/node-a.html": "v1", "node-b/node-b.html": "v1" };
    const fetchVersions = vi.fn(async () => ({ ...current }));
    const onStale = vi.fn();
    renderHook(() => usePageVersionPoller({ userId: "u1", tabs, onStale, intervalMs: 1000, fetchVersions }));
    await tick(0);
    expect(onStale).not.toHaveBeenCalled();

    current = { "node-a/node-a.html": "v2", "node-b/node-b.html": "v1" };
    await tick(1000);
    expect(onStale).toHaveBeenCalledTimes(1);
    expect(onStale).toHaveBeenCalledWith(["t1"]);
  });

  it("watches the explicit address in the current map and ignores the same node in another map", async () => {
    const tabs = [
      T("current", "/api/users/u1/maps/map-a/pages/node-a/viz/demo.html?refresh=2#diagram"),
      T("other", "/api/users/u1/maps/map-b/pages/node-a/viz/demo.html"),
    ];
    const file = { nodeId: "node-a", file: "viz/demo.html" };
    const fetchVersions = vi.fn(async () => ({ "node-a/viz/demo.html": "v1" }));
    const onStale = vi.fn();
    const options = { userId: "u1", mapId: "map-a", tabs, onStale, intervalMs: 1000, fetchVersions };
    renderHook(() => usePageVersionPoller(options));
    await tick(0);
    expect(fetchVersions).toHaveBeenCalledWith("u1", [file]);
    expect(onStale).not.toHaveBeenCalled();

    fetchVersions.mockResolvedValueOnce({ "node-a/viz/demo.html": "v2" });
    await tick(1000);
    expect(onStale).toHaveBeenCalledExactlyOnceWith(["current"]);
  });

  it("many tabs share one request per tick", async () => {
    const tabs = Array.from({ length: 10 }, (_, i) => T(`t${i}`, `/api/pages/u1/node-${i}/node-${i}.html`));
    const { fetchVersions } = setup(tabs, {});
    await tick(0);
    expect(fetchVersions).toHaveBeenCalledTimes(1);
    const files = fetchVersions.mock.calls[0][1] as Array<{ nodeId: string; file: string }>;
    expect(files).toHaveLength(10);
    await tick(1000);
    // Still exactly one request per tick, never N requests.
    expect(fetchVersions).toHaveBeenCalledTimes(2);
  });

  it("zero page tabs sends no request", async () => {
    const { fetchVersions, onStale } = setup(
      [{ id: "map", title: "map" }, T("h", "/manual/zh-CN/index.html")],
      {},
    );
    await tick(0);
    await tick(3000);
    expect(fetchVersions).not.toHaveBeenCalled();
    expect(onStale).not.toHaveBeenCalled();
  });

  it("newly opened tab baselines without flagging old tabs", async () => {
    const v = { "node-a/node-a.html": "v1" };
    const s1 = setup([T("t1", "/api/pages/u1/node-a/node-a.html")], v);
    await tick(0);
    expect(s1.onStale).not.toHaveBeenCalled();
    s1.hook.unmount();

    // Re-mount with an extra tab; both versions unchanged → still silent.
    const s2 = setup(
      [T("t1", "/api/pages/u1/node-a/node-a.html"), T("t2", "/api/pages/u1/node-b/node-b.html")],
      { ...v, "node-b/node-b.html": "v9" },
    );
    await tick(0);
    expect(s2.onStale).not.toHaveBeenCalled();
  });

  it("ignores non-page tabs (help/manual/history/wrongbook)", async () => {
    const { fetchVersions } = setup(
      [
        T("h", "/manual/zh-CN/index.html"),
        { id: "w", title: "w", type: "wrongbook", wrongbookNodeId: "node-a" },
        { id: "map", title: "map" },
      ],
      {},
    );
    await tick(0);
    expect(fetchVersions).not.toHaveBeenCalled();
  });

  it("fetch failure keeps baseline and retries next tick", async () => {
    let calls = 0;
    const fetchVersions = vi.fn(async (): Promise<Record<string, string | null>> => {
      calls++;
      if (calls === 1) throw new Error("net down");
      return { "node-a/node-a.html": "v1" };
    });
    const onStale = vi.fn();
    renderHook(() => usePageVersionPoller({
      userId: "u1",
      tabs: [T("t1", "/api/pages/u1/node-a/node-a.html")],
      onStale,
      intervalMs: 1000,
      fetchVersions,
    }));
    await tick(0);
    expect(onStale).not.toHaveBeenCalled();
    await tick(1000);
    // Second tick establishes the baseline (first one failed) — still silent.
    expect(onStale).not.toHaveBeenCalled();
    expect(fetchVersions).toHaveBeenCalledTimes(2);
  });

  it("deleted file (null version) flags its tab", async () => {
    let current: Record<string, string | null> = { "node-a/node-a.html": "v1" };
    const fetchVersions = vi.fn(async () => ({ ...current }));
    const onStale = vi.fn();
    renderHook(() => usePageVersionPoller({
      userId: "u1",
      tabs: [T("t1", "/api/pages/u1/node-a/node-a.html")],
      onStale,
      intervalMs: 1000,
      fetchVersions,
    }));
    await tick(0);
    current = { "node-a/node-a.html": null };
    await tick(1000);
    expect(onStale).toHaveBeenCalledWith(["t1"]);
  });
});

describe("parsePageFileUrl", () => {
  it("parses plain page urls", () => {
    expect(parsePageFileUrl("/api/pages/u1/node-a/node-a.html")).toEqual({ nodeId: "node-a", file: "node-a.html" });
  });

  it("parses viz urls", () => {
    expect(parsePageFileUrl("/api/pages/u1/node-a/viz/demo.html")).toEqual({ nodeId: "node-a", file: "viz/demo.html" });
  });

  it("rejects manual/history/relative urls", () => {
    expect(parsePageFileUrl("/manual/zh-CN/index.html")).toBeNull();
    expect(parsePageFileUrl("/api/history/u1/file/abc/page.html")).toBeNull();
    expect(parsePageFileUrl("not-a-url")).toBeNull();
  });
});
