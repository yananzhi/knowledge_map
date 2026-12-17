/**
 * catalog-service.ts — 地图清单（`catalog.json`）的读取、校验与原子更新。
 *
 * 职责边界（I02.3）：
 *   · 只负责**清单文件**本身：读取、校验、创建、改名、归档、恢复、原子写。
 *   · 不创建地图目录内容（那是 map-scope / 地图服务的事），不写操作记录。
 *   · 锁顺序固定：清单锁 → 地图锁。只持清单锁的代码不得再等待地图锁
 *     （本模块不调用任何地图服务，天然满足）。
 *
 * 并发：进程内按数据空间串行（`withCatalogLock`）。跨进程依赖「数据底座主写进程」
 * 约定（见 layout-ownership.ts）；清单写入用 tmp + 原子 rename，读者永远看到完整 JSON。
 */

import fse from "fs-extra";
import path from "node:path";
import {
  MapCatalogEntrySchema,
  MapCatalogSchema,
  isValidMapId,
  type MapCatalog,
  type MapCatalogEntry,
  type MapErrorCode,
  type MapSummary,
} from "@knowledge-world/shared";
import { atomicRename } from "../concurrency/atomic-rename.js";
import { logWarn } from "../logger.js";
import { MapScopeError } from "./errors.js";
import { withCatalogLock } from "./locks.js";
import {
  resolveDataSpace,
  type DataLayout,
  type DataSpacePaths,
} from "./paths.js";

/** 读取结果：清单 + 是否为首次创建（迁移前判定用）。 */
export interface CatalogStore {
  readonly userId: string;
  readonly space: DataSpacePaths;
  readonly catalog: MapCatalog;
}

// ---------------------------------------------------------------------------
// 读取
// ---------------------------------------------------------------------------

export class LayoutUnknownError extends MapScopeError {
  constructor(message: string, details: Record<string, string | number | boolean | null> = {}) {
    super("LAYOUT_UNKNOWN", message, details);
    this.name = "LayoutUnknownError";
  }
}

function assertKnownLayout(raw: unknown, space: DataSpacePaths): MapCatalog {
  const parsed = MapCatalogSchema.safeParse(raw);
  if (parsed.success) {
    if (parsed.data.data_space !== space.userId) {
      throw new LayoutUnknownError("清单的 data_space 与目录不一致", {
        userId: space.userId,
        dataSpace: parsed.data.data_space,
      });
    }
    return parsed.data;
  }
  const rawVersion = (raw as { layout_version?: unknown } | null)?.layout_version;
  throw new LayoutUnknownError(
    typeof rawVersion === "number" && rawVersion > 1
      ? `数据布局版本 ${rawVersion} 高于当前程序支持的 1，请升级应用后再打开`
      : "地图清单无法解析或版本不受支持",
    { userId: space.userId, rawVersion: typeof rawVersion === "number" ? rawVersion : null },
  );
}

/** 读清单；不存在返回 null（调用方决定是初始化还是报错）。 */
export async function readCatalog(
  layout: DataLayout,
  userId: string,
): Promise<CatalogStore | null> {
  const space = resolveDataSpace(layout, userId);
  let raw: unknown;
  try {
    raw = await fse.readJson(space.catalogPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    logWarn("catalog-service: 读取 catalog.json 失败", {
      userId,
      path: space.catalogPath,
      code: code ?? null,
    });
    throw new LayoutUnknownError("地图清单读取失败", { userId, code: code ?? null });
  }
  return { userId, space, catalog: assertKnownLayout(raw, space) };
}

/** 读清单；不存在按 `MAP_NOT_FOUND` 拒绝（布局尚未迁移）。 */
export async function readCatalogOrThrow(
  layout: DataLayout,
  userId: string,
): Promise<CatalogStore> {
  const store = await readCatalog(layout, userId);
  if (!store) {
    throw new MapScopeError("MAP_NOT_FOUND", "数据空间尚未建立地图清单", { userId });
  }
  return store;
}

// ---------------------------------------------------------------------------
// 原子写
// ---------------------------------------------------------------------------

async function writeCatalogAtomic(space: DataSpacePaths, catalog: MapCatalog): Promise<void> {
  const now = new Date().toISOString();
  const parsed = MapCatalogSchema.parse({ ...catalog, updated_at: now });
  await fse.ensureDir(space.spaceRoot);
  const tmpPath = path.join(
    space.spaceRoot,
    `.catalog.json.tmp-${process.pid}-${Date.now().toString(36)}`,
  );
  await fse.writeJson(tmpPath, parsed, { spaces: 2 });
  try {
    await atomicRename(tmpPath, space.catalogPath);
  } catch (err) {
    await fse.remove(tmpPath).catch(() => undefined);
    throw err;
  }
}

/** 在清单锁内执行「读-改-写」。回调用完整的 store，必须返回新清单。 */
export async function updateCatalog(
  layout: DataLayout,
  userId: string,
  mutate: (catalog: MapCatalog, store: CatalogStore) => MapCatalog,
): Promise<CatalogStore> {
  const space = resolveDataSpace(layout, userId);
  return withCatalogLock(space.spaceRoot, async () => {
    const store = await readCatalogOrThrow(layout, userId);
    const next = MapCatalogSchema.parse(mutate(store.catalog, store));
    await writeCatalogAtomic(space, next);
    return { userId, space, catalog: next };
  });
}

// ---------------------------------------------------------------------------
// 初始化（首次布局建立 / 迁移发布）
// ---------------------------------------------------------------------------

export interface CreateCatalogInput {
  readonly layout: DataLayout;
  readonly userId: string;
  /** 首张地图的登记项（迁移时是兼容图；空安装是样例图）。 */
  readonly firstMap: {
    readonly id: string;
    readonly name: string;
    readonly rootLabel?: string;
    readonly legacy?: boolean;
  };
  readonly now?: string;
}

/** 建立清单并写定兼容图 ID。已存在时直接返回（幂等）。 */
export async function ensureCatalog(input: CreateCatalogInput): Promise<CatalogStore> {
  const { layout, userId, firstMap } = input;
  const now = input.now ?? new Date().toISOString();
  const space = resolveDataSpace(layout, userId);

  return withCatalogLock(space.spaceRoot, async () => {
    const existing = await readCatalog(layout, userId);
    if (existing) return existing;

    if (!isValidMapId(firstMap.id)) {
      throw new MapScopeError("INVALID_REQUEST", `非法兼容图 ID：${firstMap.id}`, {
        userId,
        mapId: firstMap.id,
      });
    }

    const entry = MapCatalogEntrySchema.parse({
      id: firstMap.id,
      name: firstMap.name,
      root_label: firstMap.rootLabel ?? firstMap.name,
      status: "active",
      legacy: firstMap.legacy ?? false,
      created_at: now,
      updated_at: now,
      archived_at: null,
    });

    const catalog: MapCatalog = {
      layout_version: 1,
      data_space: userId,
      compat_map_id: entry.id,
      maps: [entry],
      created_at: now,
      updated_at: now,
    };
    await writeCatalogAtomic(space, catalog);
    return { userId, space, catalog };
  });
}

// ---------------------------------------------------------------------------
// 建图 / 改名 / 归档 / 恢复
// ---------------------------------------------------------------------------

const MAX_MAP_NAME_LENGTH = 120;

function normalizeName(raw: string): string {
  return raw.trim();
}

function assertValidName(name: string): string {
  const normalized = normalizeName(name);
  if (normalized.length === 0) {
    throw new MapScopeError("INVALID_REQUEST", "地图名称不能为空");
  }
  if (normalized.length > MAX_MAP_NAME_LENGTH) {
    throw new MapScopeError("INVALID_REQUEST", `地图名称不能超过 ${MAX_MAP_NAME_LENGTH} 字`);
  }
  return normalized;
}

function assertNameAvailable(catalog: MapCatalog, name: string, exceptMapId?: string): void {
  // 归档地图的名称不占位：它已经不在可用列表里，用户可以在同一数据空间
  // 用同名新建；恢复归档图时再要求改名（设计 §2.2「恢复时名称冲突」）。
  const conflict = catalog.maps.find(
    (m) => m.id !== exceptMapId && m.status === "active" && m.name === name,
  );
  if (conflict) {
    throw new MapScopeError("MAP_NAME_CONFLICT", `地图名称已被占用：${name}`, {
      name,
      conflictMapId: conflict.id,
    });
  }
}

/**
 * 从用户输入派生合法且未被占用的地图 ID。
 *
 * 规则：`map-<slug>`；slug 由 ASCII 字母数字派生（CJK 等无 ASCII 时回退时间戳），
 * 冲突时追加 `-n2…`（每段首字符仍是字母，满足 MAP_ID_RE）。
 * 地图 ID 永不复用：归档地图的 ID 仍占位。
 */
export function deriveMapId(name: string, taken: ReadonlySet<string>): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .replace(/(^|-)(\d)/g, "$1n$2");

  const base = slug.length > 0 ? `map-${slug}` : `map-${Date.now().toString(36)}`;
  if (isValidMapId(base) && !taken.has(base)) return base;

  for (let suffix = 2; suffix <= 999; suffix++) {
    const candidate = `${base}-n${suffix}`;
    if (isValidMapId(candidate) && !taken.has(candidate)) return candidate;
  }
  throw new MapScopeError("MAP_ID_CONFLICT", `无法为地图 ${name} 分配可用 ID`);
}

export interface CreateMapResult {
  readonly store: CatalogStore;
  readonly entry: MapCatalogEntry;
}

/** 在清单中登记一张新地图（不创建目录；目录由调用方在同一发布流程内准备）。 */
export async function registerMap(
  layout: DataLayout,
  userId: string,
  input: { readonly name: string; readonly rootLabel?: string; readonly requestedId?: string },
): Promise<CreateMapResult> {
  const name = assertValidName(input.name);
  let created: MapCatalogEntry | null = null;
  const store = await updateCatalog(layout, userId, (catalog) => {
    assertNameAvailable(catalog, name);
    const taken = new Set(catalog.maps.map((m) => m.id));
    const id = input.requestedId ?? deriveMapId(name, taken);
    if (!isValidMapId(id)) {
      throw new MapScopeError("INVALID_REQUEST", `非法地图 ID：${id}`, { mapId: id });
    }
    if (taken.has(id)) {
      throw new MapScopeError("MAP_ID_CONFLICT", `地图 ID 已被占用：${id}`, { mapId: id });
    }
    const now = new Date().toISOString();
    const entry = MapCatalogEntrySchema.parse({
      id,
      name,
      root_label: input.rootLabel ?? name,
      status: "active",
      legacy: false,
      created_at: now,
      updated_at: now,
      archived_at: null,
    });
    created = entry;
    return { ...catalog, maps: [...catalog.maps, entry] };
  });
  if (!created) {
    // 理论不可达：updateCatalog 成功返回即代表回调已写入新条目。
    throw new MapScopeError("MAP_NOT_FOUND", `登记后找不到地图：${name}`, { userId, name });
  }
  return { store, entry: created };
}

/** 只改显示名（地图 ID、地址、目录保持不变）。 */
export async function renameMap(
  layout: DataLayout,
  userId: string,
  mapId: string,
  nextName: string,
): Promise<CatalogStore> {
  const name = assertValidName(nextName);
  return updateCatalog(layout, userId, (catalog) => {
    const entry = catalog.maps.find((m) => m.id === mapId);
    if (!entry) {
      throw new MapScopeError("MAP_NOT_FOUND", `地图不存在：${mapId}`, { userId, mapId });
    }
    if (entry.name === name) return catalog;
    assertNameAvailable(catalog, name, mapId);
    return {
      ...catalog,
      maps: catalog.maps.map((m) =>
        m.id === mapId ? { ...m, name, updated_at: new Date().toISOString() } : m,
      ),
    };
  });
}

/** 归档：从可用列表移入归档列表。至少保留一张可用图。 */
export async function archiveMap(
  layout: DataLayout,
  userId: string,
  mapId: string,
): Promise<CatalogStore> {
  return updateCatalog(layout, userId, (catalog) => {
    const entry = catalog.maps.find((m) => m.id === mapId);
    if (!entry) {
      throw new MapScopeError("MAP_NOT_FOUND", `地图不存在：${mapId}`, { userId, mapId });
    }
    if (entry.status === "archived") return catalog;
    const activeCount = catalog.maps.filter((m) => m.status === "active").length;
    if (activeCount <= 1) {
      throw new MapScopeError("LAST_ACTIVE_MAP", "不能归档最后一张可用地图", { userId, mapId });
    }
    const now = new Date().toISOString();
    return {
      ...catalog,
      maps: catalog.maps.map((m) =>
        m.id === mapId ? { ...m, status: "archived", archived_at: now, updated_at: now } : m,
      ),
    };
  });
}

/**
 * 恢复归档地图：保留原 ID 与目录。
 * 名称冲突时要求调用方显式给出新名称（`renameTo`）。
 */
export async function restoreMap(
  layout: DataLayout,
  userId: string,
  mapId: string,
  options: { readonly renameTo?: string } = {},
): Promise<CatalogStore> {
  const renameTo = options.renameTo === undefined ? undefined : assertValidName(options.renameTo);
  return updateCatalog(layout, userId, (catalog) => {
    const entry = catalog.maps.find((m) => m.id === mapId);
    if (!entry) {
      throw new MapScopeError("MAP_NOT_FOUND", `地图不存在：${mapId}`, { userId, mapId });
    }
    if (entry.status === "active") return catalog;

    let finalName = entry.name;
    if (renameTo !== undefined) {
      assertNameAvailable(catalog, renameTo, mapId);
      finalName = renameTo;
    } else {
      const conflict = catalog.maps.some((m) => m.id !== mapId && m.name === entry.name);
      if (conflict) {
        throw new MapScopeError("MAP_NAME_CONFLICT", `恢复时名称冲突：${entry.name}`, {
          userId,
          mapId,
          name: entry.name,
        });
      }
    }
    const now = new Date().toISOString();
    return {
      ...catalog,
      maps: catalog.maps.map((m) =>
        m.id === mapId
          ? { ...m, status: "active", archived_at: null, name: finalName, updated_at: now }
          : m,
      ),
    };
  });
}

// ---------------------------------------------------------------------------
// 摘要
// ---------------------------------------------------------------------------

export function toMapSummary(entry: MapCatalogEntry, catalog: MapCatalog): MapSummary {
  return {
    id: entry.id,
    name: entry.name,
    root_label: entry.root_label ?? null,
    status: entry.status,
    legacy: entry.legacy,
    created_at: entry.created_at,
    updated_at: entry.updated_at,
    archived_at: entry.archived_at,
    is_compat: catalog.compat_map_id === entry.id,
  };
}

export function listMapSummaries(store: CatalogStore): MapSummary[] {
  return store.catalog.maps.map((entry) => toMapSummary(entry, store.catalog));
}

// ---------------------------------------------------------------------------
// 低层校验辅助（供其它服务复用，避免规则漂移）
// ---------------------------------------------------------------------------

export function requireMapEntry(store: CatalogStore, mapId: string): MapCatalogEntry {
  const entry = store.catalog.maps.find((m) => m.id === mapId);
  if (!entry) {
    throw new MapScopeError("MAP_NOT_FOUND", `地图不存在：${mapId}`, {
      userId: store.userId,
      mapId,
    });
  }
  return entry;
}

export function requireActiveMapEntry(store: CatalogStore, mapId: string): MapCatalogEntry {
  const entry = requireMapEntry(store, mapId);
  if (entry.status !== "active") {
    throw new MapScopeError("MAP_ARCHIVED", `地图已归档：${entry.name}`, {
      userId: store.userId,
      mapId,
    });
  }
  return entry;
}

/** 归一化一组错误码，供测试与日志断言（避免测试里抄字符串）。 */
export function isMapErrorCode(err: unknown, code: MapErrorCode): boolean {
  return err instanceof MapScopeError && err.code === code;
}
