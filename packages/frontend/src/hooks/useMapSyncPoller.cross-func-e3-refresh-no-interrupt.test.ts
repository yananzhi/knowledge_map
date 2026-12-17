/**
 * 交叉功能测试 E3 — revision 轮询发现变化，刷新不覆盖用户正在拖拽/编辑的本地态
 * ============================================================================
 * 守护不变式：INV-5（刷新不破坏本地视图状态）
 * 层级：FE（hook 层）  优先级：P1
 *
 * 风险场景：
 *   用户在拖拽 / 编辑节点时，backend revision 因其它窗口或 agent 写入而变化。
 *   useMapSyncPoller 检测到变化 → onStale → Layout.refreshMap → mapVersion+1
 *   → KnowledgeMap.loadData() 重建。若此时正处用户活跃操作中途，刷新会打断
 *   交互、丢失临时视图态。
 *
 * 防护机制（本测试守护的核心）：
 *   1. useMapSyncPoller 的 `paused` 选项：用户活跃操作期间（当前实现为 chat
 *      streaming，Layout.tsx:402 `paused: isStreaming`）暂停轮询。暂停期间
 *      revision 即使变化，也不会触发 onStale，避免打断。
 *   2. resume 后立即 poll 一次（catch-up），此时用户操作已结束，变化才被检测。
 *   3. onStale 是「纯通知」契约：它只回调调用方，不直接修改任何视图 state。
 *      是否刷新、如何刷新由调用方（Layout）决定。本测试断言该契约：
 *      onStale 调用本身不会触碰 hook 外部 state。
 *
 * 注：hook 层无「拖拽」概念（拖拽是 D3/KnowledgeMap 组件层行为）。本测试聚焦
 * 「paused 机制 + onStale 契约」——这是「用户活跃操作时不被轮询打断」在 hook
 * 层的精确守护。组件层「刷新不覆盖 focus/collapsed/zoom」已由 E1/E2 覆盖：
 *   - E1 (KnowledgeMap.cross-func-e1-agent-refresh-self-heal.test.tsx)：focus 自愈
 *   - E2 (KnowledgeMap.cross-func-e2-refresh-preserves-collapsed.test.tsx)：collapsed 恢复
 * 本文件不重复组件层断言，仅补 onStale 不直接覆盖本地态的契约层断言。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useMapSyncPoller } from "./useMapSyncPoller.js";

describe("E3: revision 轮询不覆盖用户活跃操作中的本地态", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** 复用 useMapSyncPoller.test.ts 的 setup 范式：mutable current revision +
   *  可注入 fetchRevision / onStale mock。支持 rerender 切换 paused。 */
  function setup(userId: string, opts?: {
    paused?: boolean;
    intervalMs?: number;
    initial?: number;
  }) {
    let current = opts?.initial ?? 0;
    const fetchRevision = vi.fn(async (): Promise<number> => current);
    const onStale = vi.fn();
    const result = renderHook(
      ({ userId, paused, intervalMs }) =>
        useMapSyncPoller({ userId, onStale, paused, intervalMs, fetchRevision }),
      {
        initialProps: {
          userId,
          paused: opts?.paused ?? false,
          intervalMs: opts?.intervalMs ?? 1000,
        },
      },
    );
    return {
      fetchRevision,
      onStale,
      result,
      setRevision: (n: number) => { current = n; },
    };
  }

  // ── 场景 1：paused=true 时彻底不轮询（用户活跃操作期间不打断） ────────────

  it("paused=true 时推进多个轮询周期也不触发 fetchRevision / onStale", async () => {
    // 模拟用户正在活跃操作（如 chat streaming），paused=true
    const { fetchRevision, onStale, setRevision } = setup("u1", {
      paused: true,
      intervalMs: 1000,
    });

    // 期间 backend revision 多次变化（其它窗口写入）
    setRevision(3);
    setRevision(7);

    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });

    // 暂停期间：一次都不 fetch，更不 onStale —— 用户操作不被打断
    expect(fetchRevision).not.toHaveBeenCalled();
    expect(onStale).not.toHaveBeenCalled();
  });

  // ── 场景 2：paused 期间 revision 变了，resume 后才检测到并 onStale ──────────

  it("paused 期间 revision 变化，resume 后首次 catch-up poll 才触发 onStale", async () => {
    const { result, fetchRevision, onStale, setRevision } = setup("u1", {
      paused: true,
      intervalMs: 1000,
    });

    // 暂停期间：revision 已经变了（比如另一个 tab 编辑了地图）
    setRevision(5);
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    // 暂停期间不检测
    expect(onStale).not.toHaveBeenCalled();
    expect(fetchRevision).not.toHaveBeenCalled();

    // 用户操作结束 → resume
    act(() => {
      result.rerender({ userId: "u1", paused: false, intervalMs: 1000 });
    });

    // resume 后 effect 重跑，立即 catch-up poll（advanceTimersByTimeAsync(0) 让微任务跑完）
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    // resume 后首次 fetch 建立 baseline（此时 revision=5），不应 onStale
    expect(fetchRevision).toHaveBeenCalledTimes(1);
    expect(onStale).not.toHaveBeenCalled();

    // 之后 revision 再变化，下一次 poll 才 onStale
    setRevision(9);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(onStale).toHaveBeenCalledTimes(1);
  });

  it("resume 后若 revision 与 resume 前 baseline 不同，catch-up 即触发 onStale", async () => {
    // 先正常轮询建立 baseline = 0
    const { result, onStale, setRevision } = setup("u1", {
      paused: false,
      intervalMs: 1000,
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(onStale).not.toHaveBeenCalled();

    // 进入活跃操作 → pause
    act(() => {
      result.rerender({ userId: "u1", paused: true, intervalMs: 1000 });
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    // 暂停期间 revision 变化
    setRevision(8);
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(onStale).not.toHaveBeenCalled();

    // 用户操作结束 → resume，catch-up poll 发现 8 !== baseline(0) → 立即 onStale
    act(() => {
      result.rerender({ userId: "u1", paused: false, intervalMs: 1000 });
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(onStale).toHaveBeenCalledTimes(1);
  });

  // ── 场景 3：onStale 是「纯通知」契约，不直接修改 hook 外部 state ────────────

  it("onStale 回调只通知不返回数据 / 不传参与刷新决策", async () => {
    const onStale = vi.fn();
    let current = 0;
    const fetchRevision = vi.fn(async (): Promise<number> => current);
    renderHook(() =>
      useMapSyncPoller({
        userId: "u1",
        onStale,
        intervalMs: 1000,
        fetchRevision,
      }),
    );

    // baseline
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(onStale).not.toHaveBeenCalled();

    current = 4;
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });

    // onStale 被调用一次，且无参数（纯通知，不携带 revision / mapData 等会诱导
    // 调用方直接覆盖本地态的数据）。调用方自行决定是否刷新、如何刷新。
    expect(onStale).toHaveBeenCalledTimes(1);
    expect(onStale.mock.calls[0]).toHaveLength(0);

    // 契约：onStale 调用后 hook 自身不继续触发后续副作用（不会连环 onStale）。
    // 同一 revision 不再变化时，后续 poll 不再调用 onStale。
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(onStale).toHaveBeenCalledTimes(1);
  });

  // ── 场景 4：onStale 触发后再次变化才再次通知（避免重复打断） ────────────────

  it("同一 revision 只 onStale 一次，下次变化才再次通知", async () => {
    const { onStale, setRevision } = setup("u1", { intervalMs: 1000 });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); }); // baseline=0

    setRevision(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(onStale).toHaveBeenCalledTimes(1);

    // revision 不变，多次 poll 不再 onStale
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(onStale).toHaveBeenCalledTimes(1);

    // 再次变化才再次通知
    setRevision(3);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(onStale).toHaveBeenCalledTimes(2);
  });
});
