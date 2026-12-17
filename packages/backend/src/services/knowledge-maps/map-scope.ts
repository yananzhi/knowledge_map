/**
 * map-scope.ts — 「已解析的地图范围」。
 *
 * 设计约束（I02.2 / I06）：
 *   · 业务服务不感知布局，只接收已解析的范围；
 *   · 前端/旧入口只能提交逻辑标识（userId、mapId）；
 *   · 范围的构造点必须经过清单校验（地图存在、未归档）。
 *
 * 实现策略（为什么能复用现有单图服务）：
 *   现有服务（MapService / GitStateService / LearningPlanService …）的统一形态是
 *   `path.join(dataDir, <dirKey>, ...)`，其中 dirKey 是「数据空间内的一级目录名」。
 *   对地图范围，取 `dataDir = <space>/maps`、`dirKey = mapId`，即可得到
 *   `<space>/maps/<mapId>/...` —— 单图目录结构与旧布局逐字节一致，
 *   因此无需改动数千行路径拼接，同时天然获得**按图隔离的写锁**
 *   （MapService 的写锁按 dataDir 缓存，所有图共用 maps 根、按 mapId 分键）。
 */

import type { MapCatalogEntry } from "@knowledge-world/shared";
import { MapScopeError } from "./errors.js";
import { resolveDataSpace, type DataLayout, type DataSpacePaths } from "./paths.js";
import { type CatalogStore, readCatalogOrThrow } from "./catalog-service.js";

export interface MapScope {
  readonly userId: string;
  readonly mapId: string;
  readonly entry: MapCatalogEntry;
  readonly space: DataSpacePaths;
  /** 传给地图范围服务的 `dataDir`（`<space>/maps`）。 */
  readonly mapDataRoot: string;
  /** 地图的物理目录（`<space>/maps/<mapId>`）。 */
  readonly mapDir: string;
}

export interface ResolveMapScopeOptions {
  /** 归档地图默认拒绝（写入口、导入、移动目标）。只读历史入口传 false。 */
  readonly requireActive?: boolean;
  /** 清单已由调用方读取时直接传入，避免重复读盘。 */
  readonly catalog?: CatalogStore;
}

/**
 * 解析并校验一张地图的范围。
 *
 * @throws MapScopeError MAP_NOT_FOUND | MAP_ARCHIVED
 */
export async function resolveMapScope(
  layout: DataLayout,
  userId: string,
  mapId: string,
  options: ResolveMapScopeOptions = {},
): Promise<MapScope> {
  const space = resolveDataSpace(layout, userId);
  const store = options.catalog ?? (await readCatalogOrThrow(layout, userId));
  const entry = store.catalog.maps.find((m) => m.id === mapId);
  if (!entry) {
    throw new MapScopeError("MAP_NOT_FOUND", `地图不存在：${mapId}`, { userId, mapId });
  }
  if ((options.requireActive ?? true) && entry.status !== "active") {
    throw new MapScopeError("MAP_ARCHIVED", `地图已归档：${entry.name}`, { userId, mapId });
  }
  return {
    userId,
    mapId,
    entry,
    space,
    mapDataRoot: space.mapsDir,
    mapDir: space.mapDirOf(mapId),
  };
}

/**
 * 旧客户端（只带 userId）的兼容图范围。
 *
 * 兼容图 ID 在首次布局迁移时写定；清单里缺失或已归档时按对应错误返回，
 * 由路由层决定「旧入口暂停 / 引导恢复」。
 */
export async function resolveCompatMapScope(
  layout: DataLayout,
  userId: string,
  options: Omit<ResolveMapScopeOptions, "catalog"> = {},
): Promise<MapScope> {
  const store = await readCatalogOrThrow(layout, userId);
  const compatMapId = store.catalog.compat_map_id;
  if (!compatMapId) {
    throw new MapScopeError("MAP_NOT_FOUND", "数据空间没有兼容地图", { userId });
  }
  return resolveMapScope(layout, userId, compatMapId, { ...options, catalog: store });
}
