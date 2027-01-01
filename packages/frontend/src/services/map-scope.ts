/**
 * map-scope.ts — 前端「当前地图」与旧地址 → 显式地图地址的适配（I07 过渡层）。
 *
 * 目标：在组件尚未全部改成显式地图请求前，用**一个受控开关**把带 `:userId`
 * 的地图级请求改写到 `/api/users/{userId}/maps/{mapId}/…`。共享设置
 * （config / skills / dependency-graph）不在此列，始终走旧地址。
 *
 * 约束：
 *   · 只改写已接入后端地图范围的资源族（与后端 `routes/request-scope.ts` 对齐）；
 *   · 已显式带 `/api/users/…/maps/…` 的地址原样返回；
 *   · 没有当前地图（未迁移/首次启动）时原样返回，由后端落到兼容图。
 */

/** 已接入地图范围的资源族（前端会调用的部分）。 */
const SCOPED_FAMILIES = new Set([
  "map",
  "pages",
  "search",
  "history",
  "quiz-result",
  "quiz-evaluation",
  "wrongbook",
  "learning-plans",
  "profile",
  "view-state",
  "share",
  "nodes",
  "chat",
  "batches",
  "traces",
]);

let currentMapId: string | null = null;

/** 设置当前窗口/标签页的地图 ID；null = 走旧地址（兼容图）。 */
export function setCurrentMapId(mapId: string | null): void {
  currentMapId = mapId;
}

export function getCurrentMapId(): string | null {
  return currentMapId;
}

type MapSwitchGuard = () => boolean | Promise<boolean>;

const switchGuards = new Set<MapSwitchGuard>();

/**
 * 注册「切图前确认」守卫（编辑未保存 / 对话进行中）。
 *
 * 返回 false 表示用户取消切换。多个守卫按注册顺序执行，全部通过才允许切换。
 * 返回取消函数（组件卸载时调用）。
 */
export function registerMapSwitchGuard(guard: MapSwitchGuard): () => void {
  switchGuards.add(guard);
  return () => {
    switchGuards.delete(guard);
  };
}

/** 依次询问所有守卫；任一拒绝即取消。 */
export async function confirmMapSwitch(): Promise<boolean> {
  for (const guard of switchGuards) {
    try {
      if (!(await guard())) return false;
    } catch {
      // 守卫异常按拒绝处理，避免在不确定状态切图
      return false;
    }
  }
  return true;
}

/**
 * 把旧地址改写为显式地图地址。
 *
 *   /api/map/default/stats
 *     → /api/users/default/maps/map-a/map/stats
 *   /api/debug/batch-control/default/b1/pause
 *     → /api/users/default/maps/map-a/debug/batch-control/b1/pause
 *
 * 绝对地址（Electron 的 `http://localhost:3001/api/...`）保留 origin。
 */
export function rewriteLegacyApiUrlForMap(url: string, mapId: string | null = currentMapId): string {
  if (!mapId) return url;

  const apiIndex = url.indexOf("/api/");
  if (apiIndex < 0) return url;
  const origin = url.slice(0, apiIndex);
  const afterApi = url.slice(apiIndex + "/api/".length);

  // 已经是显式地图地址
  if (afterApi.startsWith("users/")) return url;

  const debugMatch = /^debug\/batch-control\/([^/?#]+)(\/[^?#]*)?(\?.*)?$/.exec(afterApi);
  if (debugMatch) {
    const [, userId, rest = "", query = ""] = debugMatch;
    return `${origin}/api/users/${userId}/maps/${mapId}/debug/batch-control${rest}${query}`;
  }

  const match = /^([a-z][a-z-]*)\/([^/?#]+)(\/[^?#]*)?(\?.*)?$/.exec(afterApi);
  if (!match) return url;
  const [, family, userId, rest = "", query = ""] = match;
  if (!SCOPED_FAMILIES.has(family)) return url;
  return `${origin}/api/users/${userId}/maps/${mapId}/${family}${rest}${query}`;
}
