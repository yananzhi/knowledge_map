/**
 * layout-migration.ts — V0→V1 布局迁移（旧目录接管）。
 *
 * V0：`DATA_DIR/<userId>/` 直接放图数据与共享配置。
 * V1：`DATA_DIR/_knowledge-maps/<userId>/{catalog.json, settings/, maps/<mapId>/}`。
 *
 * 迁移原则（I04 / 设计 §7.3）：
 *   · **原目录只读不删**：所有改动发生在 `DATA_DIR/_knowledge-maps.staging-*` 副本上；
 *     发布 = 把暂存的数据空间目录 rename 到正式位置（同卷原子）。
 *   · 业务数据升级复用既有 V1–V15 migrator 链（`upgradeUserData`），不另写一套。
 *   · 有 Git 时校验副本 HEAD 与原仓库一致；无 Git（或仓库损坏）时退化为纯文件复制，
 *     迁移失败只丢暂存副本，不依赖 Git 回滚。
 *   · 迁移状态写到 `DATA_DIR/_knowledge-maps.migrations/<userId>.json`，成功失败都留痕；
 *     成功时另在数据空间内写 `migration.json`，随发布原子可见。
 *   · 兼容图 ID 固定为 `map-legacy`，首次迁移写定后由清单 `compat_map_id` 固化。
 */

import { randomUUID } from "node:crypto";
import fse from "fs-extra";
import path from "node:path";
import { simpleGit } from "simple-git";
import {
  CURRENT_DATA_VERSION,
  LAYOUT_MIGRATIONS_DIR,
  LAYOUT_STAGING_PREFIX,
  MapMigrationStatusSchema,
  SUPPORTED_DATA_VERSIONS,
  type MapMigrationStatus,
} from "@knowledge-world/shared";
import { isValidUserId } from "../../agents/path-guard.js";
import { upgradeUserData, type MigrationGitOps } from "../data-migrators.js";
import { atomicRename } from "../concurrency/atomic-rename.js";
import { isMapIsolated } from "../concurrency/runtime-state.js";
import { GitStateService } from "../git-state-service.js";
import { logInfo, logWarn } from "../logger.js";
import { ensureCatalog } from "./catalog-service.js";
import { MapScopeError } from "./errors.js";
import {
  legacyUserDir,
  resolveDataSpace,
  resolveLayout,
  type DataLayout,
  type DataSpacePaths,
} from "./paths.js";

/** 兼容图固定 ID（不随旧图标题变化；永不复用）。 */
export const LEGACY_MAP_ID = "map-legacy";
export const LEGACY_MAP_NAME = "知识地图";

/** 原目录中属于**数据空间共享设置**的条目（其余都归地图）。 */
export const SHARED_ENTRY_NAMES: ReadonlySet<string> = new Set([
  "config.json",
  "skills",
  "dependency-graph",
]);

const SHARED_ENTRIES = SHARED_ENTRY_NAMES;

/** 已知地图条目；不在共享/已知清单里的条目按未知保留并上报。 */
const KNOWN_MAP_ENTRIES = new Set([
  "map.json",
  "nodes",
  "sessions",
  "chat-sessions",
  "tasks",
  "traces",
  "raw-logs",
  "llm-raw-logs",
  "cache-stats",
  "review-logs",
  "decisions",
  "attachments",
  "learning-plan.json",
  "profile.json",
  "view-state.json",
  "replay-log.jsonl",
  ".git",
  ".gitignore",
  ".gitkeep",
]);

const MIGRATION_FILE_NAME = "migration.json";

// ---------------------------------------------------------------------------
// 状态读写
// ---------------------------------------------------------------------------

function statusDirOf(dataRoot: string): string {
  return path.join(path.resolve(dataRoot), LAYOUT_MIGRATIONS_DIR);
}

function statusPathOf(dataRoot: string, userId: string): string {
  return path.join(statusDirOf(dataRoot), `${userId}.json`);
}

/** 读迁移状态；没有记录返回 null。 */
export async function readMigrationStatus(
  dataRoot: string,
  userId: string,
): Promise<MapMigrationStatus | null> {
  try {
    const raw = await fse.readJson(statusPathOf(dataRoot, userId));
    const parsed = MapMigrationStatusSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    logWarn("layout-migration: 读取迁移状态失败", {
      userId,
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

async function writeMigrationStatus(
  dataRoot: string,
  status: MapMigrationStatus,
): Promise<void> {
  const dir = statusDirOf(dataRoot);
  await fse.ensureDir(dir);
  const file = statusPathOf(dataRoot, status.user_id);
  const tmp = path.join(dir, `.${status.user_id}.${process.pid}.${Date.now().toString(36)}.tmp`);
  await fse.writeJson(tmp, status, { spaces: 2 });
  try {
    await atomicRename(tmp, file);
  } catch (err) {
    await fse.remove(tmp).catch(() => undefined);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// 布局判定
// ---------------------------------------------------------------------------

export type UserLayout = "v1" | "v0" | "absent";

/** 判定单个数据空间的布局：有清单 = V1；有旧目录 = V0；都没有 = absent。 */
export async function detectUserLayout(dataRoot: string, userId: string): Promise<UserLayout> {
  if (!isValidUserId(userId)) return "absent";
  const space = resolveDataSpace(resolveLayout(dataRoot), userId);
  if (await fse.pathExists(space.catalogPath)) return "v1";
  const legacy = legacyUserDir(dataRoot, userId);
  if (await fse.pathExists(path.join(legacy, "map.json"))) return "v0";
  return "absent";
}

// ---------------------------------------------------------------------------
// 原目录盘点
// ---------------------------------------------------------------------------

interface LegacyInventory {
  readonly businessVersion: number;
  readonly hadFailureFlag: boolean;
  readonly unknownEntries: string[];
  readonly hasGit: boolean;
  readonly gitHead: string | null;
}

async function inspectLegacyMap(legacyDir: string): Promise<LegacyInventory> {
  const mapPath = path.join(legacyDir, "map.json");
  let raw: unknown;
  try {
    raw = await fse.readJson(mapPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new MapScopeError(
      "LAYOUT_UNKNOWN",
      code === "ENOENT" ? "旧数据缺少 map.json" : "旧 map.json 无法解析",
      { code: code ?? null },
    );
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new MapScopeError("LAYOUT_UNKNOWN", "旧 map.json 不是对象");
  }
  const record = raw as Record<string, unknown>;
  const version = typeof record._version === "number" ? record._version : 1;
  if (!SUPPORTED_DATA_VERSIONS.includes(version as (typeof SUPPORTED_DATA_VERSIONS)[number])) {
    throw new MapScopeError("LAYOUT_UNKNOWN", `不支持的业务数据版本 ${version}`, { version });
  }

  const entries = await fse.readdir(legacyDir);
  const unknownEntries = entries.filter(
    (name) => !SHARED_ENTRIES.has(name) && !KNOWN_MAP_ENTRIES.has(name),
  );

  const hasGit = await fse.pathExists(path.join(legacyDir, ".git"));
  let gitHead: string | null = null;
  if (hasGit) {
    try {
      const git = simpleGit(legacyDir);
      if (await git.checkIsRepo()) {
        gitHead = (await git.revparse(["HEAD"])).trim() || null;
      }
    } catch (err) {
      // 仓库损坏/未完成 init：按「无 Git」处理，保留文件即可，不阻断迁移。
      logWarn("layout-migration: 旧目录 Git 不可读，按无 Git 迁移", {
        dir: legacyDir,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    businessVersion: version,
    hadFailureFlag: record._migration_failed === true,
    unknownEntries,
    hasGit,
    gitHead,
  };
}

// ---------------------------------------------------------------------------
// 无 Git 兜底（暂存副本失败即丢弃，不需要回滚原目录）
// ---------------------------------------------------------------------------

export function createNoopGitOps(): MigrationGitOps {
  return {
    async ensureRepo() {
      /* 无 Git：不初始化仓库，迁移直接改副本文件 */
    },
    async autoCommit() {
      return { fullHash: "0".repeat(40) };
    },
    async resetToCommit() {
      /* 暂存副本失败会被整体删除，无需回滚 */
    },
  };
}

async function gitAvailable(dir: string): Promise<boolean> {
  try {
    return await new GitStateService(dir).isGitAvailable();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 单空间迁移
// ---------------------------------------------------------------------------

export interface MigrateUserLayoutOptions {
  readonly dataRoot: string;
  readonly userId: string;
  readonly now?: () => Date;
  /**
   * Git 策略：auto = 有 Git 时校验/提交，无 Git 时纯文件复制；
   * none = 强制不加 Git（测试/受限环境）。默认 auto。
   */
  readonly gitMode?: "auto" | "none";
}

export interface MigrateUserLayoutResult {
  /** true = 本次完成了迁移；false = 已经是 V1 或无旧数据。 */
  readonly migrated: boolean;
  readonly status: MapMigrationStatus | null;
}

const USER_LOCKS = new Map<string, Promise<unknown>>();

function withUserMigrationLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = USER_LOCKS.get(key) ?? Promise.resolve();
  const next = previous.then(fn, fn);
  USER_LOCKS.set(
    key,
    next.catch(() => undefined),
  );
  return next;
}

function stagingRootOf(dataRoot: string, userId: string, stamp: string): string {
  return path.join(path.resolve(dataRoot), `${LAYOUT_STAGING_PREFIX}${userId}-${stamp}`);
}

/** 把旧目录复制进暂存空间的地图目录（共享设置先不拆，等业务迁移完成）。 */
async function stageLegacyCopy(
  legacyDir: string,
  space: DataSpacePaths,
  unknownEntries: readonly string[],
): Promise<void> {
  const stagedMapDir = space.mapDirOf(LEGACY_MAP_ID);
  await fse.ensureDir(space.spaceRoot);
  await fse.copy(legacyDir, stagedMapDir, {
    dereference: false,
    errorOnExist: false,
    overwrite: true,
    preserveTimestamps: true,
  });

  // 未知条目已随整目录复制进地图目录；这里只记录，确保发布前能被上层看到。
  for (const name of unknownEntries) {
    if (!(await fse.pathExists(path.join(stagedMapDir, name)))) {
      logWarn("layout-migration: 未知条目在复制后缺失", { name, mapDir: stagedMapDir });
    }
  }
}

/**
 * 业务数据升级完成后，把共享设置从地图目录移到 `settings/`。
 *
 * 顺序不能反：V1→V2 migrator 要读 `config.json` 做 `{llm}`→`{llms}` 升级，
 * 必须先让业务迁移看到它，再由布局迁移改变它的物理位置。
 */
async function splitSharedSettings(space: DataSpacePaths): Promise<void> {
  const stagedMapDir = space.mapDirOf(LEGACY_MAP_ID);
  await fse.ensureDir(space.settingsDir);
  for (const name of SHARED_ENTRIES) {
    const from = path.join(stagedMapDir, name);
    if (!(await fse.pathExists(from))) continue;
    await fse.move(from, path.join(space.settingsDir, name), { overwrite: true });
  }
}

async function validateStagedMap(space: DataSpacePaths): Promise<{ nodeCount: number }> {
  const mapDir = space.mapDirOf(LEGACY_MAP_ID);
  const mapPath = path.join(mapDir, "map.json");
  const raw = (await fse.readJson(mapPath)) as Record<string, unknown>;
  if (raw._version !== CURRENT_DATA_VERSION) {
    throw new MapScopeError(
      "LAYOUT_UNKNOWN",
      `迁移后业务数据版本不是 ${CURRENT_DATA_VERSION}（实际 ${String(raw._version)}）`,
      { version: typeof raw._version === "number" ? raw._version : null },
    );
  }

  let nodeCount = 0;
  const nodesDir = path.join(mapDir, "nodes");
  if (await fse.pathExists(nodesDir)) {
    const walk = async (dir: string): Promise<void> => {
      const entries = await fse.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.name === "node.json") {
          // 只验可解析：schema 的宽容/严格由既有读路径决定，迁移不额外收紧。
          await fse.readJson(full);
          nodeCount++;
        }
      }
    };
    await walk(nodesDir);
  }
  return { nodeCount };
}

async function verifyGitCopy(legacyDir: string, stagedMapDir: string, expectedHead: string | null): Promise<void> {
  if (!expectedHead) return;
  try {
    const git = simpleGit(stagedMapDir);
    if (!(await git.checkIsRepo())) {
      throw new Error("副本不是 Git 仓库");
    }
    const head = (await git.revparse(["HEAD"])).trim();
    if (head !== expectedHead) {
      throw new Error(`HEAD 不一致：原 ${expectedHead} / 副本 ${head}`);
    }
  } catch (err) {
    throw new MapScopeError(
      "LAYOUT_UNKNOWN",
      `Git 副本校验失败：${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * 迁移一个用户的 V0 数据空间到 V1。
 *
 * 幂等：已是 V1 直接返回 `{ migrated: false }`。失败时原目录不变，
 * 暂存副本删除，状态写为 failed 供地图管理页重试。
 */
export async function migrateUserLayout(
  options: MigrateUserLayoutOptions,
): Promise<MigrateUserLayoutResult> {
  const { dataRoot } = options;
  const userId = options.userId;
  if (!isValidUserId(userId)) {
    throw new MapScopeError("INVALID_REQUEST", `非法 userId：${JSON.stringify(userId)}`, { userId });
  }
  const clock = options.now ?? (() => new Date());
  const key = `${path.resolve(dataRoot)}::${userId}`;

  return withUserMigrationLock(key, async () => {
    const current = await detectUserLayout(dataRoot, userId);
    if (current === "v1") {
      return { migrated: false, status: await readMigrationStatus(dataRoot, userId) };
    }
    if (current === "absent") {
      return { migrated: false, status: null };
    }

    const legacyDir = legacyUserDir(dataRoot, userId);
    if (isMapIsolated(legacyDir)) {
      throw new MapScopeError("LAYOUT_UNKNOWN", "旧地图有尚未恢复的事务", { userId });
    }
    const startedAt = clock().toISOString();
    const stamp = `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
    const stagingRoot = stagingRootOf(dataRoot, userId, stamp);
    const stagingLayout = resolveLayout(stagingRoot);
    const stagingSpace = resolveDataSpace(stagingLayout, userId);
    const finalLayout = resolveLayout(dataRoot);
    const finalSpace = resolveDataSpace(finalLayout, userId);

    let businessFromVersion: number | null = null;
    let hadFailureFlag = false;
    let unknownEntries: string[] = [];

    const fail = async (message: string): Promise<MigrateUserLayoutResult> => {
      await fse.remove(stagingRoot).catch(() => undefined);
      const status = MapMigrationStatusSchema.parse({
        version: 1,
        user_id: userId,
        status: "failed",
        from_layout: 0,
        to_layout: 1,
        legacy_map_id: LEGACY_MAP_ID,
        business_from_version: businessFromVersion,
        business_to_version: null,
        had_failure_flag: hadFailureFlag,
        unknown_entries: unknownEntries,
        error: message,
        started_at: startedAt,
        finished_at: clock().toISOString(),
      });
      await writeMigrationStatus(dataRoot, status);
      logWarn("layout-migration: 迁移失败，旧布局保持可用", { userId, error: message });
      return { migrated: false, status };
    };

    try {
      const inventory = await inspectLegacyMap(legacyDir);
      businessFromVersion = inventory.businessVersion;
      hadFailureFlag = inventory.hadFailureFlag;
      unknownEntries = inventory.unknownEntries;

      await fse.remove(stagingRoot);
      await fse.ensureDir(stagingSpace.spaceRoot);
      await stageLegacyCopy(legacyDir, stagingSpace, unknownEntries);
      await verifyGitCopy(
        legacyDir,
        stagingSpace.mapDirOf(LEGACY_MAP_ID),
        inventory.gitHead,
      );

      // 业务数据升级：复用既有 migrator 链（有 Git 校验/提交，无 Git 用 no-op）。
      const hasGitOps =
        options.gitMode !== "none" && (await gitAvailable(stagingSpace.mapsDir));
      const gitOps = hasGitOps
        ? new GitStateService(stagingSpace.mapsDir)
        : createNoopGitOps();
      const result = await upgradeUserData(LEGACY_MAP_ID, stagingSpace.mapsDir, gitOps);
      if (!result.success) {
        return await fail(result.error ?? "业务数据迁移失败");
      }

      await splitSharedSettings(stagingSpace);
      const { nodeCount } = await validateStagedMap(stagingSpace);
      const finishedAt = clock().toISOString();

      // 清单最后写入暂存区（此时目录内容已就绪，发布目录 = 发布整张图）。
      await ensureCatalog({
        layout: stagingLayout,
        userId,
        firstMap: {
          id: LEGACY_MAP_ID,
          name: LEGACY_MAP_NAME,
          legacy: true,
          rootLabel: LEGACY_MAP_NAME,
        },
        now: finishedAt,
      });

      const status = MapMigrationStatusSchema.parse({
        version: 1,
        user_id: userId,
        status: "completed",
        from_layout: 0,
        to_layout: 1,
        legacy_map_id: LEGACY_MAP_ID,
        business_from_version: businessFromVersion,
        business_to_version: CURRENT_DATA_VERSION,
        had_failure_flag: hadFailureFlag,
        unknown_entries: unknownEntries,
        error: null,
        started_at: startedAt,
        finished_at: finishedAt,
      });
      // 空间内副本（随发布原子可见）+ 空间外状态（失败也能查）。
      await fse.writeJson(path.join(stagingSpace.spaceRoot, MIGRATION_FILE_NAME), status, {
        spaces: 2,
      });

      await fse.ensureDir(finalLayout.layoutRoot);
      if (await fse.pathExists(finalSpace.spaceRoot)) {
        if (await fse.pathExists(finalSpace.catalogPath)) {
          // 并发下已被其它进程迁移：丢弃暂存，用已发布结果。
          await fse.remove(stagingRoot);
          return { migrated: false, status: await readMigrationStatus(dataRoot, userId) };
        }
        // 有空间目录但无清单：不可能是已完成的迁移（清单随原子发布一起可见），
        // 只能是残留/滞后写入的脏目录。清掉后继续本次发布。
        logWarn("layout-migration: 空间目录无清单，按残留清理后继续迁移", { userId });
        await fse.remove(finalSpace.spaceRoot);
      }
      await fse.move(stagingSpace.spaceRoot, finalSpace.spaceRoot);
      await fse.remove(stagingRoot).catch(() => undefined);
      await writeMigrationStatus(dataRoot, status);

      logInfo("layout-migration: V0→V1 迁移完成", {
        userId,
        mapId: LEGACY_MAP_ID,
        businessFromVersion,
        businessToVersion: CURRENT_DATA_VERSION,
        nodeCount,
        unknownEntries: unknownEntries.length,
      });
      return { migrated: true, status };
    } catch (err) {
      return await fail(err instanceof Error ? err.message : String(err));
    }
  });
}

// ---------------------------------------------------------------------------
// 批量迁移（启动期）
// ---------------------------------------------------------------------------

export interface MigrateAllResult {
  readonly statuses: MapMigrationStatus[];
  /** 扫描到但未迁移的旧目录及原因。 */
  readonly skipped: { userId: string; reason: string }[];
}

/**
 * 扫描 `DATA_DIR` 下的旧数据空间并迁移。
 *
 * 只处理「目录里有 map.json 且没有 V1 清单」的目录；`_knowledge-maps*`、
 * `curriculum` 等非用户目录天然被跳过。单个用户失败不影响其它用户。
 */
export async function migrateAllUserLayouts(
  dataRoot: string,
  options: { readonly now?: () => Date; readonly gitMode?: "auto" | "none" } = {},
): Promise<MigrateAllResult> {
  const root = path.resolve(dataRoot);
  const statuses: MapMigrationStatus[] = [];
  const skipped: { userId: string; reason: string }[] = [];

  let entries: import("node:fs").Dirent[];
  try {
    entries = await fse.readdir(root, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { statuses, skipped };
    throw err;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const name = entry.name;
    if (name.startsWith("_") || name === "curriculum" || name.startsWith(".")) continue;
    if (!isValidUserId(name)) {
      skipped.push({ userId: name, reason: "非法 userId，未迁移" });
      continue;
    }
    const mapPath = path.join(root, name, "map.json");
    if (!(await fse.pathExists(mapPath))) continue;

    try {
      const result = await migrateUserLayout({
        dataRoot: root,
        userId: name,
        ...(options.now ? { now: options.now } : {}),
        ...(options.gitMode ? { gitMode: options.gitMode } : {}),
      });
      if (result.migrated || result.status?.status === "failed") {
        if (result.status) statuses.push(result.status);
      }
    } catch (err) {
      skipped.push({
        userId: name,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { statuses, skipped };
}

// ---------------------------------------------------------------------------
// 新布局的业务数据升级（供启动期使用）
// ---------------------------------------------------------------------------

export interface UpgradeMapsResult {
  readonly userId: string;
  readonly mapId: string;
  readonly success: boolean;
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly error?: string;
}

/**
 * 对 V1 布局下的每张已登记地图执行业务数据升级。
 *
 * 与 `upgradeAllUsers` 的差别：作用域是 `maps/<mapId>/`，且只处理清单里
 * 已发布的地图；清单外的目录不碰（可能是未完成的操作暂存）。
 */
export async function upgradeAllMaps(
  dataRoot: string,
  gitServiceFactory: (mapsDir: string) => MigrationGitOps = (dir) =>
    new GitStateService(dir),
): Promise<UpgradeMapsResult[]> {
  const layout = resolveLayout(dataRoot);
  const results: UpgradeMapsResult[] = [];

  let users: import("node:fs").Dirent[];
  try {
    users = await fse.readdir(layout.layoutRoot, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return results;
    throw err;
  }

  for (const userEntry of users) {
    if (!userEntry.isDirectory()) continue;
    const userId = userEntry.name;
    if (!isValidUserId(userId)) continue;
    const space = resolveDataSpace(layout, userId);
    let catalogRaw: unknown;
    try {
      catalogRaw = await fse.readJson(space.catalogPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      logWarn("layout-migration: 启动升级跳过不可读清单", {
        userId,
        err: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    const maps = (catalogRaw as { maps?: { id?: unknown }[] } | null)?.maps;
    if (!Array.isArray(maps)) continue;

    const mapsDir = space.mapsDir;
    const gitOps = gitServiceFactory(mapsDir);
    // 按稳定 ID 排序，保证并发启动/多图升级顺序一致。
    const ids = maps
      .map((m) => (typeof m?.id === "string" ? m.id : null))
      .filter((id): id is string => id !== null)
      .sort();

    for (const mapId of ids) {
      try {
        const result = await upgradeUserData(mapId, mapsDir, gitOps);
        results.push({ userId, mapId, ...result });
      } catch (err) {
        results.push({
          userId,
          mapId,
          success: false,
          fromVersion: 0,
          toVersion: CURRENT_DATA_VERSION,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  return results;
}

/** 清理指定用户的残留暂存目录（启动期调用；单进程启动时安全）。 */
export async function cleanupStaleStaging(dataRoot: string): Promise<string[]> {
  const root = path.resolve(dataRoot);
  const removed: string[] = [];
  let entries: string[];
  try {
    entries = await fse.readdir(root);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return removed;
    throw err;
  }
  for (const name of entries) {
    if (!name.startsWith(LAYOUT_STAGING_PREFIX)) continue;
    const full = path.join(root, name);
    try {
      await fse.remove(full);
      removed.push(name);
    } catch (err) {
      logWarn("layout-migration: 清理残留暂存失败", {
        dir: full,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return removed;
}
