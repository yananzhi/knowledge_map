/**
 * legacy-import.ts — F05 从另一份旧数据底座接入一张完整地图副本。
 *
 * 与 V0→V1 启动迁移（layout-migration.ts）的区别：
 *   · 启动迁移处理**当前** DATA_DIR 里的旧目录，并建立数据空间清单；
 *   · 本模块处理**任意路径**的旧目录（旧用户目录或旧地图目录），
 *     在已有 V1 数据空间里新建一张地图，复制 + 升版后按 I03 发布。
 *
 * 不可变约束（设计 §7.3）：
 *   · 源目录**只读**：所有改动发生在暂存副本上，发布前失败不会碰源。
 *   · 共享设置（config/skills/dependency-graph）不随地图接入：接入副本继续
 *     使用当前数据空间的共享配置，源盘上的旧配置保持原样。
 *   · 业务数据版本必须落在 `SUPPORTED_DATA_VERSIONS`，按既有 migrator 链升级；
 *     结构过新/损坏明确拒绝，不登记空图。
 *   · 目录发布走 `commitPublish`（整目录原子 rename），清单登记失败时撤销登记。
 */

import fse from "fs-extra";
import path from "node:path";
import {
  CURRENT_DATA_VERSION,
  SUPPORTED_DATA_VERSIONS,
  type MapSummary,
} from "@knowledge-world/shared";
import { isValidUserId } from "../../agents/path-guard.js";
import { logInfo, logWarn } from "../logger.js";
import { upgradeUserData } from "../data-migrators.js";
import { GitStateService } from "../git-state-service.js";
import {
  readCatalog,
  registerMap,
  toMapSummary,
  updateCatalog,
} from "./catalog-service.js";
import { MapScopeError } from "./errors.js";
import { createOperation, updateOperation } from "./operation-service.js";
import { commitPublish, finalizePublish } from "./publish-service.js";
import { createNoopGitOps, SHARED_ENTRY_NAMES } from "./layout-migration.js";
import { resolveLayout } from "./paths.js";

/** 旧用户目录里已知的地图侧条目（与 layout-migration 的口径一致）。 */
const KNOWN_MAP_ENTRIES: ReadonlySet<string> = new Set([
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

export interface LegacyImportCandidate {
  /** 可直接传给 preview/apply 的绝对路径。 */
  readonly path: string;
  /** 候选地图名（map.json 的根标题或目录名）。 */
  readonly name: string;
}

export interface LegacyImportPreview {
  /** 调用方传入并解析后的绝对路径。 */
  readonly source_dir: string;
  /** 传入的是数据根而非单张地图时，这里列出可选的用户/地图目录。 */
  readonly candidates: readonly LegacyImportCandidate[];
  /** 需要调用方先从 candidates 里选一个子目录。 */
  readonly requires_selection: boolean;
  readonly map_name: string | null;
  readonly root_label: string | null;
  readonly business_version: number | null;
  readonly node_count: number;
  readonly page_count: number;
  readonly html_count: number;
  readonly session_count: number;
  readonly task_count: number;
  readonly has_git: boolean;
  /** 不会随接入带走的共享设置条目（当前数据空间继续用自己的）。 */
  readonly skipped_shared_entries: readonly string[];
  /** 无法识别的条目（会随目录复制保留，但显式上报）。 */
  readonly unknown_entries: readonly string[];
}

export interface ImportLegacyMapInput {
  readonly dataRoot: string;
  readonly userId: string;
  readonly sourceDir: string;
  /** 目标地图显示名；缺省用旧图根标题（或目录名）。 */
  readonly name?: string;
}

export interface ImportLegacyMapResult {
  readonly map: MapSummary;
  readonly operation_id: string;
  readonly node_count: number;
  readonly source_dir: string;
}

interface ResolvedSource {
  readonly root: string;
  readonly mapDir: string | null;
  readonly candidates: LegacyImportCandidate[];
}

function assertAbsoluteDir(input: string): string {
  if (!path.isAbsolute(input)) {
    throw new MapScopeError("INVALID_REQUEST", "请提供数据目录的绝对路径", { sourceDir: input });
  }
  return path.resolve(input);
}

async function readMapLabel(mapDir: string): Promise<string> {
  try {
    const raw = (await fse.readJson(path.join(mapDir, "map.json"))) as { label?: unknown };
    if (typeof raw.label === "string" && raw.label.trim().length > 0) return raw.label.trim();
  } catch {
    // 清单详情在 preview 的版本校验里统一报；这里只取显示名。
  }
  return path.basename(mapDir);
}

async function resolveLegacySource(sourceDir: string): Promise<ResolvedSource> {
  const root = assertAbsoluteDir(sourceDir);
  let stat: import("node:fs").Stats;
  try {
    stat = await fse.stat(root);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new MapScopeError(
      "INVALID_REQUEST",
      code === "ENOENT" ? "数据目录不存在" : "数据目录无法读取",
      { sourceDir: root, code: code ?? null },
    );
  }
  if (!stat.isDirectory()) {
    throw new MapScopeError("INVALID_REQUEST", "数据目录不是文件夹", { sourceDir: root });
  }

  if (await fse.pathExists(path.join(root, "map.json"))) {
    return { root, mapDir: root, candidates: [] };
  }

  // 传入的是数据根：列出直接子目录里带 map.json 的候选（旧用户目录或 maps/ 下的地图）。
  const candidates: LegacyImportCandidate[] = [];
  const entries = await fse.readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith("_") || entry.name.startsWith(".")) continue;
    const dir = path.join(root, entry.name);
    if (await fse.pathExists(path.join(dir, "map.json"))) {
      candidates.push({ path: dir, name: await readMapLabel(dir) });
    }
  }
  return { root, mapDir: null, candidates };
}

async function countFilesByExt(dir: string, ext: string): Promise<number> {
  if (!(await fse.pathExists(dir))) return 0;
  let count = 0;
  const walk = async (current: string): Promise<void> => {
    const entries = await fse.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.name.endsWith(ext)) {
        count++;
      }
    }
  };
  await walk(dir);
  return count;
}

async function listEntries(dir: string): Promise<string[]> {
  try {
    return await fse.readdir(dir);
  } catch {
    return [];
  }
}

async function inspect(mapDir: string): Promise<Omit<LegacyImportPreview, "source_dir" | "candidates" | "requires_selection">> {
  let raw: unknown;
  try {
    raw = await fse.readJson(path.join(mapDir, "map.json"));
  } catch (err) {
    throw new MapScopeError("INVALID_REQUEST", "旧数据缺少可读的 map.json", {
      mapDir,
      code: (err as NodeJS.ErrnoException).code ?? null,
    });
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new MapScopeError("INVALID_REQUEST", "旧 map.json 不是对象", { mapDir });
  }
  const record = raw as Record<string, unknown>;
  const version = typeof record._version === "number" ? record._version : 1;
  if (!SUPPORTED_DATA_VERSIONS.includes(version as (typeof SUPPORTED_DATA_VERSIONS)[number])) {
    throw new MapScopeError(
      "INVALID_REQUEST",
      version > CURRENT_DATA_VERSION
        ? `旧数据版本 ${version} 高于当前应用支持的 ${CURRENT_DATA_VERSION}，请升级应用后再接入`
        : `不支持的业务数据版本 ${version}`,
      { version },
    );
  }

  const nodesDir = path.join(mapDir, "nodes");
  const entries = await listEntries(mapDir);
  const skippedShared = entries.filter((name) => SHARED_ENTRY_NAMES.has(name));
  const unknown = entries.filter(
    (name) => !SHARED_ENTRY_NAMES.has(name) && !KNOWN_MAP_ENTRIES.has(name),
  );

  const sessionCount =
    (await listEntries(path.join(mapDir, "sessions"))).length +
    (await listEntries(path.join(mapDir, "chat-sessions"))).length;
  const taskCount = (await listEntries(path.join(mapDir, "tasks"))).length;

  return {
    map_name: typeof record.label === "string" && record.label.trim().length > 0
      ? record.label.trim()
      : path.basename(mapDir),
    root_label: typeof record.label === "string" ? record.label : null,
    business_version: version,
    node_count: await countFilesByExt(nodesDir, "node.json"),
    page_count: await countFilesByExt(nodesDir, ".html"),
    html_count: await countFilesByExt(nodesDir, ".html"),
    session_count: sessionCount,
    task_count: taskCount,
    has_git: await fse.pathExists(path.join(mapDir, ".git")),
    skipped_shared_entries: skippedShared,
    unknown_entries: unknown,
  };
}

/** 只读预览：不创建目录、不写任何文件。 */
export async function previewLegacyImport(sourceDir: string): Promise<LegacyImportPreview> {
  const resolved = await resolveLegacySource(sourceDir);
  if (!resolved.mapDir) {
    return {
      source_dir: resolved.root,
      candidates: resolved.candidates,
      requires_selection: true,
      map_name: null,
      root_label: null,
      business_version: null,
      node_count: 0,
      page_count: 0,
      html_count: 0,
      session_count: 0,
      task_count: 0,
      has_git: false,
      skipped_shared_entries: [],
      unknown_entries: [],
    };
  }
  const details = await inspect(resolved.mapDir);
  return {
    source_dir: resolved.root,
    candidates: [],
    requires_selection: false,
    ...details,
  };
}

/** 复制源地图内容到暂存目录；共享设置条目跳过（不覆盖当前数据空间的配置）。 */
async function copySourceMap(sourceMapDir: string, destMapDir: string): Promise<void> {
  await fse.ensureDir(destMapDir);
  const entries = await fse.readdir(sourceMapDir, { withFileTypes: true });
  for (const entry of entries) {
    if (SHARED_ENTRY_NAMES.has(entry.name)) continue;
    await fse.copy(path.join(sourceMapDir, entry.name), path.join(destMapDir, entry.name), {
      dereference: false,
      errorOnExist: false,
      overwrite: true,
      preserveTimestamps: true,
    });
  }
}

async function sourceHasUsableGit(sourceMapDir: string): Promise<boolean> {
  if (!(await fse.pathExists(path.join(sourceMapDir, ".git")))) return false;
  try {
    return await new GitStateService(path.dirname(sourceMapDir)).isGitAvailable();
  } catch {
    return false;
  }
}

async function verifyStagedVersion(mapDir: string): Promise<void> {
  const raw = (await fse.readJson(path.join(mapDir, "map.json"))) as { _version?: unknown };
  if (raw._version !== CURRENT_DATA_VERSION) {
    throw new MapScopeError(
      "INVALID_REQUEST",
      `升级后业务数据版本不是 ${CURRENT_DATA_VERSION}（实际 ${String(raw._version)}）`,
      { version: typeof raw._version === "number" ? raw._version : null },
    );
  }
}

async function removeCatalogEntry(layout: ReturnType<typeof resolveLayout>, userId: string, mapId: string): Promise<void> {
  await updateCatalog(layout, userId, (catalog) => ({
    ...catalog,
    maps: catalog.maps.filter((m) => m.id !== mapId),
  }));
}

/**
 * 接入一张旧地图副本。返回新地图摘要与操作 ID。
 *
 * 流程：预留清单项 → 写操作记录 → 暂存复制 → 业务数据升版 → 整目录发布 →
 * 操作完成。任一步失败：删暂存 + 撤销清单登记，源目录保持不变。
 */
export async function importLegacyMap(input: ImportLegacyMapInput): Promise<ImportLegacyMapResult> {
  const { dataRoot, userId } = input;
  if (!isValidUserId(userId)) {
    throw new MapScopeError("INVALID_REQUEST", `非法 userId：${JSON.stringify(userId)}`, { userId });
  }
  const layout = resolveLayout(dataRoot);
  const store = await readCatalog(layout, userId);
  if (!store) {
    throw new MapScopeError("INVALID_REQUEST", "数据空间尚未建立多地图清单，请先完成升级", { userId });
  }

  const preview = await previewLegacyImport(input.sourceDir);
  if (preview.requires_selection || !preview.map_name) {
    throw new MapScopeError("INVALID_REQUEST", "传入的是数据根，请选择具体的地图目录后再接入", {
      sourceDir: preview.source_dir,
      candidateCount: preview.candidates.length,
    });
  }
  const sourceMapDir = path.resolve(preview.source_dir);
  const name = (input.name ?? preview.map_name).trim();
  if (name.length === 0) {
    throw new MapScopeError("INVALID_REQUEST", "地图名称不能为空");
  }

  const { store: reservedStore, entry } = await registerMap(layout, userId, {
    name,
    rootLabel: preview.root_label ?? name,
  });
  const space = reservedStore.space;
  const mapId = entry.id;
  const stagingRel = `_tmp-import-${mapId}`;
  const stagingAbs = path.join(space.spaceRoot, stagingRel);

  let operationId: string | null = null;
  try {
    const { operation } = await createOperation(space, {
      type: "directory-import",
      targetMapId: mapId,
      summary: `接入地图「${name}」`,
    });
    operationId = operation.operation_id;

    await fse.remove(stagingAbs);
    const stagedMapDir = path.join(stagingAbs, mapId);
    await copySourceMap(sourceMapDir, stagedMapDir);

    const gitOps = (await sourceHasUsableGit(sourceMapDir))
      ? new GitStateService(stagingAbs)
      : createNoopGitOps();
    const upgraded = await upgradeUserData(mapId, stagingAbs, gitOps);
    if (!upgraded.success) {
      throw new MapScopeError("INVALID_REQUEST", upgraded.error ?? "旧数据升级失败", { mapId });
    }
    await verifyStagedVersion(stagedMapDir);

    await commitPublish(space, {
      operationId,
      changes: [
        {
          kind: "create-dir",
          target: `maps/${mapId}`,
          // stagingAbs 是「maps 目录」形态（内含 <mapId>/），发布只搬地图子目录。
          stagedDir: `${stagingRel}/${mapId}`,
          requireAbsent: true,
        },
      ],
    });
    // 地图子目录已被 rename 发布，清掉空的 maps 形态暂存壳。
    await fse.remove(stagingAbs).catch(() => undefined);
    await finalizePublish(space, operationId, { summary: `接入地图「${name}」` });

    const latest = await readCatalog(layout, userId);
    const created = latest?.catalog.maps.find((m) => m.id === mapId);
    logInfo("legacy-import: 旧目录接入完成", {
      userId,
      mapId,
      sourceDir: sourceMapDir,
      nodeCount: preview.node_count,
      businessFromVersion: preview.business_version,
    });
    return {
      map: toMapSummary(created ?? entry, latest?.catalog ?? reservedStore.catalog),
      operation_id: operationId,
      node_count: preview.node_count,
      source_dir: sourceMapDir,
    };
  } catch (err) {
    await fse.remove(stagingAbs).catch(() => undefined);
    await removeCatalogEntry(layout, userId, mapId).catch((cleanupErr: unknown) => {
      logWarn("legacy-import: 撤销清单登记失败", {
        userId,
        mapId,
        err: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
      });
    });
    if (operationId) {
      await updateOperation(space, operationId, {
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
      }).catch(() => undefined);
    }
    throw err;
  }
}
