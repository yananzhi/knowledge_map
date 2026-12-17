/**
 * request-scope.ts — 把「一次请求」解析成**已校验的地图范围**（I06）。
 *
 * 设计约束（01-基础设施.md I06）：
 *   · 路由只提交逻辑标识（userId / mapId），物理路径只在 paths.ts 拼；
 *   · 业务服务只接收已解析范围：`dataDir = <space>/maps`、目录键 = `mapId`；
 *   · 旧入口（只带 userId）固定解析到 `compat_map_id`，不随浏览器前台变化；
 *   · 归档图默认拒写，只读历史入口显式放行。
 *
 * 为什么 `dirKey` 要替换 `params.userId`：
 *   现有单图服务的统一形态是 `path.join(dataDir, dirKey, …)`。地图范围取
 *   `dataDir = <space>/maps`、`dirKey = mapId` 后，服务层数千处路径拼接
 *   无需改动即可落到 `<space>/maps/<mapId>/…`，同时写锁按 `mapId` 分键。
 *   旧布局（V0）保持 `dataDir = DATA_DIR`、`dirKey = userId`。
 */

import type { MapCatalogEntry } from "@knowledge-world/shared";
import { isValidMapId } from "@knowledge-world/shared";
import { isValidUserId } from "../../agents/path-guard.js";
import { MapScopeError } from "./errors.js";
import { detectUserLayout, type UserLayout } from "./layout-migration.js";
import { resolveCompatMapScope, resolveMapScope } from "./map-scope.js";
import { resolveDataSpace, resolveLayout, type DataSpacePaths } from "./paths.js";

export interface RequestMapScope {
  /** v1 = 新布局；v0 = 尚未迁移的旧布局；absent = 无数据（新用户/空目录）。 */
  readonly layout: UserLayout;
  /** 数据空间所有者（真实 userId，只用于审计/日志）。 */
  readonly userId: string;
  /** 交给服务的目录键：V0 = userId；V1 = mapId；absent = userId。 */
  readonly dirKey: string;
  /** V1 的地图 ID；V0/absent 为 null。 */
  readonly mapId: string | null;
  /** 交给服务的 dataDir：V1 = `<space>/maps`；其余 = 数据根。 */
  readonly dataDir: string;
  /** V1 的数据空间路径；其余为 null。 */
  readonly space: DataSpacePaths | null;
  readonly entry: MapCatalogEntry | null;
}

export interface ResolveRequestScopeOptions {
  /** 显式地图地址里的 mapId；缺省时旧地址解析到兼容图。 */
  readonly mapId?: string | null;
  /** 只读入口（历史/预览）允许访问归档图。默认按写入处理。 */
  readonly allowArchived?: boolean;
  /** 已判定布局时直接传入（同一请求内多次解析可复用）。 */
  readonly layout?: UserLayout;
}

/**
 * 解析一个请求的有效地图范围。
 *
 * 旧布局/空目录不会读清单，也不会因清单缺失而失败——保持现有单图行为，
 * 迁移完成（或建图）后才进入 V1 分支。
 */
export async function resolveRequestMapScope(
  dataRoot: string,
  userId: string,
  options: ResolveRequestScopeOptions = {},
): Promise<RequestMapScope> {
  if (!isValidUserId(userId)) {
    throw new MapScopeError("INVALID_REQUEST", `非法 userId: ${JSON.stringify(userId)}`, { userId });
  }
  if (options.mapId != null && !isValidMapId(options.mapId)) {
    throw new MapScopeError("INVALID_REQUEST", `非法 mapId: ${JSON.stringify(options.mapId)}`, {
      mapId: options.mapId,
    });
  }
  const layout = options.layout ?? (await detectUserLayout(dataRoot, userId));
  const mapId = options.mapId ?? null;

  if (layout !== "v1") {
    return {
      layout,
      userId,
      dirKey: userId,
      mapId: null,
      dataDir: dataRoot,
      space: null,
      entry: null,
    };
  }

  const resolved = mapId
    ? await resolveMapScope(resolveLayout(dataRoot), userId, mapId, {
        requireActive: !(options.allowArchived ?? false),
      })
    : await resolveCompatMapScope(resolveLayout(dataRoot), userId, {
        requireActive: !(options.allowArchived ?? false),
      });

  return {
    layout,
    userId,
    dirKey: resolved.mapId,
    mapId: resolved.mapId,
    dataDir: resolved.mapDataRoot,
    space: resolved.space,
    entry: resolved.entry,
  };
}

/** 数据空间共享设置的 `dataDir`（`settings/` 的父目录 = spaceRoot）。 */
export function settingsDataDirOf(scope: RequestMapScope): string {
  return scope.space?.spaceRoot ?? scope.dataDir;
}

/** 共享设置范围：V1 读 `<space>/settings`（键 = settings）；旧布局读 `<root>/<userId>`。 */
export interface SharedSettingsScope {
  readonly layout: UserLayout;
  readonly dataDir: string;
  readonly dirKey: string;
}

/**
 * 按用户解析共享设置目标（不需要地图范围）。
 *
 * 配置/技能/依赖树这类「一个数据空间一份」的数据，即使入口只带 userId，
 * 也要先看布局：V1 已把设置搬到 `<space>/settings/`，再拼 `<root>/<userId>` 会读空。
 */
export async function resolveSharedSettingsForUser(
  dataRoot: string,
  userId: string,
): Promise<SharedSettingsScope> {
  if (!isValidUserId(userId)) {
    throw new MapScopeError("INVALID_REQUEST", `非法 userId: ${JSON.stringify(userId)}`, { userId });
  }
  const layout = await detectUserLayout(dataRoot, userId);
  if (layout === "v1") {
    const space = resolveDataSpace(resolveLayout(dataRoot), userId);
    return { layout, dataDir: space.spaceRoot, dirKey: "settings" };
  }
  return { layout, dataDir: dataRoot, dirKey: userId };
}

/**
 * 校验一个「应当是地图目录键」的标识。
 *
 * 路由层拿到 `params.userId` 后必须先确认它不是 `..`、绝对路径或分隔符；
 * 地图范围解析会再次校验，这里只是尽早返回 400。
 */
export function isSafeDirKey(value: string): boolean {
  return value.length > 0 && !value.includes("..") && !value.includes("/") && !value.includes("\\");
}

/** 把数据空间路径转成稳定的诊断文本（不含磁盘绝对路径）。 */
export function describeScope(scope: RequestMapScope): string {
  return scope.mapId
    ? `map ${scope.userId}/${scope.mapId}`
    : `user ${scope.userId} (${scope.layout})`;
}

/** 供错误消息复用的范围标识。 */
export function scopeDetails(scope: Pick<RequestMapScope, "userId" | "mapId">): {
  userId: string;
  mapId?: string;
} {
  return scope.mapId ? { userId: scope.userId, mapId: scope.mapId } : { userId: scope.userId };
}

export { MapScopeError, resolveDataSpace };
