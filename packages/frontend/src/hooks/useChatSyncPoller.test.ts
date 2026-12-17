/**
 * useChatSyncPoller.test.ts — revision→onStale 轮询门单测。
 * （2026-09-21 S11：TC-M8-14/32 需 ChatPanel 级集成，超出批次0，留待 B8 失败 e2e 体系时一并做）
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useChatSyncPoller } from "./useChatSyncPoller.js";

describe("useChatSyncPoller", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** Render the hook with a controllable fetcher backed by a mutable `current`
   *  value. `setRevision` updates what the fetcher returns. */
  function setup(userId: string, sessionId: string | null, opts?: { paused?: boolean; intervalMs?: number; initial?: number }) {
    let current = opts?.initial ?? 0;
    const fetchRevision = vi.fn(async (): Promise<number> => current);
    const onStale = vi.fn();
    const result = renderHook(
      ({ userId, sessionId, paused, intervalMs }) =>
        useChatSyncPoller({ userId, sessionId, onStale, paused, intervalMs, fetchRevision }),
      { initialProps: { userId, sessionId, paused: opts?.paused ?? false, intervalMs: opts?.intervalMs ?? 1000 } },
    );
    return {
      fetchRevision,
      onStale,
      result,
      setRevision: (n: number) => { current = n; },
    };
  }

  it("first fetch establishes baseline without triggering onStale", async () => {
    const { fetchRevision, onStale } = setup("u1", "s1", { intervalMs: 1000 });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(fetchRevision).toHaveBeenCalledWith("u1", "s1");
    expect(onStale).not.toHaveBeenCalled();
  });

  it("triggers onStale when revision changes on a later poll", async () => {
    const { onStale, setRevision } = setup("u1", "s1", { intervalMs: 1000 });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); }); // baseline = 0
    expect(onStale).not.toHaveBeenCalled();

    setRevision(2); // changed
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(onStale).toHaveBeenCalledTimes(1);
  });

  it("does not trigger onStale when revision is unchanged", async () => {
    const { onStale } = setup("u1", "s1", { intervalMs: 1000, initial: 5 });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); }); // baseline = 5
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(onStale).not.toHaveBeenCalled();
  });

  it("does not poll when sessionId is null", async () => {
    const { fetchRevision } = setup("u1", null, { intervalMs: 1000 });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(fetchRevision).not.toHaveBeenCalled();
  });

  it("re-establishes baseline (no onStale) when sessionId changes", async () => {
    const { result, onStale, setRevision } = setup("u1", "s1", { intervalMs: 1000 });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); }); // baseline for s1 = 0
    setRevision(9); // revision changed while on the old session
    result.rerender({ userId: "u1", sessionId: "s2", paused: false, intervalMs: 1000 });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    // New session → first fetch establishes baseline, must NOT refresh.
    expect(onStale).not.toHaveBeenCalled();
  });

  it("pauses polling when paused=true", async () => {
    const { fetchRevision } = setup("u1", "s1", { paused: true, intervalMs: 1000 });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(fetchRevision).not.toHaveBeenCalled();
  });

  it("resumes polling when paused toggles back to false", async () => {
    const { result, fetchRevision, onStale } = setup("u1", "s1", { paused: true, intervalMs: 1000 });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(fetchRevision).not.toHaveBeenCalled();

    result.rerender({ userId: "u1", sessionId: "s1", paused: false, intervalMs: 1000 });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(fetchRevision).toHaveBeenCalled();
    expect(onStale).not.toHaveBeenCalled(); // baseline on resume
  });

  it("swallows fetch errors and retries on the next tick", async () => {
    const onStale = vi.fn();
    let calls = 0;
    const fetchRevision = vi.fn(async (): Promise<number> => {
      calls++;
      if (calls === 1) throw new Error("network");
      return 7;
    });
    renderHook(() => useChatSyncPoller({ userId: "u1", sessionId: "s1", onStale, intervalMs: 1000, fetchRevision }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(onStale).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(onStale).not.toHaveBeenCalled();
  });

  it("stops polling on unmount", async () => {
    const { fetchRevision, result } = setup("u1", "s1", { intervalMs: 1000 });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const callsBefore = fetchRevision.mock.calls.length;
    result.unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(fetchRevision.mock.calls.length).toBe(callsBefore);
  });
});
