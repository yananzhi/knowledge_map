/**
 * primary-backfill.ts — 存量节点 `primary_html_file` 的**唯一回填入口**（有 fs 的那一半）。
 *
 * 背景（plan/tmp/2026-09-19-primary-binding-field-design.md §5 ②）：
 * 纯/文件级 migrator 无法算"派生主文件"（那要读磁盘），所以 V13→V14 的 migrator 只能 no-op；
 * 真正的回填必须在**节点写盘之后**由本模块完成，调用点有两处：
 *   1. `data-migrators.upgradeUserData()` —— 存量升级（迁移即冻结现状）；
 *   2. `share-service.forkSubtree()` —— 旧包导入（包内 node.json 无该字段）。
 *
 * 语义（幂等）：
 *   · 只在 `primary_html_file == null` **且磁盘上确实有 html** 时回填
 *     ⇒ 已绑定节点永不重算（即使磁盘后来多了文件）；
 *   · 回填值 = `pickPrimaryHtmlFile(磁盘顶层 html, nodeId)` = **迁移前的 `html_file`**
 *     ⇒ "迁移后显示页不变"是可测不变量；
 *   · 零页面节点保持 `null`（不凭空造绑定）；
 *   · 直接读写 `node.json`（不经过 MapService），以避免 `data-migrators → map-service` 的循环依赖；
 *     迁移发生在启动期单线程路径上，且 `node.json` 的写入是整体重写，风险可控。
 */
import fse from "fs-extra";
import path from "node:path";
import { logWarn } from "../logger.js";
import { findHtmlFiles, pickPrimaryHtmlFile } from "./html-files.js";

export type BackfillOutcome =
  /** 本次写入了绑定值 */
  | { status: "backfilled"; nodeId: string; value: string }
  /** 已有绑定 / 零页面 / 无变化 ⇒ 未写盘 */
  | { status: "skipped"; nodeId: string; reason: "already-bound" | "no-pages" | "missing-node-json" };

/**
 * 给单个节点回填 `primary_html_file`（幂等）。
 * `nodeDir` = `{dataDir}/{userId}/nodes/{nodeId}`。
 */
export async function backfillPrimaryHtmlFileForNode(
  nodeDir: string,
  nodeId: string,
): Promise<BackfillOutcome> {
  const nodeJsonPath = path.join(nodeDir, "node.json");
  if (!(await fse.pathExists(nodeJsonPath))) {
    return { status: "skipped", nodeId, reason: "missing-node-json" };
  }

  let nodeData: Record<string, unknown>;
  try {
    nodeData = (await fse.readJson(nodeJsonPath)) as Record<string, unknown>;
  } catch (err) {
    logWarn("primary-backfill: node.json 不可读，跳过", {
      nodeId,
      err: err instanceof Error ? err.message : String(err),
    });
    return { status: "skipped", nodeId, reason: "missing-node-json" };
  }

  if (typeof nodeData.primary_html_file === "string" && nodeData.primary_html_file.length > 0) {
    return { status: "skipped", nodeId, reason: "already-bound" };
  }

  const diskFiles = await findHtmlFiles(nodeDir);
  const derived = pickPrimaryHtmlFile(diskFiles, nodeId);
  if (derived === null) {
    return { status: "skipped", nodeId, reason: "no-pages" };
  }

  nodeData.primary_html_file = derived;
  await fse.writeJson(nodeJsonPath, nodeData, { spaces: 2 });
  // 可搜索：迁移期间哪些节点被冻结到哪一页
  logWarn("primary-backfill: backfill primary_html_file", { nodeId, value: derived });
  return { status: "backfilled", nodeId, value: derived };
}

/**
 * 递归回填一个 `nodes/` 目录下所有节点（含 `_trash/` 里的），供 `upgradeUserData` 使用。
 * 返回写入条数，便于迁移结果汇报。
 */
export async function backfillPrimaryHtmlFileTree(nodesDir: string): Promise<number> {
  let count = 0;
  const walk = async (dir: string): Promise<void> => {
    let entries: Array<{ name: string; isDirectory: () => boolean }>;
    try {
      entries = (await fse.readdir(dir, { withFileTypes: true })) as unknown as Array<{
        name: string;
        isDirectory: () => boolean;
      }>;
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const childDir = path.join(dir, entry.name);
      if (await fse.pathExists(path.join(childDir, "node.json"))) {
        const outcome = await backfillPrimaryHtmlFileForNode(childDir, entry.name);
        if (outcome.status === "backfilled") count++;
      }
      await walk(childDir);
    }
  };
  await walk(nodesDir);
  return count;
}
