/**
 * html-archive-migration.ts — 存量"多余页面"归档的**计划器**（纯扫描 + 决策，不写盘）。
 *
 * 由 `scripts/archive-orphan-pages.ts` 调用：脚本先打印 plan（默认 dry-run），
 * `--apply` 时才用 `MapService.archiveHtmlFiles` 执行。
 *
 * 设计依据：plan/tmp/2026-09-19-html-archive-design.md §4.5。三条硬规则：
 *  1. **白名单是默认要求**：不给"扫到就动"的模式（`--nodes a,b` 或 `--all`）；
 *  2. **合并产物默认跳过**：`MERGED_PRODUCT_NODE_IDS` 的第二页是**内容页**，归档等于隐藏内容，
 *     属遗留文档 §3 的路线 A/B 拍板范围 —— 必须 `--nodes <id> --include-merged` 双显式才处理；
 *  3. **主页面一律不动**：`toArchive` 只说"非 `pickPrimaryHtmlFile` 的那些"。
 */
import fse from "fs-extra";
import path from "node:path";
import { findHtmlFiles, pickPrimaryHtmlFile } from "./html-files.js";

/**
 * 合并产物节点（结构级合并留下的多页节点）。第二个页面是**内容页**，不是孤儿副本。
 * 见 plan/tmp/2026-09-19-binding-drift-leftovers.md §3。
 */
export const MERGED_PRODUCT_NODE_IDS: readonly string[] = ["analogy-thinking", "money-management"];

export interface ArchiveMigrationOptions {
  /** 白名单：只处理这些 nodeId（跨用户匹配） */
  nodes?: readonly string[];
  /** 全库候选（仍跳过合并产物） */
  all?: boolean;
  /** 显式允许处理合并产物（必须与 nodes 一起用） */
  includeMerged?: boolean;
}

export interface ArchiveMigrationEntry {
  userId: string;
  nodeId: string;
  label?: string;
  /** 当前展示页（一律不动） */
  primary: string;
  /** 建议归档的顶层页面（= 顶层里除 primary 之外的全部） */
  toArchive: string[];
  /** 归档后老链接仍可用（页面路由有 archive/ fallback） */
  oldUrls: string[];
  warnings: string[];
}

export interface ArchiveMigrationSkip {
  userId: string;
  nodeId: string;
  reason: "not-in-whitelist" | "merged-product";
}

export interface ArchiveMigrationPlan {
  entries: ArchiveMigrationEntry[];
  skipped: ArchiveMigrationSkip[];
  /** true = 既没给 --nodes 也没给 --all（脚本应提示"需要白名单"） */
  needsTargetHint: boolean;
}

/** 列出数据根下所有"用户目录"（含 map.json 的目录）。 */
async function listUserDirs(dataDir: string): Promise<string[]> {
  let entries: string[] = [];
  try {
    entries = await fse.readdir(dataDir);
  } catch {
    return [];
  }
  const users: string[] = [];
  for (const name of entries) {
    if (name.startsWith(".")) continue;
    const dir = path.join(dataDir, name);
    try {
      const stat = await fse.stat(dir);
      if (!stat.isDirectory()) continue;
    } catch {
      continue;
    }
    if (await fse.pathExists(path.join(dir, "map.json"))) users.push(name);
  }
  return users.sort();
}

/** 列出某用户下所有节点（含 node.json 的目录）。 */
async function listNodeIds(userDir: string): Promise<string[]> {
  const nodesDir = path.join(userDir, "nodes");
  let entries: string[] = [];
  try {
    entries = await fse.readdir(nodesDir);
  } catch {
    return [];
  }
  const ids: string[] = [];
  for (const name of entries) {
    if (name.startsWith("_")) continue;
    if (await fse.pathExists(path.join(nodesDir, name, "node.json"))) ids.push(name);
  }
  return ids.sort();
}

/**
 * 扫描 + 决策（**不写盘**）。幂等：已归档的页面不在顶层，因此第二轮候选自然为空。
 */
export async function planArchiveMigration(
  dataDir: string,
  opts: ArchiveMigrationOptions = {},
): Promise<ArchiveMigrationPlan> {
  const whitelist = opts.nodes && opts.nodes.length > 0 ? new Set(opts.nodes) : null;
  const needsTargetHint = !whitelist && !opts.all;

  const entries: ArchiveMigrationEntry[] = [];
  const skipped: ArchiveMigrationSkip[] = [];
  if (needsTargetHint) return { entries, skipped, needsTargetHint };

  for (const userId of await listUserDirs(dataDir)) {
    const userDir = path.join(dataDir, userId);
    for (const nodeId of await listNodeIds(userDir)) {
      const nodeDir = path.join(userDir, "nodes", nodeId);
      const topLevel = await findHtmlFiles(nodeDir);
      if (topLevel.length <= 1) continue; // 无多余页面

      const named = whitelist ? whitelist.has(nodeId) : true; // --all ⇒ 视为全部命中
      if (whitelist && !named) {
        skipped.push({ userId, nodeId, reason: "not-in-whitelist" });
        continue;
      }

      const isMergedProduct = MERGED_PRODUCT_NODE_IDS.includes(nodeId);
      if (isMergedProduct && !(whitelist && named && opts.includeMerged)) {
        skipped.push({ userId, nodeId, reason: "merged-product" });
        continue;
      }

      const primary = pickPrimaryHtmlFile(topLevel, nodeId);
      if (!primary) continue;
      const toArchive = topLevel.filter((f) => f !== primary);
      const warnings: string[] = [];
      if (isMergedProduct) {
        warnings.push(
          "合并产物：第二页是内容页，归档等于隐藏内容（见 2026-09-19-binding-drift-leftovers.md §3）",
        );
      }
      for (const f of toArchive) {
        if (f.split(".").length > 2) {
          warnings.push(
            `文件名 ${f} 含两个点 ⇒ 页面路由正则本就拒绝（400）；归档的收益只是让 html_files 回归一页`,
          );
        }
      }

      let label: string | undefined;
      try {
        const nodeJson = (await fse.readJson(path.join(nodeDir, "node.json"))) as { label?: string };
        label = nodeJson.label;
      } catch {
        label = undefined; // node.json 不可读不影响归档计划
      }

      entries.push({
        userId,
        nodeId,
        label,
        primary,
        toArchive,
        oldUrls: toArchive.map((f) => `/api/pages/${userId}/${nodeId}/${f}`),
        warnings,
      });
    }
  }
  return { entries, skipped, needsTargetHint };
}

/** 计划的可读文本（脚本 dry-run 输出）。 */
export function formatArchiveMigrationPlan(plan: ArchiveMigrationPlan): string {
  if (plan.needsTargetHint) {
    return "[DRY-RUN] 未给 --nodes 或 --all ⇒ 不选任何节点（本脚本刻意不做\"扫到就动\"）。";
  }
  const lines: string[] = [];
  const fileCount = plan.entries.reduce((n, e) => n + e.toArchive.length, 0);
  lines.push(`[DRY-RUN] 候选节点 ${plan.entries.length} 个，待归档文件 ${fileCount} 个（主页面一律不动）`);
  for (const e of plan.entries) {
    lines.push(`  ${e.nodeId}  primary=${e.primary}  archive: ${e.toArchive.join(", ")}`);
    for (const u of e.oldUrls) lines.push(`    老 URL 保持可用: ${u}`);
    for (const w of e.warnings) lines.push(`    ⚠️ ${w}`);
  }
  for (const s of plan.skipped) {
    const why =
      s.reason === "merged-product"
        ? "合并产物，第二页是内容页（见 2026-09-19-binding-drift-leftovers.md §3）"
        : "不在 --nodes 白名单内";
    lines.push(`  ${s.nodeId}  [SKIP] ${why}`);
  }
  lines.push("[DRY-RUN] 未改动任何文件。");
  return lines.join("\n");
}
