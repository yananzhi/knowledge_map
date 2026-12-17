import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * e2e-data-paths.ts — 解析某个用户当前生效的数据目录。
 *
 * 背景（2026-10-18 后的多地图改造）：后端数据已从旧布局 `data/<user>/`
 * 迁移到 V1 布局 `data/_knowledge-maps/<user>/maps/<mapId>/`。e2e 里直接
 * 读写 `learning-plan.json` / `nodes/...` 的用例如果还拼旧路径，就会与后端
 * 读写的位置错开（表现为计划 404、页面文件写了但节点看不到页）。
 *
 * 旧布局仍然保留（兼容回退），所以这里按"有清单就取兼容图目录，否则取旧目录"
 * 解析，两种布局下都能工作。
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** backend 的 cwd 是 packages/backend，DATA_DIR 默认 `./data`。 */
export const BACKEND_DATA_ROOT = path.resolve(__dirname, "../../backend/data");

interface CatalogFile {
  compat_map_id?: string | null;
  maps?: Array<{ id?: string }>;
}

/** 返回该用户当前生效的地图目录（V1 兼容图目录或旧布局用户目录）。 */
export function resolveUserDataDir(userId: string): string {
  const spaceDir = path.join(BACKEND_DATA_ROOT, "_knowledge-maps", userId);
  const catalogPath = path.join(spaceDir, "catalog.json");
  if (fs.existsSync(catalogPath)) {
    try {
      const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf-8")) as CatalogFile;
      const mapId = catalog.compat_map_id ?? catalog.maps?.[0]?.id;
      if (mapId) return path.join(spaceDir, "maps", mapId);
    } catch {
      // 清单不可读时退回旧布局，让用例报出真实失败而不是路径异常。
    }
  }
  return path.join(BACKEND_DATA_ROOT, userId);
}
