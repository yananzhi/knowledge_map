import { useEffect, useRef, useState, useCallback } from "react";
import type {
  LastPage,
  SessionView,
  ViewState,
  ViewStatePutBody,
} from "@knowledge-world/shared";
import type { Tab } from "../components/TabBar/TabBar.js";
import {
  getViewClientId,
  isScopeNewer,
  pickLastPage,
  readLocalRev,
  writeLocalRev,
  type ViewStateRev,
} from "./view-state-sync.js";

export interface UseViewStateSyncOptions {
  userId: string;
  activeSessionId: string | null;
  selectedNodeId: string | null;
  collapsedNodeIds: string[];
  tabs: Tab[];
  activeTabId: string;
  /** streaming 期间暂停推送（复用 useMapSyncPoller 的 paused 思想），结束后 flush。 */
  paused?: boolean;
  debounceMs?: number;
  /** 拉/推实现由调用方注入（hook 本体不直引 api barrel，避免旧测试的 barrel mock 缺导出而链路失败）。 */
  fetchState: (userId: string) => Promise<{ viewState: ViewState }>;
  pushState: (userId: string, body: ViewStatePutBody) => Promise<{ viewState: ViewState }>;
  beaconPush?: (userId: string, body: ViewStatePutBody) => void;
  /** 本机 LS 会话指针（ChatPanel 的 LS_KEY）。为空 ⇒ 真·首次打开，可采纳远端会话。 */
  getLocalSessionHint?: () => string | null;
  onApplyGlobal?: (collapsedNodeIds: string[], activeSessionId?: string) => void;
  onApplySession?: (sessionId: string, view: SessionView | null) => void;
}

export interface UseViewStateSyncHandle {
  /** 用户手势入口调用：标记本地有新变更，触发防抖推送。远端应用不调它 ⇒ 天然无回声。 */
  poke: () => void;
  /**
   * 会话切换入口调用：把旧会话在切换瞬间的视图（归因精确）随新指针一起落盘。
   * ready 前调用只记账，挂载拉取完成后 flush（避免用陈旧本地覆盖远端新值）。
   */
  pokeSessionSwitch: (prevSessionId: string | null, nextSessionId: string | null) => void;
}

/**
 * 跨端视图状态同步 hook（设计见 plan/tmp/2026-09-23-view-state-sync-design.md §6）。
 *
 * - 挂载 GET 一次：按包 LWW 决定应用远端（调 onApply*）还是保持本地；
 * - Layout 在用户手势包装器里调 poke() → 防抖 PUT；streaming 暂停，结束 flush；
 * - pagehide / 切后台 → beacon 补推一次（best-effort）。
 */
export function useViewStateSync(opts: UseViewStateSyncOptions): UseViewStateSyncHandle {
  const {
    userId,
    paused = false,
    fetchState,
    pushState,
    beaconPush,
  } = opts;

  const lastPageRef = useRef<LastPage | null>(null);
  const revRef = useRef<ViewStateRev | null>(null);
  const dirtyRef = useRef(false);
  const readyRef = useRef(false);
  /**
   * ready 前的手势只记账（preReady），不直接 dirty：
   * 挂载时的 poke（折叠初始镜像、ChatPanel 会话恢复通知）反映的是本地旧状态，
   * 若远端已有更新真理，直接推会把陈旧本地覆盖上去（已踩坑：三浏览器互相覆盖）。
   * 挂载拉取完成后：远端为空 + 本地有实质内容 → 种子推送一次；否则丢弃基线噪音。
   */
  const preReadyRef = useRef(false);
  /** 会话切换时抓拍的旧会话视图（切换瞬间归因，flush 时随新指针落盘）。 */
  const pendingSwitchRef = useRef<{
    prevId: string;
    selectedNodeId: string | null;
    lastPage: LastPage | null;
    activeTabId: string;
  } | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedUserRef = useRef<string | null>(null);
  const [pokeToken, setPokeToken] = useState(0);

  // 回调/取值 ref 化：effect 只关心 pokeToken / paused / userId。
  // 注意：必须把解构后的默认值（fetchState/pushState）也写进 ref——
  // 直接存 opts 会丢掉默认参数，导致真实调用方（不传 fetchState 的 Layout）
  // 拿到 undefined（已踩坑：全链路静默失败，只剩 beacon 能推）。
  const liveRef = useRef(opts);
  liveRef.current = { ...opts, fetchState, pushState };

  const clearTimer = (): void => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const buildBody = (): ViewStatePutBody => {
    const live = liveRef.current;
    const body: ViewStatePutBody = {
      clientId: getViewClientId(),
      collapsedNodeIds: [...live.collapsedNodeIds],
    };
    if (live.activeSessionId !== undefined) body.activeSessionId = live.activeSessionId;
    const pending = pendingSwitchRef.current;
    if (pending) {
      body.sessionView = {
        sessionId: pending.prevId,
        selectedNodeId: pending.selectedNodeId,
        lastPage: pending.lastPage,
        activeTabId: pending.activeTabId,
      };
    } else if (live.activeSessionId) {
      body.sessionView = {
        sessionId: live.activeSessionId,
        selectedNodeId: live.selectedNodeId,
        lastPage: lastPageRef.current,
        activeTabId: live.activeTabId,
      };
    }
    return body;
  };

  const doPush = useCallback(async (viaBeacon: boolean): Promise<void> => {
    const live = liveRef.current;
    const body = buildBody();
    if (viaBeacon) {
      try {
        live.beaconPush?.(live.userId, body);
      } catch { /* best-effort */ }
      return; // beacon 不回 rev：下次 poke/挂载再收敛（内容幂等，无害）。
    }
    try {
      const { viewState } = await live.pushState!(live.userId, body);
      const rev = revRef.current ?? { bySession: {} };
      if (viewState.globalUpdatedAt) rev.global = viewState.globalUpdatedAt;
      if (body.sessionView) {
        const updated = viewState.bySession[body.sessionView.sessionId]?.updatedAt;
        if (updated) rev.bySession[body.sessionView.sessionId] = updated;
      }
      revRef.current = rev;
      writeLocalRev(live.userId, rev);
      dirtyRef.current = false;
      pendingSwitchRef.current = null;
      console.info("[view-state] pushed", {
        clientId: body.clientId,
        activeSessionId: body.activeSessionId,
        sessionView: body.sessionView?.sessionId,
      });
    } catch {
      // 下次 poke 再带（warn 即可，不打扰用户）。
      console.warn("[useViewStateSync] push failed (will retry on next change)");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const poke = useCallback((): void => {
    if (!readyRef.current) {
      preReadyRef.current = true;
      return;
    }
    dirtyRef.current = true;
    setPokeToken((t) => t + 1);
  }, []);

  const scheduleDebouncedPush = (): void => {
    clearTimer();
    timerRef.current = setTimeout(
      () => {
        timerRef.current = null;
        void doPush(false);
      },
      Math.max(0, liveRef.current.debounceMs ?? 1500),
    );
  };

  const pokeSessionSwitch = useCallback(
    (prevSessionId: string | null, _nextSessionId: string | null): void => {
      if (prevSessionId) {
        const live = liveRef.current;
        pendingSwitchRef.current = {
          prevId: prevSessionId,
          selectedNodeId: live.selectedNodeId,
          lastPage: lastPageRef.current,
          activeTabId: live.activeTabId,
        };
      }
      if (!readyRef.current) {
        preReadyRef.current = true;
        return; // 挂载拉取完成后再定夺（见种子逻辑）
      }
      dirtyRef.current = true;
      setPokeToken((t) => t + 1);
    },
    [],
  );

  // lastPage 跟踪（随 tabs/active 变化自动更新，供下次 push 取用）。
  const { tabs, activeTabId } = opts;
  useEffect(() => {
    lastPageRef.current = pickLastPage(tabs, activeTabId, lastPageRef.current);
  }, [tabs, activeTabId]);

  // 推送 effect：只响应 poke；paused 时不清 dirty，恢复后 flush。
  useEffect(() => {
    if (!readyRef.current || mountedUserRef.current !== userId) return; // 挂载拉取完成前不推
    if (pokeToken === 0 || !dirtyRef.current) return;
    if (paused) return;
    scheduleDebouncedPush();
    return clearTimer;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, pokeToken, paused]);

  // 挂载拉取（一次 / user）。
  // StrictMode 说明：dev 下 effect 会挂载→卸载→重挂载。首轮 fetch 在 cleanup
  // 里作废（cancelled），必须把 mountedUserRef 复位，否则重挂载直接 return、
  // fetch 永远发不出去（已踩坑：新浏览器零恢复、ready 永 false、只剩 beacon 能推）。
  useEffect(() => {
    if (mountedUserRef.current === userId) return;
    mountedUserRef.current = userId;
    revRef.current = readLocalRev(userId);
    dirtyRef.current = false;
    readyRef.current = false;
    preReadyRef.current = false;
    pendingSwitchRef.current = null;
    lastPageRef.current = null;

    let cancelled = false;
    void (async () => {
      // 挂载决策一律打一行 info：fetch 发没发、远端/本地各是什么、最终采纳了谁。
      // 排查“刷新后是否只读了 localStorage 缓存”就看这一行有没有、说了什么。
      const trace: Record<string, unknown> = { phase: "mount-fetch-start" };
      try {
        trace.fetch = "sent";
        const { viewState } = await liveRef.current.fetchState!(userId);
        if (cancelled) return;
        const rev = revRef.current ?? { bySession: {} };
        const live = liveRef.current;

        const hint = live.getLocalSessionHint?.() ?? null;
        const current = live.activeSessionId;
        const target = viewState.activeSessionId ?? hint ?? current;
        trace.server = {
          activeSessionId: viewState.activeSessionId,
          globalUpdatedAt: viewState.globalUpdatedAt,
          by: viewState.globalUpdatedBy,
        };
        trace.local = { hint, mirrorSession: current, rev };
        trace.target = target;
        const applied: string[] = [];
        if (isScopeNewer(viewState.globalUpdatedAt, rev.global)) {
          live.onApplyGlobal?.(viewState.collapsedNodeIds, viewState.activeSessionId);
          if (viewState.globalUpdatedAt) rev.global = viewState.globalUpdatedAt;
          applied.push("global");
        }
        if (target) {
          const view = viewState.bySession[target] ?? null;
          // 打开/刷新一律以后端最新为准（用户决策 2026-09-23）：
          // 不再区分“真·首次打开”与“回访设备”——回访浏览器带自己的 LS 指针时，
          // 只要与远端不同就跟随远端。否则 Chrome/Edge 各自带历史 LS 会各停一处，
          // 与“不同浏览器打开即同步到相同状态”的目标相悖。
          const localSession = hint ?? current;
          if (target !== localSession) {
            // 远端最新指针优先：切到远端会话并应用其视图（view 为 null → 只切会话）。
            live.onApplySession?.(target, view);
            applied.push(`session:${target}`);
          } else if (view && isScopeNewer(view.updatedAt, rev.bySession[target])) {
            // 已在同一会话：仅当远端视图更新时补应用（选点/最后一页）。
            live.onApplySession?.(target, view);
            applied.push(`session-view:${target}`);
          }
          if (view?.updatedAt) rev.bySession[target] = view.updatedAt;
        }
        trace.applied = applied;
        console.info("[view-state] mount decision", trace);

        revRef.current = rev;
        writeLocalRev(userId, rev);
        readyRef.current = true;
        if (!cancelled && preReadyRef.current) {
          preReadyRef.current = false;
          const hasServerTruth =
            !!viewState.globalUpdatedAt || Object.keys(viewState.bySession).length > 0;
          const settled = liveRef.current;
          const hasLocalSubstance =
            settled.activeSessionId != null ||
            (settled.getLocalSessionHint?.() ?? null) != null ||
            settled.collapsedNodeIds.length > 0 ||
            lastPageRef.current != null;
          if (!hasServerTruth && hasLocalSubstance) {
            // 远端空 + 本地有存量 → 种子推送一次（首个设备上报），走正常防抖/暂停通道。
            dirtyRef.current = true;
            setPokeToken((t) => t + 1);
          } else {
            // 远端已有真理 → 丢弃基线噪音；抓拍的旧切换一并作废，避免污染下次真推送。
            pendingSwitchRef.current = null;
          }
        }
      } catch (err) {
        console.warn(
          "[useViewStateSync] initial fetch failed (keeping local state):",
          err instanceof Error ? err.message : String(err),
        );
        readyRef.current = true;
      }
    })();
    return () => {
      cancelled = true;
      if (mountedUserRef.current === userId) mountedUserRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);

  // 退出补推：pagehide / 切后台 → 有 dirty 才 beacon。
  useEffect(() => {
    const flush = (): void => {
      const hadPending = timerRef.current !== null;
      clearTimer();
      if (!dirtyRef.current && !hadPending) return;
      void doPush(true);
    };
    const onPageHide = (): void => flush();
    const onVisibility = (): void => {
      if (document.hidden) flush();
    };
    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("visibilitychange", onVisibility);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);

  return { poke, pokeSessionSwitch };
}
