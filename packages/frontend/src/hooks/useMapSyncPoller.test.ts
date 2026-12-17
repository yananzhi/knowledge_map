import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useMapSyncPoller } from "./useMapSyncPoller.js";

describe("useMapSyncPoller", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** Render the hook with a controllable fetcher backed by a mutable `current`
   *  value. `setRevision` updates what the fetcher returns. */
  function setup(userId: string, opts?: { paused?: boolean; intervalMs?: number; initial?: number }) {
    let current = opts?.initial ?? 0;
    const fetchRevision = vi.fn(async (): Promise<number> => current);
    const onStale = vi.fn();
    const result = renderHook(
      ({ userId, paused, intervalMs }) =>
        useMapSyncPoller({ userId, onStale, paused, intervalMs, fetchRevision }),
      { initialProps: { userId, paused: opts?.paused ?? false, intervalMs: opts?.intervalMs ?? 1000 } },
    );
    return {
      fetchRevision,
      onStale,
      result,
      setRevision: (n: number) => { current = n; },
    };
  }

  it("first fetch establishes baseline without triggering onStale", async () => {
    const { fetchRevision, onStale } = setup("u1", { intervalMs: 1000 });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(fetchRevision).toHaveBeenCalled();
    expect(onStale).not.toHaveBeenCalled();
  });

  it("triggers onStale when revision changes on a later poll", async () => {
    const { onStale, setRevision } = setup("u1", { intervalMs: 1000 });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); }); // baseline = 0
    expect(onStale).not.toHaveBeenCalled();

    setRevision(2); // changed
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(onStale).toHaveBeenCalledTimes(1);
  });

  it("does not trigger onStale when revision is unchanged", async () => {
    const { onStale } = setup("u1", { intervalMs: 1000, initial: 5 });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); }); // baseline = 5
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(onStale).not.toHaveBeenCalled();
  });

  it("pauses polling when paused=true", async () => {
    const { fetchRevision } = setup("u1", { paused: true, intervalMs: 1000 });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    // No baseline fetch, no interval polls while paused.
    expect(fetchRevision).not.toHaveBeenCalled();
  });

  it("resumes polling when paused toggles back to false", async () => {
    const { result, fetchRevision, onStale } = setup("u1", { paused: true, intervalMs: 1000 });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(fetchRevision).not.toHaveBeenCalled();

    // unpause
    result.rerender({ userId: "u1", paused: false, intervalMs: 1000 });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(fetchRevision).toHaveBeenCalled();
    expect(onStale).not.toHaveBeenCalled(); // baseline on resume
  });

  it("re-establishes baseline (no onStale) when userId changes", async () => {
    const { result, onStale, setRevision } = setup("u1", { intervalMs: 1000 });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); }); // baseline for u1 = 0
    // Change user — baseline should reset, first fetch for new user must not refresh.
    setRevision(9);
    result.rerender({ userId: "u2", paused: false, intervalMs: 1000 });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(onStale).not.toHaveBeenCalled();
  });

  it("swallows fetch errors and retries on the next tick", async () => {
    const onStale = vi.fn();
    let calls = 0;
    const fetchRevision = vi.fn(async (): Promise<number> => {
      calls++;
      if (calls === 1) throw new Error("network");
      return 7;
    });
    renderHook(() => useMapSyncPoller({ userId: "u1", onStale, intervalMs: 1000, fetchRevision }));
    // first poll throws
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(onStale).not.toHaveBeenCalled();
    // second poll succeeds → establishes baseline
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(onStale).not.toHaveBeenCalled();
  });

  it("stops polling on unmount", async () => {
    const { fetchRevision, result } = setup("u1", { intervalMs: 1000 });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const callsBefore = fetchRevision.mock.calls.length;
    result.unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(fetchRevision.mock.calls.length).toBe(callsBefore);
  });
});
