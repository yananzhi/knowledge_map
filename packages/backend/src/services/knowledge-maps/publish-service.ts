/**
 * publish-service.ts — 可恢复的文件集合发布（单图 / 双图 / 整目录）。
 *
 * 协议（I03.2 + §6.1）：
 *
 *   候选变更 → 校验前置摘要 → 写暂存 + 恢复记录 → **持久化发布决定**
 *                                                      ├─ 决定前中断 → 回滚：删暂存，操作 cancelled
 *                                                      └─ 决定后中断 → 续做：按日志补完，操作 completed
 *
 * 关键性质：
 *   · 发布决定（operation.status = committing）**先写盘**，任何后续崩溃都能在重启时
 *     判断"该回滚还是该续做"，因此不存在"两边都找不到内容"的可见状态。
 *   · 每个变更在应用后写入 journal；续做时跳过已应用的变更（幂等）。
 *   · 单文件用同卷 tmp → 原子 rename（复用 atomicRename）；目录用整目录 rename 发布。
 *   · 前置摘要（sha256）在进入发布前校验：预览时看到的状态若已变化，返回 OPERATION_CONFLICT，
 *     调用方要求用户重新预览。
 *
 * 本服务**不**决定业务政策（哪些文件该带、哪些记录随迁），只接收明确的文件变更清单。
 */

import { createHash } from "node:crypto";
import fse from "fs-extra";
import path from "node:path";
import { atomicRename } from "../concurrency/atomic-rename.js";
import { logWarn } from "../logger.js";
import { MapScopeError } from "./errors.js";
import { readOperation, updateOperation } from "./operation-service.js";
import { isPathInside, type DataSpacePaths } from "./paths.js";

/** 单个变更：目标路径与前置状态都以**数据空间根目录**为基准的相对路径表达。 */
export type PublishChange =
  | {
      readonly kind: "create-dir";
      /** 目标相对路径（发布后存在）。 */
      readonly target: string;
      /** 暂存区内已就绪的目录相对路径（发布前存在）。 */
      readonly stagedDir: string;
      /** 目标必须不存在（防止覆盖别的图/对象）。 */
      readonly requireAbsent?: boolean;
    }
  | {
      readonly kind: "create-file";
      readonly target: string;
      readonly content: string | Buffer;
      readonly requireAbsent?: boolean;
    }
  | {
      readonly kind: "replace-file";
      readonly target: string;
      readonly content: string | Buffer;
      /** 现有文件的 sha256（校验预览后未变化）。 */
      readonly expectedDigest?: string | null;
    }
  | {
      readonly kind: "remove-file";
      readonly target: string;
      readonly expectedDigest?: string | null;
    }
  | {
      readonly kind: "remove-dir";
      readonly target: string;
    };

interface JournalEntry {
  readonly id: string;
  readonly kind: PublishChange["kind"];
  readonly target: string;
  readonly stagedDir?: string;
  readonly expectedDigest?: string | null;
  readonly requireAbsent?: boolean;
  /** 内容在暂存区的相对路径（create/replace）。 */
  readonly stagedFile?: string;
  /** 前置校验失败的具体原因，便于诊断。 */
  readonly digest?: string | null;
}

interface JournalFile {
  readonly version: 1;
  readonly spaceRoot: string;
  readonly entries: JournalEntry[];
  /** 已应用的 entry id（续做时跳过）。 */
  readonly appliedIds: string[];
}

const JOURNAL_FILE = "journal.json";

function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export async function digestOfFile(filePath: string): Promise<string | null> {
  try {
    const buf = await fse.readFile(filePath);
    return sha256(buf);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function stagingDirOf(space: DataSpacePaths, operationId: string): string {
  return path.join(space.operationsDir, `${operationId}.staging`);
}

function resolveInSpace(space: DataSpacePaths, rel: string): string {
  const abs = path.resolve(space.spaceRoot, rel);
  if (!isPathInside(space.spaceRoot, abs)) {
    throw new MapScopeError("INVALID_REQUEST", `发布路径越界：${rel}`, { rel });
  }
  return abs;
}

async function readJournal(space: DataSpacePaths, operationId: string): Promise<JournalFile | null> {
  const file = path.join(stagingDirOf(space, operationId), JOURNAL_FILE);
  try {
    return (await fse.readJson(file)) as JournalFile;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

async function writeJournal(
  space: DataSpacePaths,
  operationId: string,
  journal: JournalFile,
): Promise<void> {
  const dir = stagingDirOf(space, operationId);
  await fse.ensureDir(dir);
  const tmp = path.join(dir, `${JOURNAL_FILE}.tmp-${process.pid}-${Date.now().toString(36)}`);
  await fse.writeJson(tmp, journal, { spaces: 2 });
  await atomicRename(tmp, path.join(dir, JOURNAL_FILE));
}

/**
 * 应用单个变更（幂等）。失败抛出原始错误，调用方据此保留 committing 状态以便重启续做。
 */
async function applyEntry(
  space: DataSpacePaths,
  operationId: string,
  entry: JournalEntry,
): Promise<void> {
  const targetAbs = resolveInSpace(space, entry.target);

  switch (entry.kind) {
    case "create-dir": {
      if (!entry.stagedDir) throw new Error(`create-dir 缺 stagedDir: ${entry.target}`);
      const stagedAbs = path.join(stagingDirOf(space, operationId), entry.stagedDir);
      const targetExists = await fse.pathExists(targetAbs);
      const stagedExists = await fse.pathExists(stagedAbs);
      if (targetExists && !stagedExists) {
        // 幂等续做：上次已 rename 但 journal 未落盘（崩溃窗口）→ 视为已应用。
        // 暂存目录是操作私有的（operations/{op}.staging），不存在别人替我们搬走的情况。
        return;
      }
      if (targetExists) {
        if (entry.requireAbsent !== false) {
          throw new MapScopeError("OPERATION_CONFLICT", `目标目录已存在：${entry.target}`, {
            target: entry.target,
          });
        }
        // 幂等续做：目标已由本操作发布过 → 删除暂存，视为已应用。
        await fse.remove(stagedAbs).catch(() => undefined);
        return;
      }
      if (!stagedExists) {
        throw new MapScopeError("OPERATION_CONFLICT", `暂存目录已丢失：${entry.stagedDir}`, {
          stagedDir: entry.stagedDir,
        });
      }
      await fse.ensureDir(path.dirname(targetAbs));
      await atomicRename(stagedAbs, targetAbs);
      return;
    }
    case "create-file":
    case "replace-file": {
      const stagedAbs = entry.stagedFile
        ? path.join(stagingDirOf(space, operationId), entry.stagedFile)
        : null;
      const exists = await fse.pathExists(targetAbs);

      if (entry.kind === "create-file" && exists) {
        // 幂等续做：暂存已被搬走（上次已 rename 但 journal 未落盘）→ 视为已应用。
        if (stagedAbs && !(await fse.pathExists(stagedAbs))) return;
        if (entry.requireAbsent !== false) {
          throw new MapScopeError("OPERATION_CONFLICT", `目标文件已存在：${entry.target}`, {
            target: entry.target,
          });
        }
        return;
      }
      if (entry.kind === "replace-file") {
        if (stagedAbs && !(await fse.pathExists(stagedAbs)) && exists) {
          // 续做：上次已替换。校验内容一致即视为已应用。
          if (entry.digest && (await digestOfFile(targetAbs)) !== entry.digest) {
            throw new MapScopeError("OPERATION_CONFLICT", `目标已被其它操作修改：${entry.target}`, {
              target: entry.target,
            });
          }
          return;
        }
        if (entry.expectedDigest) {
          const current = await digestOfFile(targetAbs);
          if (current !== null && current !== entry.expectedDigest) {
            throw new MapScopeError("OPERATION_CONFLICT", `文件在预览后已变化：${entry.target}`, {
              target: entry.target,
            });
          }
        }
      }
      if (!stagedAbs) throw new Error(`缺少暂存文件：${entry.target}`);
      await fse.ensureDir(path.dirname(targetAbs));
      await atomicRename(stagedAbs, targetAbs);
      return;
    }
    case "remove-file": {
      const exists = await fse.pathExists(targetAbs);
      if (!exists) return;
      if (entry.expectedDigest) {
        const current = await digestOfFile(targetAbs);
        if (current !== entry.expectedDigest) {
          throw new MapScopeError("OPERATION_CONFLICT", `文件在预览后已变化：${entry.target}`, {
            target: entry.target,
          });
        }
      }
      await fse.remove(targetAbs);
      return;
    }
    case "remove-dir": {
      await fse.remove(targetAbs);
      return;
    }
    default: {
      const exhaustive: never = entry.kind;
      throw new Error(`unhandled change kind: ${String(exhaustive)}`);
    }
  }
}

async function applyAll(
  space: DataSpacePaths,
  operationId: string,
  journal: JournalFile,
): Promise<void> {
  const applied = new Set(journal.appliedIds);
  for (const entry of journal.entries) {
    if (applied.has(entry.id)) continue;
    await applyEntry(space, operationId, entry);
    applied.add(entry.id);
    await writeJournal(space, operationId, {
      ...journal,
      appliedIds: [...applied],
    });
  }
}

export interface PublishBundleInput {
  readonly operationId: string;
  readonly changes: readonly PublishChange[];
}

/**
 * 把一组变更写入暂存并持久化发布决定，然后应用。
 *
 * 返回时：`committing` 表示决定已落盘但应用失败（调用方保留恢复入口），
 * `completed` 表示全部应用成功。**不**在这里把状态改成 completed——
 * 那一步由 `finalizePublish` 在核对结果后进行（F07/F08 语义）。
 */
export async function commitPublish(
  space: DataSpacePaths,
  input: PublishBundleInput,
): Promise<{ status: "committing" | "completed"; operationId: string }> {
  const { operationId, changes } = input;
  const operation = await readOperation(space, operationId);
  if (!operation) {
    throw new MapScopeError("OPERATION_NOT_FOUND", `操作记录不存在：${operationId}`, { operationId });
  }
  if (operation.status === "completed") {
    return { status: "completed", operationId };
  }
  if (operation.status === "cancelled" || operation.status === "failed") {
    throw new MapScopeError("OPERATION_CONFLICT", `操作已结束（${operation.status}）`, { operationId });
  }

  const stagingDir = stagingDirOf(space, operationId);

  // 已存在 journal = 上次已进入发布阶段 → 直接续做，不重建（重建会覆盖已应用的暂存）。
  const existingJournal = await readJournal(space, operationId);
  if (existingJournal) {
    await applyAll(space, operationId, existingJournal);
    return { status: "completed", operationId };
  }

  // 1) 暂存
  await fse.remove(stagingDir);
  await fse.ensureDir(stagingDir);
  const entries: JournalEntry[] = [];
  for (const [index, change] of changes.entries()) {
    const id = `c${index + 1}`;
    if (change.kind === "create-dir") {
      const stagedAbs = path.join(stagingDir, `dir-${id}`);
      const srcAbs = resolveInSpace(space, change.stagedDir);
      if (!(await fse.pathExists(srcAbs))) {
        throw new MapScopeError("INVALID_REQUEST", `暂存源目录不存在：${change.stagedDir}`, {
          stagedDir: change.stagedDir,
        });
      }
      await fse.move(srcAbs, stagedAbs, { overwrite: true });
      entries.push({
        id,
        kind: change.kind,
        target: change.target,
        stagedDir: `dir-${id}`,
        requireAbsent: change.requireAbsent,
      });
      continue;
    }
    if (change.kind === "create-file" || change.kind === "replace-file") {
      const stagedName = `file-${id}`;
      await fse.writeFile(path.join(stagingDir, stagedName), change.content);
      entries.push({
        id,
        kind: change.kind,
        target: change.target,
        stagedFile: stagedName,
        expectedDigest: change.kind === "replace-file" ? change.expectedDigest ?? null : null,
        requireAbsent: change.kind === "create-file" ? change.requireAbsent : undefined,
        digest: sha256(change.content),
      });
      continue;
    }
    entries.push({
      id,
      kind: change.kind,
      target: change.target,
      expectedDigest: change.kind === "remove-file" ? change.expectedDigest ?? null : null,
    });
  }

  const journal: JournalFile = {
    version: 1,
    spaceRoot: space.spaceRoot,
    entries,
    appliedIds: [],
  };
  await writeJournal(space, operationId, journal);

  // 2) 持久化发布决定（决定前崩溃 → 操作仍是 prepared，重启时可回滚）
  await updateOperation(space, operationId, { status: "committing" });

  // 3) 应用
  await applyAll(space, operationId, journal);
  return { status: "completed", operationId };
}

/** 应用完成后核对并标记 completed；可选写入双方 Git 提交与摘要。 */
export async function finalizePublish(
  space: DataSpacePaths,
  operationId: string,
  result: {
    readonly summary?: string | null;
    readonly sourceCommit?: string | null;
    readonly targetCommit?: string | null;
    readonly objects?: readonly {
      readonly source_id: string;
      readonly target_id: string;
      /** 页面文件名映射；缺省按空映射处理（旧调用方只传 id）。 */
      readonly pages?: Readonly<Record<string, string>>;
      /** 跨图撤销用的源父节点（F07/F08）。 */
      readonly source_parent_id?: string | null;
      readonly source_parent_index?: number;
    }[];
  } = {},
): Promise<void> {
  await updateOperation(space, operationId, {
    status: "completed",
    summary: result.summary ?? null,
    source_commit: result.sourceCommit ?? null,
    target_commit: result.targetCommit ?? null,
    objects: (result.objects ?? []).map((o) => ({
      source_id: o.source_id,
      target_id: o.target_id,
      pages: { ...(o.pages ?? {}) },
      ...(o.source_parent_id !== undefined ? { source_parent_id: o.source_parent_id } : {}),
      ...(o.source_parent_index !== undefined ? { source_parent_index: o.source_parent_index } : {}),
    })),
    error: null,
  });
  await fse.remove(stagingDirOf(space, operationId)).catch(() => undefined);
}

/** 发布前回滚：删除暂存并标记 cancelled。**不触碰**目标（决定尚未落盘，目标未被改）。 */
export async function cancelPublish(
  space: DataSpacePaths,
  operationId: string,
  reason: string,
): Promise<void> {
  await fse.remove(stagingDirOf(space, operationId)).catch(() => undefined);
  const op = await readOperation(space, operationId);
  if (!op) return;
  if (op.status === "completed") {
    // 已发布完成的操作不能"取消"（撤销走反向操作）。
    throw new MapScopeError("OPERATION_CONFLICT", "已完成的操作不能取消", { operationId });
  }
  await updateOperation(space, operationId, { status: "cancelled", error: reason });
  await fse.remove(path.join(space.operationsDir, `${operationId}.transfer`)).catch(() => undefined);
}

export type RecoveryAction = "rolled-back" | "resumed" | "nothing";

/**
 * 重启恢复：对一个未终态的操作决定「回滚」还是「续做」。
 *
 *   prepared   → 回滚（决定未落盘，目标未被本操作修改；删除暂存）
 *   committing → 续做（决定已落盘，按 journal 补齐剩余变更）
 */
export async function recoverOperation(
  space: DataSpacePaths,
  operationId: string,
): Promise<RecoveryAction> {
  const operation = await readOperation(space, operationId);
  if (!operation) return "nothing";

  if (operation.status === "prepared") {
    await cancelPublish(space, operationId, "发布决定前中断，已回滚");
    return "rolled-back";
  }

  if (operation.status === "committing") {
    const journal = await readJournal(space, operationId);
    if (!journal) {
      // 决定已落盘但暂存丢失：无法续做，标记失败并保留操作记录供人工核对。
      logWarn("publish-service: committing 操作缺少 journal，标记失败", { operationId });
      await updateOperation(space, operationId, {
        status: "failed",
        error: "发布决定已记录但暂存丢失，需人工核对两图状态",
      });
      return "nothing";
    }
    try {
      await applyAll(space, operationId, journal);
      await updateOperation(space, operationId, { status: "committing" });
      return "resumed";
    } catch (err) {
      logWarn("publish-service: 续做失败，保留 committing 状态", {
        operationId,
        err: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  return "nothing";
}
