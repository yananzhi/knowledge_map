import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import type { ViewState } from "@knowledge-world/shared";
import type { Tab } from "../components/TabBar/TabBar.js";
import { useViewStateSync, type UseViewStateSyncOptions } from "./useViewStateSync.js";
import { viewStateRevKey } from "./view-state-sync.js";

const MAP_TAB: Tab = { id: "map", title: "map" };

function serverState(partial: Partial<ViewState>): { viewState: ViewState } {
  return {
    viewState: {
      version: 1,
      collapsedNodeIds: [],
      bySession: {},
      ...partial,
    },
  };
}

interface Setup {
  fetchState: ReturnType<typeof vi.fn>;
  pushState: ReturnType<typeof vi.fn>;
  beaconPush: ReturnType<typeof vi.fn>;
  onApplyGlobal: ReturnType<typeof vi.fn>;
  onApplySession: ReturnType<typeof vi.fn>;
  result: ReturnType<typeof renderHook>;
  rerender: (props: Partial<Props>) => void;
  poke: () => void;
}

type Props = Omit<UseViewStateSyncOptions, "fetchState" | "pushState" | "beaconPush" | "onApplyGlobal" | "onApplySession"> & {
  getLocalSessionHint?: () => string | null;
};

const BASE_PROPS: Props = {
  userId: "u1",
  activeSessionId: "s_1",
  selectedNodeId: null,
  collapsedNodeIds: [],
  tabs: [MAP_TAB],
  activeTabId: "map",
  getLocalSessionHint: () => "s_1",
};

function setup(server: { viewState: ViewState }, props?: Partial<Props>): Setup {
  const fetchState = vi.fn(async () => server);
  const pushState = vi.fn(async () => server);
  const beaconPush = vi.fn();
  const onApplyGlobal = vi.fn();
  const onApplySession = vi.fn();
  const merged: Props = { ...BASE_PROPS, ...props };
  const hook = renderHook(
    (p: Props) =>
      useViewStateSync({
        ...p,
        fetchState,
        pushState,
        beaconPush,
        onApplyGlobal,
        onApplySession,
        debounceMs: 1000,
      }),
    { initialProps: merged },
  );
  return {
    fetchState,
    pushState,
    beaconPush,
    onApplyGlobal,
    onApplySession,
    result: hook.result,
    rerender: (p: Partial<Props>) => hook.rerender({ ...merged, ...p }),
    poke: () => hook.result.current.poke(),
  };
}

describe("useViewStateSync", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.removeItem(viewStateRevKey("u1"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function flushMount(): Promise<void> {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  }

  it("远端全局包更新 → 应用并写 rev，不推送", async () => {
    const s = setup(
      serverState({
        collapsedNodeIds: ["math"],
        activeSessionId: "s_1",
        globalUpdatedAt: "2026-09-23T10:00:00.000Z",
      }),
    );
    await flushMount();
    expect(s.onApplyGlobal).toHaveBeenCalledWith(["math"], "s_1");
    expect(s.pushState).not.toHaveBeenCalled();
  });

  it("本地保持（远端无更新）→ poke 后推送含 collapsed + sessionView", async () => {
    const s = setup(serverState({}));
    await flushMount();
    expect(s.onApplyGlobal).not.toHaveBeenCalled();

    // poke 与走表分两个 act：effect 需在 act 退出时落定排程，之后再推进时间。
    await act(async () => {
      s.poke();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(s.pushState).toHaveBeenCalledTimes(1);
    const body = s.pushState.mock.calls[0]![1] as Record<string, unknown>;
    expect(body.collapsedNodeIds).toEqual([]);
    expect(body.activeSessionId).toBe("s_1");
    expect(body.sessionView).toMatchObject({ sessionId: "s_1", activeTabId: "map" });
  });

  it("新设备（无 hint）→ 切到远端会话并应用视图", async () => {
    const s = setup(
      serverState({
        activeSessionId: "s_9",
        globalUpdatedAt: "2026-09-23T10:00:00.000Z",
        bySession: {
          s_9: {
            selectedNodeId: "math",
            lastPage: null,
            activeTabId: "map",
            updatedAt: "2026-09-23T10:00:00.000Z",
          },
        },
      }),
      { activeSessionId: null, getLocalSessionHint: () => null },
    );
    await flushMount();
    expect(s.onApplySession).toHaveBeenCalledWith(
      "s_9",
      expect.objectContaining({ selectedNodeId: "math" }),
    );
  });

  it("回访设备远端会话不同 → 也跟随远端（打开即同步到最新）", async () => {
    // 本机 hint= s_1（BASE_PROPS），远端指针 = s_9：旧行为是“不抢占”，
    // 用户决策（2026-09-23）改为“打开就以最新为准”，必须切过去。
    const s = setup(
      serverState({
        activeSessionId: "s_9",
        globalUpdatedAt: "2026-09-23T10:00:00.000Z",
      }),
    );
    await flushMount();
    expect(s.onApplySession).toHaveBeenCalledWith("s_9", null);
  });

  it("回访设备已在远端同一会话 → 远端视图更新时补应用选点", async () => {
    const s = setup(
      serverState({
        activeSessionId: "s_1",
        globalUpdatedAt: "2026-09-23T10:00:00.000Z",
        bySession: {
          s_1: {
            selectedNodeId: "math",
            lastPage: null,
            activeTabId: "map",
            updatedAt: "2026-09-23T10:00:00.000Z",
          },
        },
      }),
    );
    await flushMount();
    expect(s.onApplySession).toHaveBeenCalledWith(
      "s_1",
      expect.objectContaining({ selectedNodeId: "math" }),
    );
  });

  it("远端应用后 prop 跟随变化 → 无回声推送", async () => {
    const s = setup(
      serverState({
        collapsedNodeIds: ["math"],
        globalUpdatedAt: "2026-09-23T10:00:00.000Z",
      }),
    );
    await flushMount();
    expect(s.onApplyGlobal).toHaveBeenCalled();
    // 父组件应用远端折叠（无 poke）
    s.rerender({ collapsedNodeIds: ["math"] });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(s.pushState).not.toHaveBeenCalled();
  });

  it("paused 期间 poke 不推，恢复后 flush", async () => {
    const s = setup(serverState({}), { paused: true });
    await flushMount();
    await act(async () => {
      s.poke();
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(s.pushState).not.toHaveBeenCalled();

    s.rerender({ paused: false });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(s.pushState).toHaveBeenCalledTimes(1);
  });

  it("pagehide 有 dirty → beacon；无 dirty → 不 beacon", async () => {
    const s = setup(serverState({}));
    await flushMount();

    await act(async () => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(s.beaconPush).not.toHaveBeenCalled();

    await act(async () => {
      s.poke();
    });
    await act(async () => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(s.beaconPush).toHaveBeenCalledTimes(1);
    expect(s.pushState).not.toHaveBeenCalled();
  });

  it("pokeSessionSwitch → 旧会话视图归因 + 新指针一起落盘", async () => {
    const s = setup(serverState({}), { selectedNodeId: "math" });
    await flushMount();

    await act(async () => {
      s.result.current.pokeSessionSwitch("s_1", "s_2");
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(s.pushState).toHaveBeenCalledTimes(1);
    const body = s.pushState.mock.calls[0]![1] as Record<string, unknown>;
    // 注意：此时 props 的 activeSessionId 仍是 s_1（父组件还没跟上），
    // 归因以抓拍的 prevId 为准，指针取推送时刻的 live 值。
    expect(body.sessionView).toMatchObject({ sessionId: "s_1", selectedNodeId: "math" });
  });

  it("ready 前的 pokeSessionSwitch + 远端为空 → 种子推送一次", async () => {
    let resolveFetch!: (v: { viewState: ViewState }) => void;
    const fetchState = vi.fn(
      () => new Promise<{ viewState: ViewState }>((r) => { resolveFetch = r; }),
    );
    const pushState = vi.fn(async () => serverState({}));
    const hook = renderHook(
      (p: Props) =>
        useViewStateSync({
          ...p,
          fetchState,
          pushState,
          beaconPush: vi.fn(),
          onApplyGlobal: vi.fn(),
          onApplySession: vi.fn(),
          debounceMs: 1000,
        }),
      { initialProps: { ...BASE_PROPS } },
    );
    // fetch 悬挂时切换会话：只记账不推
    await act(async () => {
      hook.result.current.pokeSessionSwitch("s_1", "s_2");
    });
    expect(pushState).not.toHaveBeenCalled();
    // fetch 落定 → 种子推送（分两个 act：先落定并让 effect 排程，再走表）
    await act(async () => {
      resolveFetch(serverState({}));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(pushState).toHaveBeenCalledTimes(1);
    const body = pushState.mock.calls[0]![1] as Record<string, unknown>;
    expect(body.sessionView).toMatchObject({ sessionId: "s_1" });
  });

  it("ready 前的 poke + 远端已有真理 → 丢弃基线噪音，不覆盖", async () => {
    let resolveFetch!: (v: { viewState: ViewState }) => void;
    const fetchState = vi.fn(
      () => new Promise<{ viewState: ViewState }>((r) => { resolveFetch = r; }),
    );
    const pushState = vi.fn(async () => serverState({}));
    const hook = renderHook(
      (p: Props) =>
        useViewStateSync({
          ...p,
          fetchState,
          pushState,
          beaconPush: vi.fn(),
          onApplyGlobal: vi.fn(),
          onApplySession: vi.fn(),
          debounceMs: 1000,
        }),
      { initialProps: { ...BASE_PROPS } },
    );
    // fetch 悬挂时切会话 + 普通 poke：只记账
    await act(async () => {
      hook.result.current.pokeSessionSwitch("s_1", "s_2");
      hook.result.current.poke();
    });
    expect(pushState).not.toHaveBeenCalled();
    // 远端已有更新真理落定 → 不推；抓拍的旧切换作废
    await act(async () => {
      resolveFetch(serverState({
        collapsedNodeIds: ["x"],
        activeSessionId: "s_9",
        globalUpdatedAt: "2026-09-23T10:00:00.000Z",
      }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(pushState).not.toHaveBeenCalled();
    // 之后真手势推送：归因当前会话，不带作废的 prev
    await act(async () => {
      hook.result.current.poke();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(pushState).toHaveBeenCalledTimes(1);
    const body = pushState.mock.calls[0]![1] as Record<string, unknown>;
    expect(body.sessionView).toMatchObject({ sessionId: "s_1" });
    expect(body.collapsedNodeIds).toEqual([]);
  });
});
