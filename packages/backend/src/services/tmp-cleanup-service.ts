import fse from "fs-extra";
import path from "node:path";
import { KNOWLEDGE_MAPS_DIR } from "@knowledge-world/shared";
import { logWarn, logError, logInfo } from "./logger.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Default maximum age for temporary files: 24 hours in milliseconds */
export const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 86_400_000

/** Default interval between periodic cleanup runs: 1 hour in milliseconds */
export const CLEANUP_INTERVAL_MS = 60 * 60 * 1000; // 3_600_000

interface TmpDirRef {
  /** 日志用标识：旧布局 = userId；新布局 = userId/mapId。 */
  readonly label: string;
  readonly tmpDir: string;
}

/**
 * 枚举需要清理的 `_tmp/` 目录。
 *
 * 两种布局并存：
 *   · 旧布局 `<dataRoot>/<userId>/_tmp`；
 *   · 新布局 `<dataRoot>/_knowledge-maps/<userId>/maps/<mapId>/_tmp`。
 *
 * 以 `_` 开头的根目录（`_knowledge-maps`、`_knowledge-maps.staging-*`、
 * `_knowledge-maps.migrations`）不按旧用户目录处理，避免误删暂存/记录。
 */
async function collectTmpDirs(dataDir: string): Promise<TmpDirRef[]> {
  const refs: TmpDirRef[] = [];

  const layoutRoot = path.join(dataDir, KNOWLEDGE_MAPS_DIR);
  try {
    const users = await fse.readdir(layoutRoot, { withFileTypes: true });
    for (const user of users) {
      if (!user.isDirectory()) continue;
      const mapsDir = path.join(layoutRoot, user.name, "maps");
      let maps: fse.Dirent[];
      try {
        maps = await fse.readdir(mapsDir, { withFileTypes: true });
      } catch {
        continue; // 该数据空间还没有地图目录
      }
      for (const map of maps) {
        if (!map.isDirectory()) continue;
        refs.push({
          label: `${user.name}/${map.name}`,
          tmpDir: path.join(mapsDir, map.name, "_tmp"),
        });
      }
    }
  } catch {
    // 尚未迁移到新布局
  }

  let entries: fse.Dirent[];
  try {
    entries = await fse.readdir(dataDir, { withFileTypes: true });
  } catch (err) {
    logWarn("tmp-cleanup: cannot read dataDir", {
      dataDir,
      err: err instanceof Error ? err.message : String(err),
    });
    return refs;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith("_")) continue;
    refs.push({ label: entry.name, tmpDir: path.join(dataDir, entry.name, "_tmp") });
  }
  return refs;
}

// ---------------------------------------------------------------------------
// cleanupOldTmpFiles
// ---------------------------------------------------------------------------

/**
 * Scan all user/map `_tmp/` directories under `dataDir` and delete files
 * older than `maxAgeMs`. Returns the total number of files deleted.
 *
 * Safety: only deletes *files* inside `_tmp/` — never touches directories
 * or anything outside `_tmp/`.
 */
export async function cleanupOldTmpFiles(
  dataDir: string,
  maxAgeMs: number = DEFAULT_MAX_AGE_MS,
): Promise<number> {
  const now = Date.now();
  let deletedCount = 0;

  const tmpDirs = await collectTmpDirs(dataDir);
  for (const { label, tmpDir } of tmpDirs) {
    if (!(await fse.pathExists(tmpDir))) continue;

    let tmpEntries: fse.Dirent[];
    try {
      tmpEntries = await fse.readdir(tmpDir, { withFileTypes: true });
    } catch (err) {
      logWarn("tmp-cleanup: cannot read _tmp directory", {
        scope: label,
        tmpDir,
        err: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    for (const tmpEntry of tmpEntries) {
      const filePath = path.join(tmpDir, tmpEntry.name);

      // Only delete files, not subdirectories
      if (!tmpEntry.isFile()) continue;

      try {
        const stat = await fse.stat(filePath);
        const fileAge = now - stat.mtimeMs;

        if (fileAge > maxAgeMs) {
          await fse.unlink(filePath);
          deletedCount++;
        }
      } catch (err) {
        logWarn("tmp-cleanup: cannot delete file", {
          scope: label,
          file: tmpEntry.name,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  if (deletedCount > 0) {
    logInfo("tmp-cleanup: deleted old temporary files", { deletedCount });
  }

  return deletedCount;
}

// ---------------------------------------------------------------------------
// startPeriodicCleanup
// ---------------------------------------------------------------------------

/** Handle returned by `startPeriodicCleanup` so the caller can stop it. */
export interface CleanupHandle {
  /** Stop the periodic cleanup timer. */
  stop(): void;
}

/**
 * Start periodic cleanup of `_tmp/` directories.
 * Runs once immediately, then every `intervalMs` milliseconds.
 * Returns a handle that can be used to stop the periodic timer.
 */
export function startPeriodicCleanup(
  dataDir: string,
  intervalMs: number = CLEANUP_INTERVAL_MS,
  maxAgeMs: number = DEFAULT_MAX_AGE_MS,
): CleanupHandle {
  // Run once immediately (fire-and-forget, don't block startup)
  cleanupOldTmpFiles(dataDir, maxAgeMs).catch((err) => {
    logError("tmp-cleanup: initial cleanup failed", {
      err: err instanceof Error ? err.message : String(err),
    });
  });

  const timer = setInterval(() => {
    cleanupOldTmpFiles(dataDir, maxAgeMs).catch((err) => {
      logError("tmp-cleanup: periodic cleanup failed", {
        err: err instanceof Error ? err.message : String(err),
      });
    });
  }, intervalMs);

  // Prevent the timer from keeping the process alive
  if (timer.unref) {
    timer.unref();
  }

  return {
    stop() {
      clearInterval(timer);
    },
  };
}
