/**
 * knowledge-seed-service.ts — 内置依赖图的 **seed 初始化与升级**（D1）。
 *
 * ## 目录方案
 *
 * | 位置 | 性质 | 谁读 |
 * |---|---|---|
 * | `knowledge/`（随包发布） | **seed**：只读、不可修改 | 仅初始化时拷贝 |
 * | `data/{userId}/dependency-graph/` | **用户工作区**：可改 | **编辑器与 LLM 工具都读这里** |
 *
 * ## 初始化
 *
 * 用户目录为空 ⇒ 把 seed **全部拷贝**过去，并写 `_seed-manifest.json` 记录
 * "每个文件来自哪个 seed 版本、当时的 hash"。
 *
 * 必须在**启动时**（或工具被调用前）完成 —— 工具依赖它，
 * 懒到"打开编辑器才拷"会导致首次使用时查不到任何前置。
 *
 * ## 升级（本次只到"提示"，合并不做）
 *
 * 逐个文件比对：
 *   - 用户文件 **不存在** ⇒ 从 seed 拷贝（新增学科/新文件）
 *   - 用户文件 **未被修改过**（hash == manifest 记录的 seed hash）⇒ **静默更新**为新版
 *   - 用户文件 **已被修改** ⇒ **不动**，进 `modified` 列表让上层提示用户"是否合并"
 *
 * LLM 合并（把"用户修改"与"seed 变更"一起喂给模型）**留作后续**，
 * 见 plan/todo.md 的 P1 条目。
 */
import fse from "fs-extra";
import path from "node:path";
import { createHash } from "node:crypto";
import { logInfo, logWarn } from "./logger.js";

/** seed 来源记录：`_seed-manifest.json`。 */
export interface SeedManifest {
  /** manifest 结构版本（便于将来演进）。 */
  readonly version: 1;
  /** 初始化/上次同步时间。 */
  readonly synced_at: string;
  /** seed 来源目录（仅供诊断，不参与逻辑）。 */
  readonly seed_dir: string;
  /** 相对文件名（如 `mathematics/mathematics.yaml`）→ 该文件**拷贝时的内容 hash**。 */
  readonly files: Record<string, string>;
}

export const SEED_MANIFEST_FILENAME = "_seed-manifest.json";

/** 一次同步的结果。 */
export interface SeedSyncResult {
  /** 本次新拷贝的文件（首次初始化或 seed 新增）。 */
  readonly copied: string[];
  /** 未被用户改动、已静默更新到新版的文件。 */
  readonly updated: string[];
  /**
   * 用户改过、**未动**的文件（需要上层提示"是否合并"）。
   * 合并动作待实现（计划交给 LLM），见 plan/todo.md。
   */
  readonly modified: string[];
  /** 用户目录里存在、但 seed 里没有的文件（用户自建，永不触碰）。 */
  readonly userOwned: string[];
}

/** 文件内容 hash（sha256，十六进制，取前 16 位足够辨识）。 */
export function hashContent(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex").slice(0, 16);
}

/** 递归列出 seed 根下所有 `<subject>/<file>.yaml`（相对路径，POSIX 分隔，排序）。 */
export async function listSeedFiles(seedDir: string): Promise<string[]> {
  const out: string[] = [];
  let subjects: string[];
  try {
    subjects = await fse.readdir(seedDir);
  } catch {
    return out;
  }
  for (const subject of subjects) {
    if (subject.startsWith(".") || subject === SEED_MANIFEST_FILENAME) continue;
    const subPath = path.join(seedDir, subject);
    let stat;
    try {
      stat = await fse.stat(subPath);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    let entries: string[];
    try {
      entries = await fse.readdir(subPath);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (!/\.ya?ml$/i.test(name)) continue;
      out.push(`${subject}/${name}`);
    }
  }
  return out.sort();
}

async function readManifest(dir: string): Promise<SeedManifest | null> {
  try {
    const raw = await fse.readJSON(path.join(dir, SEED_MANIFEST_FILENAME));
    if (raw && typeof raw === "object" && raw.version === 1 && typeof raw.files === "object") {
      return raw as SeedManifest;
    }
    return null;
  } catch {
    return null;
  }
}

async function writeManifest(dir: string, seedDir: string, files: Record<string, string>): Promise<void> {
  const manifest: SeedManifest = {
    version: 1,
    synced_at: new Date().toISOString(),
    seed_dir: seedDir,
    files,
  };
  await fse.outputJSON(path.join(dir, SEED_MANIFEST_FILENAME), manifest, { spaces: 2 });
}

/**
 * 把 seed 同步到用户工作目录。
 *
 * 幂等：重复调用在"用户没改过"的情况下不会产生多余写盘。
 * seed 目录不存在 ⇒ 返回空结果（不抛错，让上层按"无内置数据"降级）。
 */
export async function syncSeedToUserDir(seedDir: string | null, userDir: string): Promise<SeedSyncResult> {
  const result = { copied: [] as string[], updated: [] as string[], modified: [] as string[], userOwned: [] as string[] };
  if (!seedDir) {
    logWarn("knowledge-seed: seed 目录不可用，跳过同步");
    return result;
  }
  const seedFiles = await listSeedFiles(seedDir);
  if (seedFiles.length === 0) return result;

  await fse.ensureDir(userDir);
  const manifest = await readManifest(userDir);
  const prevFiles = manifest?.files ?? {};
  const nextFiles: Record<string, string> = { ...prevFiles };

  for (const rel of seedFiles) {
    const seedPath = path.join(seedDir, rel);
    const userPath = path.join(userDir, rel);
    let seedContent: string;
    try {
      seedContent = await fse.readFile(seedPath, "utf8");
    } catch {
      continue;
    }
    const seedHash = hashContent(seedContent);
    const exists = await fse.pathExists(userPath);

    if (!exists) {
      await fse.outputFile(userPath, seedContent, "utf8");
      nextFiles[rel] = seedHash;
      result.copied.push(rel);
      continue;
    }
    let userContent: string;
    try {
      userContent = await fse.readFile(userPath, "utf8");
    } catch {
      continue;
    }
    const userHash = hashContent(userContent);
    // 用户没改过 = 当前内容仍等于**上次记录的 seed 版本**
    const untouched = prevFiles[rel] !== undefined && userHash === prevFiles[rel];
    if (untouched) {
      if (userHash !== seedHash) {
        // seed 更新了，且用户没动过 ⇒ 静默更新
        await fse.outputFile(userPath, seedContent, "utf8");
        result.updated.push(rel);
      }
      nextFiles[rel] = seedHash;
    } else {
      // 用户改过（或没有 manifest 记录）⇒ 不动，交给上层提示
      result.modified.push(rel);
      nextFiles[rel] = prevFiles[rel] ?? userHash;
    }
  }

  // 用户自建文件（在用户目录、但不在 seed 清单里）
  const seedSet = new Set(seedFiles);
  for (const rel of await listSeedFiles(userDir)) {
    if (!seedSet.has(rel) && !(rel in prevFiles)) result.userOwned.push(rel);
  }

  const changed =
    result.copied.length + result.updated.length + result.modified.length + result.userOwned.length > 0 ||
    manifest === null;
  if (changed || manifest === null) {
    await writeManifest(userDir, seedDir, nextFiles);
    logInfo("knowledge-seed: 已同步 seed 到用户目录", {
      copied: result.copied.length,
      updated: result.updated.length,
      modified: result.modified.length,
    });
  }
  return result;
}
