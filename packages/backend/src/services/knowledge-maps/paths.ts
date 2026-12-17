/**
 * paths.ts — 多地图布局的**唯一**路径解析入口。
 *
 * 布局（V1）：
 *
 *   DATA_DIR/
 *     _knowledge-maps/
 *       <userId>/
 *         catalog.json
 *         settings/                      ← 数据空间共享（LLM 配置、技能、通用依赖树）
 *         maps/<mapId>/                  ← 单图数据根（map.json、nodes/、sessions/、.git …）
 *         operations/<operationId>.json
 *
 * 规则（设计 §7.1 + I02.2）：
 *   · 前端、旧路径与 MCP 只能提交**逻辑标识**（userId / mapId），物理路径只在本模块拼。
 *   · 所有标识先过格式校验，再拼路径；禁止 `..`、绝对路径、分隔符混入。
 *   · 旧布局（V0）路径只由 `legacyUserDir()` 提供，供迁移与只读回退使用。
 */

import path from "node:path";
import fse from "fs-extra";
import { KNOWLEDGE_MAPS_DIR, isValidMapId } from "@knowledge-world/shared";
import { isValidUserId } from "../../agents/path-guard.js";
import { logWarn } from "../logger.js";
import { MapScopeError } from "./errors.js";

/** 数据空间下的固定子目录名。 */
export const SETTINGS_DIR_NAME = "settings";
export const MAPS_DIR_NAME = "maps";
export const OPERATIONS_DIR_NAME = "operations";
export const CATALOG_FILE_NAME = "catalog.json";

export interface DataLayout {
  /** 启动时传入的数据根（DATA_DIR）。 */
  readonly dataRoot: string;
  /** `<dataRoot>/_knowledge-maps`。 */
  readonly layoutRoot: string;
}

export function resolveLayout(dataRoot: string): DataLayout {
  return {
    dataRoot: path.resolve(dataRoot),
    layoutRoot: path.join(path.resolve(dataRoot), KNOWLEDGE_MAPS_DIR),
  };
}

export interface DataSpacePaths {
  readonly userId: string;
  /** `_knowledge-maps/<userId>`。 */
  readonly spaceRoot: string;
  readonly catalogPath: string;
  /** 共享设置目录（`settings/`）。 */
  readonly settingsDir: string;
  /** 共享设置的 `config.json`（LLM 模型与密钥）。 */
  readonly settingsConfigPath: string;
  /** 共享技能目录。 */
  readonly skillsDir: string;
  /** 共享通用依赖树资料目录。 */
  readonly dependencyGraphDir: string;
  /** 地图目录的父目录（`maps/`）——**服务实例化用的 root**，见 `MapScope`。 */
  readonly mapsDir: string;
  readonly operationsDir: string;
  /** 某地图的数据目录（`maps/<mapId>/`）。 */
  readonly mapDirOf: (mapId: string) => string;
  readonly operationPathOf: (operationId: string) => string;
  /** 预览记录：`operations/<operationId>.preview.json`。 */
  readonly operationPreviewPathOf: (operationId: string) => string;
  /** 待补快照记录：`operations/<operationId>.snapshot-<mapId>.json`。 */
  readonly operationSnapshotPathOf: (operationId: string, mapId: string) => string;
  /** 待补快照的捕获内容目录：`operations/<operationId>.snapshot-<mapId>/`。 */
  readonly operationSnapshotDirOf: (operationId: string, mapId: string) => string;
  /** 操作结果 sidecar：`operations/<operationId>.result.json`（F06 重试返回原结果）。 */
  readonly operationResultPathOf: (operationId: string) => string;
}

function assertUserId(userId: string): void {
  if (!isValidUserId(userId)) {
    throw new MapScopeError("INVALID_REQUEST", `非法 userId: ${JSON.stringify(userId)}`, { userId });
  }
}

function assertMapId(mapId: string): void {
  if (!isValidMapId(mapId)) {
    throw new MapScopeError("INVALID_REQUEST", `非法 mapId: ${JSON.stringify(mapId)}`, { mapId });
  }
}

/** 操作 ID 只允许安全字符（由服务端生成 `op-<uuid>`），再防御一次路径越界。 */
const OPERATION_ID_RE = /^op-[a-z0-9]+(-[a-z0-9]+)*$/;

export function isValidOperationId(id: string): boolean {
  return OPERATION_ID_RE.test(id);
}

function assertOperationId(operationId: string): void {
  if (!isValidOperationId(operationId)) {
    throw new MapScopeError("INVALID_REQUEST", `非法 operationId: ${JSON.stringify(operationId)}`, {
      operationId,
    });
  }
}

export function resolveDataSpace(layout: DataLayout, userId: string): DataSpacePaths {
  assertUserId(userId);
  const spaceRoot = path.join(layout.layoutRoot, userId);
  const mapsDir = path.join(spaceRoot, MAPS_DIR_NAME);
  const operationsDir = path.join(spaceRoot, OPERATIONS_DIR_NAME);

  const mapDirOf = (mapId: string): string => {
    assertMapId(mapId);
    return path.join(mapsDir, mapId);
  };

  const operationPathOf = (operationId: string): string => {
    assertOperationId(operationId);
    return path.join(operationsDir, `${operationId}.json`);
  };

  const operationPreviewPathOf = (operationId: string): string => {
    assertOperationId(operationId);
    return path.join(operationsDir, `${operationId}.preview.json`);
  };

  const operationSnapshotPathOf = (operationId: string, mapId: string): string => {
    assertOperationId(operationId);
    assertMapId(mapId);
    return path.join(operationsDir, `${operationId}.snapshot-${mapId}.json`);
  };

  const operationSnapshotDirOf = (operationId: string, mapId: string): string => {
    assertOperationId(operationId);
    assertMapId(mapId);
    return path.join(operationsDir, `${operationId}.snapshot-${mapId}`);
  };

  const operationResultPathOf = (operationId: string): string => {
    assertOperationId(operationId);
    return path.join(operationsDir, `${operationId}.result.json`);
  };

  return {
    userId,
    spaceRoot,
    catalogPath: path.join(spaceRoot, CATALOG_FILE_NAME),
    settingsDir: path.join(spaceRoot, SETTINGS_DIR_NAME),
    settingsConfigPath: path.join(spaceRoot, SETTINGS_DIR_NAME, "config.json"),
    skillsDir: path.join(spaceRoot, SETTINGS_DIR_NAME, "skills"),
    dependencyGraphDir: path.join(spaceRoot, SETTINGS_DIR_NAME, "dependency-graph"),
    mapsDir,
    operationsDir,
    mapDirOf,
    operationPathOf,
    operationPreviewPathOf,
    operationSnapshotPathOf,
    operationSnapshotDirOf,
    operationResultPathOf,
  };
}

/**
 * 旧布局（V0）的数据空间目录：`<dataRoot>/<userId>/`。
 *
 * **只给迁移、只读回退与「旧地址」兼容读取使用**——常规业务代码不得从这里读写。
 */
export function legacyUserDir(dataRoot: string, userId: string): string {
  assertUserId(userId);
  return path.join(path.resolve(dataRoot), userId);
}

/**
 * 校验落盘路径确实位于给定根目录之内（防符号链接/拼接越界）。
 * 纯字符串比较（不做 realpath）：调用方拿到的路径都由本模块拼接，
 * 这里只兜底「外部传入的 id 里混入分隔符」这种事故。
 */
export function isPathInside(root: string, candidate: string): boolean {
  const normalizedRoot = path.resolve(root);
  const normalized = path.resolve(candidate);
  const rel = path.relative(normalizedRoot, normalized);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * 按服务实例的 (dataDir, dirKey) 反推归属地图。
 *
 * V1（dataDir=`<space>/maps`）返回 dirKey（即 mapId）；其余布局返回 null。
 * 判定与 sharedSettingsScopeFor 同源（basename 两级比对），抽出来是为让
 * 会话归属（chat-service）与 Agent 上下文（agents/context）共用一套口径，
 * 避免各写一遍检测逻辑后漂移。纯字符串判定，不读盘，不抛错。
 */
export function homeMapIdForScope(dataDir: string, dirKey: string): string | null {
  const resolved = path.resolve(dataDir);
  const isV1MapsRoot =
    path.basename(resolved) === "maps" &&
    path.basename(path.dirname(path.dirname(resolved))) === KNOWLEDGE_MAPS_DIR;
  return isV1MapsRoot ? dirKey : null;
}

/**
 * 共享设置范围（按 dataDir 反推布局）。
 *
 * 给 Agent 运行期使用：它只拿到已解析的地图范围（dataDir=`<space>/maps`、
 * 目录键=mapId），但技能/依赖树/LLM 配置属于数据空间共享设置。
 */
export function sharedSettingsScopeFor(
  dataDir: string,
  dirKey: string,
): { dataDir: string; dirKey: string } {
  const resolved = path.resolve(dataDir);
  const isV1MapsRoot =
    path.basename(resolved) === "maps" &&
    path.basename(path.dirname(path.dirname(resolved))) === KNOWLEDGE_MAPS_DIR;
  return isV1MapsRoot ? { dataDir: path.dirname(resolved), dirKey: SETTINGS_DIR_NAME } : { dataDir: resolved, dirKey };
}

/** 一个可枚举的「数据范围」：服务实例的 dataDir + 目录键（V1 = mapId）。 */export interface DataScope {
  readonly layout: "v0" | "v1";
  readonly dataDir: string;
  readonly dirKey: string;
  readonly userId: string;
  readonly mapId: string | null;
}

/**
 * 枚举数据根下所有已发布的数据范围（启动期后台任务/清理用）。
 *
 * · V1：只认清单里登记的地图（`maps/<mapId>/`），清单外目录不碰；
 * · V0：带 `map.json` 的旧用户目录。
 *
 * 单个清单/目录读失败只跳过该项，不影响其它范围。
 */
export async function listDataScopes(dataRoot: string): Promise<DataScope[]> {
  const layout = resolveLayout(dataRoot);
  const scopes: DataScope[] = [];
  const v1UserIds = new Set<string>();

  let users: import("node:fs").Dirent[] = [];
  try {
    users = await fse.readdir(layout.layoutRoot, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      logWarn("paths: 无法读取新布局根目录", {
        layoutRoot: layout.layoutRoot,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  for (const user of users) {
    if (!user.isDirectory() || !isValidUserId(user.name)) continue;
    const space = resolveDataSpace(layout, user.name);
    let catalog: unknown;
    try {
      catalog = await fse.readJson(space.catalogPath);
    } catch {
      continue;
    }
    const maps = (catalog as { maps?: { id?: unknown }[] } | null)?.maps;
    if (!Array.isArray(maps)) continue;
    v1UserIds.add(user.name);
    for (const map of maps) {
      if (typeof map?.id !== "string" || !isValidMapId(map.id)) continue;
      scopes.push({
        layout: "v1",
        dataDir: space.mapsDir,
        dirKey: map.id,
        userId: user.name,
        mapId: map.id,
      });
    }
  }

  let legacy: import("node:fs").Dirent[] = [];
  try {
    legacy = await fse.readdir(layout.dataRoot, { withFileTypes: true });
  } catch {
    return scopes;
  }
  for (const entry of legacy) {
    if (!entry.isDirectory() || entry.name.startsWith("_") || entry.name.startsWith(".")) continue;
    if (!isValidUserId(entry.name)) continue;
    // 已迁移到 V1 的用户保留旧目录作回退，但不再当作活动范围（避免重复恢复/清理）。
    if (v1UserIds.has(entry.name)) continue;
    const userDir = path.join(layout.dataRoot, entry.name);
    const looksLikeUser =
      (await fse.pathExists(path.join(userDir, "map.json"))) ||
      (await fse.pathExists(path.join(userDir, "tasks")));
    if (!looksLikeUser) continue;
    scopes.push({
      layout: "v0",
      dataDir: layout.dataRoot,
      dirKey: entry.name,
      userId: entry.name,
      mapId: null,
    });
  }
  return scopes;
}
