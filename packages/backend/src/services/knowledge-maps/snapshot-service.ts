/**
 * snapshot-service.ts — 图级 Git 快照与待补记录（I05.2）。
 *
 * 发布内容之后立刻尝试提交该图 Git：
 *   · 成功 → 操作记录 source/target_snapshot = recorded；
 *   · Git 不可用/提交失败 → 把本次变更涉及的文件内容捕获到 operations/ 下，记 pending；
 *   · Git 恢复后 flush：逐文件核对捕获摘要，只补记仍未变化的文件，绝不夹带捕获后的写入。
 */

import { createHash } from "node:crypto";
import fse from "fs-extra";
import path from "node:path";
import {
  MAP_ID_RE,
  PendingSnapshotSchema,
  type MapSnapshotState,
  type PendingSnapshot,
  type PendingSnapshotFile,
} from "@knowledge-world/shared";
import { atomicRename } from "../concurrency/atomic-rename.js";
import { GitStateService as GitService, type GitCommitInfo } from "../git-state-service.js";
import { logWarn } from "../logger.js";
import { MapScopeError } from "./errors.js";
import { readOperation, updateOperation } from "./operation-service.js";
import {
  resolveDataSpace,
  resolveLayout,
  listDataScopes,
  type DataSpacePaths,
} from "./paths.js";
import { digestOfFile } from "./publish-service.js";

/** 快照服务依赖的最小 Git 能力；GitStateService 结构满足。 */
export interface SnapshotGit {
  isGitAvailable(): Promise<boolean>;
  commitPathsIfAvailable(
    userId: string,
    message: string,
    paths: readonly string[],
  ): Promise<GitCommitInfo | null>;
  getHeadCommit(userId: string): Promise<GitCommitInfo>;
}

export interface RecordSnapshotInput {
  readonly mapId: string;
  readonly operationId: string;
  readonly message: string;
  /** 相对地图目录的路径（文件级）。 */
  readonly paths: readonly string[];
  readonly git?: SnapshotGit;
}

export interface SnapshotRecordResult {
  readonly state: MapSnapshotState;
  readonly pendingId: string | null;
}

export interface SnapshotFlushResult {
  readonly operationId: string;
  readonly mapId: string;
  readonly status: "recorded" | "superseded";
  readonly commit: string | null;
  readonly skipped: readonly { readonly path: string; readonly reason: string }[];
}

export interface SnapshotChangeResult {
  readonly source?: MapSnapshotState;
  readonly target?: MapSnapshotState;
}

/** 快照只关心变更路径与种类；不要求完整的发布内容（stagedDir/content）。 */
export interface SnapshotChange {
  readonly kind: "create-dir" | "create-file" | "replace-file" | "remove-file" | "remove-dir";
  readonly target: string;
}

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function nowIso(): string {
  return new Date().toISOString();
}

function recordedState(commit: string | null, updatedAt = nowIso()): MapSnapshotState {
  return { status: "recorded", commit, pending_id: null, updated_at: updatedAt };
}

function pendingState(pendingId: string, updatedAt = nowIso()): MapSnapshotState {
  return { status: "pending", commit: null, pending_id: pendingId, updated_at: updatedAt };
}

/** 归一化地图相对路径；拒绝绝对路径与 `..` 越界。 */
function normalizePaths(paths: readonly string[]): string[] {
  const out = new Set<string>();
  for (const raw of paths) {
    const normalized = raw.replace(/\\/g, "/").replace(/^\/+/, "");
    if (normalized.length === 0) continue;
    if (path.isAbsolute(raw) || normalized.split("/").includes("..")) {
      throw new MapScopeError("INVALID_REQUEST", `快照路径越界：${raw}`, { path: raw });
    }
    out.add(normalized);
  }
  return [...out];
}

function pendingIdOf(operationId: string, mapId: string): string {
  return `${operationId}.snapshot-${mapId}`;
}

async function writePendingAtomic(space: DataSpacePaths, record: PendingSnapshot): Promise<void> {
  await fse.ensureDir(space.operationsDir);
  const target = space.operationSnapshotPathOf(record.operation_id, record.map_id);
  const tmp = `${target}.tmp-${process.pid}-${Date.now().toString(36)}`;
  await fse.writeJson(tmp, PendingSnapshotSchema.parse(record), { spaces: 2 });
  try {
    await atomicRename(tmp, target);
  } catch (err) {
    await fse.remove(tmp).catch(() => undefined);
    throw err;
  }
}

async function readPending(
  space: DataSpacePaths,
  operationId: string,
  mapId: string,
): Promise<PendingSnapshot | null> {
  const file = space.operationSnapshotPathOf(operationId, mapId);
  try {
    const raw = await fse.readJson(file);
    const parsed = PendingSnapshotSchema.safeParse(raw);
    if (!parsed.success) {
      logWarn("snapshot-service: 待补记录不可解析", { operationId, mapId, file });
      return null;
    }
    return parsed.data;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** 列出某图所有仍待补的快照记录（创建时间正序，补记按此顺序）。 */
export async function listPendingSnapshots(
  space: DataSpacePaths,
  mapId: string,
): Promise<PendingSnapshot[]> {
  let entries: string[];
  try {
    entries = await fse.readdir(space.operationsDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const suffix = `.snapshot-${mapId}.json`;
  const records: PendingSnapshot[] = [];
  for (const name of entries) {
    if (!name.endsWith(suffix)) continue;
    const operationId = name.slice(0, -suffix.length);
    const record = await readPending(space, operationId, mapId).catch(() => null);
    if (record?.status === "pending") records.push(record);
  }
  records.sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0));
  return records;
}

/**
 * 记录一次发布后的图级快照。**不会把 Git 失败抛给发布调用方**：
 * 失败一律降级为 pending，保证内容发布本身已经成功。
 */
export async function recordOperationSnapshot(
  space: DataSpacePaths,
  input: RecordSnapshotInput,
): Promise<SnapshotRecordResult> {
  const paths = normalizePaths(input.paths);
  const updatedAt = nowIso();
  if (paths.length === 0) {
    return { state: recordedState(null, updatedAt), pendingId: null };
  }

  const git: SnapshotGit = input.git ?? new GitService(space.mapsDir);
  try {
    const commit = await git.commitPathsIfAvailable(input.mapId, input.message, paths);
    if (commit) {
      return { state: recordedState(commit.fullHash, updatedAt), pendingId: null };
    }
  } catch (err) {
    logWarn("snapshot-service: Git 提交失败，降级为待补", {
      mapId: input.mapId,
      operationId: input.operationId,
      err: err instanceof Error ? err.message : String(err),
    });
  }

  const pendingId = pendingIdOf(input.operationId, input.mapId);
  const dir = space.operationSnapshotDirOf(input.operationId, input.mapId);
  await fse.remove(dir);
  await fse.ensureDir(path.join(dir, "blobs"));
  const mapDir = space.mapDirOf(input.mapId);
  const files: PendingSnapshotFile[] = [];
  const skipped: { path: string; reason: string }[] = [];

  for (const [index, rel] of paths.entries()) {
    const abs = path.join(mapDir, rel);
    try {
      const content = await fse.readFile(abs);
      const blob = `blobs/${index}`;
      await fse.writeFile(path.join(dir, blob), content);
      files.push({ path: rel, sha256: sha256(content), captured_blob: blob, deleted: false });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        files.push({ path: rel, sha256: null, captured_blob: null, deleted: true });
      } else {
        skipped.push({ path: rel, reason: "capture-failed" });
        logWarn("snapshot-service: 捕获文件失败", {
          mapId: input.mapId,
          operationId: input.operationId,
          path: rel,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  let parentCommit: string | null = null;
  try {
    parentCommit = (await git.getHeadCommit(input.mapId)).fullHash;
  } catch {
    parentCommit = null;
  }

  const record = PendingSnapshotSchema.parse({
    version: 1,
    operation_id: input.operationId,
    map_id: input.mapId,
    message: input.message,
    parent_commit: parentCommit,
    files,
    skipped,
    status: "pending",
    commit: null,
    created_at: updatedAt,
    updated_at: updatedAt,
  });
  await writePendingAtomic(space, record);
  return { state: pendingState(pendingId, updatedAt), pendingId };
}

/** 从发布变更清单里解析出 `maps/<mapId>/<rel>`。 */
function parseMapPath(target: string): { mapId: string; rel: string } | null {
  const match = /^maps\/(map-[a-z0-9-]+)(?:\/(.*))?$/.exec(target.replace(/\\/g, "/"));
  if (!match) return null;
  const mapId = match[1] as string;
  if (!MAP_ID_RE.test(mapId)) return null;
  return { mapId, rel: match[2] ?? "" };
}

async function walkFiles(root: string, rel: string): Promise<string[]> {
  const abs = path.join(root, rel);
  const out: string[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries;
    try {
      entries = await fse.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name.startsWith(".kw-")) continue;
      const nextRel = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
      const nextAbs = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(nextAbs, nextRel);
      else if (entry.isFile()) out.push(nextRel);
    }
  };
  await walk(abs, "");
  return out;
}

/**
 * 按发布变更清单记录源/目标快照状态。
 * 只处理文件级改动；目录创建会展开为当前文件列表，目录删除无法回溯，交给功能层显式给文件清单。
 */
export async function recordOperationSnapshotsForChanges(
  space: DataSpacePaths,
  operationId: string,
  changes: readonly SnapshotChange[],
  git?: SnapshotGit,
): Promise<SnapshotChangeResult> {
  const operation = await readOperation(space, operationId);
  if (!operation) {
    throw new MapScopeError("OPERATION_NOT_FOUND", `操作记录不存在：${operationId}`, {
      operationId,
    });
  }

  const grouped = new Map<string, Set<string>>();
  const add = (mapId: string, rel: string): void => {
    const set = grouped.get(mapId) ?? new Set<string>();
    set.add(rel);
    grouped.set(mapId, set);
  };

  for (const change of changes) {
    const parsed = parseMapPath(change.target);
    if (!parsed) continue;
    if (change.kind === "create-file" || change.kind === "replace-file" || change.kind === "remove-file") {
      add(parsed.mapId, parsed.rel);
      continue;
    }
    if (change.kind === "create-dir") {
      const files = await walkFiles(space.mapDirOf(parsed.mapId), parsed.rel);
      for (const file of files) {
        add(parsed.mapId, parsed.rel.length === 0 ? file : `${parsed.rel}/${file}`);
      }
    }
    if (change.kind === "remove-dir") {
      // 目录已不存在：把目录路径本身记为“删除”，Git add -A -- <dir> 会提交整棵删除。
      add(parsed.mapId, parsed.rel);
    }
  }

  const result: { source?: MapSnapshotState; target?: MapSnapshotState } = {};
  for (const [mapId, paths] of grouped) {
    const isSource = operation.source_map_id === mapId;
    const isTarget = operation.target_map_id === mapId;
    if (!isSource && !isTarget) continue;
    const snapshot = await recordOperationSnapshot(space, {
      mapId,
      operationId,
      message: operation.summary ?? `${operation.type} ${operationId}`,
      paths: [...paths],
      ...(git === undefined ? {} : { git }),
    });
    if (operation.source_map_id === mapId) result.source = snapshot.state;
    if (operation.target_map_id === mapId) result.target = snapshot.state;
    const patch: {
      source_snapshot?: MapSnapshotState;
      target_snapshot?: MapSnapshotState;
    } = {};
    if (operation.source_map_id === mapId) patch.source_snapshot = snapshot.state;
    if (operation.target_map_id === mapId) patch.target_snapshot = snapshot.state;
    if (Object.keys(patch).length > 0) {
      await updateOperation(space, operationId, patch);
    }
  }
  return result;
}

/**
 * 补记成功后把「已记录」状态回写到操作记录。
 *
 * 操作记录里的 `source_snapshot` / `target_snapshot` 是用户看到的图级快照状态；
 * 补记完成后若不同步，记录会永远停在 pending（且 pending_id 指向已 recorded 的记录）。
 * 回写失败只记录：快照本身已经进 Git，不能因为它反过来让补记失败。
 */
async function syncOperationSnapshotState(
  space: DataSpacePaths,
  record: PendingSnapshot,
  state: MapSnapshotState,
): Promise<void> {
  try {
    const operation = await readOperation(space, record.operation_id);
    if (!operation) return;
    const patch: {
      source_snapshot?: MapSnapshotState;
      target_snapshot?: MapSnapshotState;
    } = {};
    if (operation.source_map_id === record.map_id) patch.source_snapshot = state;
    if (operation.target_map_id === record.map_id) patch.target_snapshot = state;
    if (Object.keys(patch).length === 0) return;
    await updateOperation(space, record.operation_id, patch);
  } catch (err) {
    logWarn("snapshot-service: 回写操作快照状态失败", {
      operationId: record.operation_id,
      mapId: record.map_id,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * 补记某图的待补快照。逐文件核对捕获摘要：一致才进提交，变化/重建/删除一律 skipped。
 * Git 仍不可用时原样保留 pending。
 */
export async function flushPendingSnapshots(
  space: DataSpacePaths,
  mapId: string,
  git: SnapshotGit = new GitService(space.mapsDir),
): Promise<SnapshotFlushResult[]> {
  if (!(await git.isGitAvailable())) return [];

  const records = await listPendingSnapshots(space, mapId);
  const results: SnapshotFlushResult[] = [];
  const mapDir = space.mapDirOf(mapId);

  for (const record of records) {
    const include: string[] = [];
    const skipped: { path: string; reason: string }[] = [...record.skipped];

    for (const file of record.files) {
      const current = await digestOfFile(path.join(mapDir, file.path));
      if (file.deleted) {
        if (current === null) include.push(file.path);
        else skipped.push({ path: file.path, reason: "file-recreated-after-capture" });
      } else if (current !== null && current === file.sha256) {
        include.push(file.path);
      } else {
        skipped.push({ path: file.path, reason: "changed-after-capture" });
      }
    }

    const updatedAt = nowIso();
    if (include.length === 0) {
      const updated = PendingSnapshotSchema.parse({
        ...record,
        status: "superseded",
        skipped,
        updated_at: updatedAt,
      });
      await writePendingAtomic(space, updated);
      await fse.remove(space.operationSnapshotDirOf(record.operation_id, mapId)).catch(() => undefined);
      await syncOperationSnapshotState(space, record, {
        status: "unavailable",
        commit: null,
        pending_id: null,
        updated_at: updatedAt,
      });
      results.push({
        operationId: record.operation_id,
        mapId,
        status: "superseded",
        commit: null,
        skipped,
      });
      continue;
    }

    let commit: GitCommitInfo | null = null;
    try {
      commit = await git.commitPathsIfAvailable(mapId, record.message, include);
    } catch (err) {
      logWarn("snapshot-service: 补记提交失败，保持 pending", {
        mapId,
        operationId: record.operation_id,
        err: err instanceof Error ? err.message : String(err),
      });
    }
    if (!commit) continue;

    const updated = PendingSnapshotSchema.parse({
      ...record,
      status: "recorded",
      commit: commit.fullHash,
      skipped,
      updated_at: updatedAt,
    });
    await writePendingAtomic(space, updated);
    await fse.remove(space.operationSnapshotDirOf(record.operation_id, mapId)).catch(() => undefined);
    await syncOperationSnapshotState(space, record, recordedState(commit.fullHash, updatedAt));
    results.push({
      operationId: record.operation_id,
      mapId,
      status: "recorded",
      commit: commit.fullHash,
      skipped,
    });
  }

  return results;
}

/** 启动/诊断：补记数据根下所有 V1 地图的 pending 快照。单图失败不影响其他图。 */
export async function flushAllPendingSnapshots(dataRoot: string): Promise<SnapshotFlushResult[]> {
  const layout = resolveLayout(dataRoot);
  const scopes = await listDataScopes(dataRoot);
  const results: SnapshotFlushResult[] = [];
  const seen = new Set<string>();
  for (const scope of scopes) {
    if (scope.layout !== "v1" || scope.mapId === null) continue;
    const key = `${scope.userId}::${scope.mapId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const space = resolveDataSpace(layout, scope.userId);
    try {
      const flushed = await flushPendingSnapshots(space, scope.mapId);
      results.push(...flushed);
    } catch (err) {
      logWarn("snapshot-service: 补记失败（跳过该图）", {
        userId: scope.userId,
        mapId: scope.mapId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return results;
}
