import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import type { MapMigrationStatus, MapSummary } from "@knowledge-world/shared";
import { apiListMaps, type MapCatalogResponse } from "../services/api/maps.js";
import { getUserId } from "../services/config.js";
import { setCurrentMapId, confirmMapSwitch } from "../services/map-scope.js";

type LayoutState = MapCatalogResponse["layout"];

export interface MapContextValue {
  readonly userId: string;
  readonly layout: LayoutState;
  readonly maps: MapSummary[];
  readonly compatMapId: string | null;
  readonly currentMapId: string | null;
  readonly migration: MapMigrationStatus | null;
  /** URL 指向但已归档/不可用的地图（F03：书签打开归档图）。 */
  readonly blockedMapId: string | null;
  selectMap(mapId: string): void;
  refresh(): Promise<void>;
}

const MapContext = createContext<MapContextValue | null>(null);

function storageKey(userId: string): string {
  return `knowledge-world:map:${userId}:current`;
}

function readStoredMapId(userId: string): string | null {
  try {
    return window.localStorage.getItem(storageKey(userId));
  } catch {
    return null;
  }
}

function writeStoredMapId(userId: string, mapId: string): void {
  try {
    window.localStorage.setItem(storageKey(userId), mapId);
  } catch {
    // 隐私模式/存储禁用：仅当前会话生效
  }
}

/**
 * F01.2：旧布局的视图状态（页签/选中/折叠/焦点/缩放）一次性搬到兼容图键。
 *
 * 只在「兼容图」上执行，且每张图只跑一次；目标键已存在时不覆盖（用户已经
 * 在新图里操作过，旧值过期）。
 */
function migrateLegacyViewKeys(userId: string, mapId: string | null, compatMapId: string | null): void {
  if (!mapId || mapId !== compatMapId) return;
  const marker = `knowledge-world:map:${userId}:migrated:${mapId}`;
  try {
    if (window.localStorage.getItem(marker)) return;
    const keys = [
      "map:selectedNodeId",
      "map:collapsedNodeIds",
      "map:focusNodeId",
      "map:zoomTransform",
      "ui:tabs",
      "ui:activeTabId",
    ];
    for (const suffix of keys) {
      const [family, name] = suffix.split(":");
      const oldKey = `knowledge-world:${family}:${userId}:${name}`;
      const newKey = `knowledge-world:${family}:${mapId}:${name}`;
      const value = window.localStorage.getItem(oldKey);
      if (value !== null && window.localStorage.getItem(newKey) === null) {
        window.localStorage.setItem(newKey, value);
      }
    }
    window.localStorage.setItem(marker, "1");
  } catch {
    // 存储不可用：跳过迁移，不影响启动
  }
}

function readUrlMapId(): string | null {
  try {
    return new URLSearchParams(window.location.search).get("map");
  } catch {
    return null;
  }
}

function writeUrlMapId(mapId: string): void {
  try {
    const url = new URL(window.location.href);
    url.searchParams.set("map", mapId);
    window.history.pushState({ mapId }, "", url.toString());
  } catch {
    // 非浏览器环境（测试）忽略
  }
}

/**
 * 选择当前窗口应显示的地图。
 *
 * 优先级（F02）：URL `?map=` → 本地记录 → 兼容图 → 第一张可用图。
 * URL 指向已归档/不存在的地图时返回 null 并标记 blocked。
 */
function pickCurrentMap(
  userId: string,
  catalog: MapCatalogResponse,
  urlMapId: string | null,
): { current: string | null; blocked: string | null } {
  if (catalog.layout !== "v1" || catalog.maps.length === 0) {
    return { current: null, blocked: null };
  }
  const active = catalog.maps.filter((m) => m.status === "active");
  const fallback = (): string | null => {
    const stored = readStoredMapId(userId);
    if (stored && active.some((m) => m.id === stored)) return stored;
    if (catalog.compat_map_id && active.some((m) => m.id === catalog.compat_map_id)) {
      return catalog.compat_map_id;
    }
    return active[0]?.id ?? null;
  };
  if (urlMapId) {
    if (active.some((m) => m.id === urlMapId)) return { current: urlMapId, blocked: null };
    if (catalog.maps.some((m) => m.id === urlMapId)) {
      // 书签指向已归档图：先落到可用图，同时保留「恢复地图」入口。
      return { current: fallback(), blocked: urlMapId };
    }
  }
  return { current: fallback(), blocked: null };
}

export function MapProvider({ children }: { children: ReactNode }) {
  const userId = getUserId();
  const [catalog, setCatalog] = useState<MapCatalogResponse | null>(null);
  const [currentMapId, setCurrentMapIdState] = useState<string | null>(null);
  const [blockedMapId, setBlockedMapId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const next = await apiListMaps(userId);
      const picked = pickCurrentMap(userId, next, readUrlMapId());
      migrateLegacyViewKeys(userId, picked.current, next.compat_map_id);
      setCatalog(next);
      setCurrentMapIdState(picked.current);
      setBlockedMapId(picked.blocked);
    } catch {
      // 清单不可用（旧后端/网络错误）：按旧布局继续，不阻塞 UI
      setCatalog({ layout: "absent", maps: [], compat_map_id: null, migration: null });
      setCurrentMapIdState(null);
      setBlockedMapId(null);
    }
  }, [userId]);

  useEffect(() => {
    void load();
  }, [load]);

  // 浏览器前进/后退：URL 里的地图变了就整页重载（各图状态按 localStorage 恢复）。
  useEffect(() => {
    const onPopState = () => {
      const urlMap = readUrlMapId();
      if ((urlMap ?? null) !== currentMapId) {
        window.location.reload();
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [currentMapId]);

  // 必须早于子组件的首次数据请求：transport 在请求时读取模块级当前地图。
  // 在渲染期同步写入（幂等、非 React 状态），避免子 effect 先打到兼容图。
  setCurrentMapId(currentMapId);

  const selectMap = useCallback(
    (mapId: string) => {
      void (async () => {
        if (!(await confirmMapSwitch())) return;
        writeStoredMapId(userId, mapId);
        writeUrlMapId(mapId);
        setCurrentMapId(mapId);
        setCurrentMapIdState(mapId);
        // 各组件尚未全部按地图重建内部状态；整页重载保证所有数据源一起切换。
        window.location.reload();
      })();
    },
    [userId],
  );

  const value = useMemo<MapContextValue>(
    () => ({
      userId,
      layout: catalog?.layout ?? "absent",
      maps: catalog?.maps ?? [],
      compatMapId: catalog?.compat_map_id ?? null,
      currentMapId,
      migration: catalog?.migration ?? null,
      blockedMapId,
      selectMap,
      refresh: load,
    }),
    [userId, catalog, currentMapId, blockedMapId, selectMap, load],
  );

  // 首次装载清单前不渲染业务树，避免「先按兼容图拉一遍数据再切图」。
  if (catalog === null) {
    return (
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          height: "100vh",
          color: "#999",
          fontSize: 14,
        }}
      >
        正在装载地图…
      </div>
    );
  }

  return <MapContext.Provider value={value}>{children}</MapContext.Provider>;
}

export function useMaps(): MapContextValue {
  const value = useContext(MapContext);
  if (!value) {
    throw new Error("useMaps must be used inside <MapProvider>");
  }
  return value;
}

/** 可选读取：独立渲染的组件（测试/Story）没有 Provider 时返回 null。 */
export function useMapsOptional(): MapContextValue | null {
  return useContext(MapContext);
}
