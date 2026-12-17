/**
 * archive-orphan-pages.ts — 存量"多余页面"归档脚本（**默认 dry-run**）。
 *
 * 用法（必须 v20.19.1；在 packages/backend 下执行）：
 *   node --import tsx src/scripts/archive-orphan-pages.ts ./data --dry-run
 *   node --import tsx src/scripts/archive-orphan-pages.ts ./data --apply --nodes general-learn-shortcut,math-cube-nets-threethree-demo
 *
 * 参数：`[dataDir]`（默认 ./data）/ `--dry-run`（**默认行为**）/ `--apply` / `--nodes a,b` / `--all --confirm-all` /
 *       `--include-merged`（与 --nodes 一起才允许处理合并产物）/ `--json`
 *
 * ⚠️ 与 `migrate-v2.ts` 的**刻意偏离**：本脚本**不做**裸 fs 操作，而是走 `MapService.archiveHtmlFiles()`
 * —— 复用"绑定不变量 + 从 html_files 摘除 + 写后 fail-closed 断言"同一套实现，
 * 避免出现"文件移走了但 node.json 还引用它"的半成品状态（`history-routes.ts` 的
 * `checkHtmlFilesConsistency` 正是检测这种不一致的）。代价：需要 MapService 的最小环境。
 *
 * 设计依据：plan/tmp/2026-09-19-html-archive-design.md §4.5。
 */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { MapService } from "../services/map-service.js";
import {
  formatArchiveMigrationPlan,
  planArchiveMigration,
} from "../services/map/html-archive-migration.js";

export interface ArchiveScriptArgs {
  dataDir: string;
  apply: boolean;
  nodes: string[];
  all: boolean;
  includeMerged: boolean;
  json: boolean;
  confirmAll: boolean;
}

export function parseArchiveScriptArgs(argv: readonly string[]): ArchiveScriptArgs {
  // 跳过 node 自身与脚本路径：`node --import tsx <script> [dataDir] [flags]`
  // ⇒ process.argv = [node, <script>, ...rest]，所以位置参数从 slice(2) 起。
  const rest = argv.slice(2);

  const nodesEq = rest.find((a) => a.startsWith("--nodes="));
  const nodesIdx = rest.indexOf("--nodes");
  const nodesVal = nodesEq?.slice("--nodes=".length) ?? (nodesIdx >= 0 ? (rest[nodesIdx + 1] ?? "") : "");

  const dataEq = rest.find((a) => a.startsWith("--data="));
  const dataIdx = rest.indexOf("--data");
  const positional = rest.filter(
    (a) => !a.startsWith("--") && a !== nodesVal && !/\.(ts|js|mjs|cjs)$/.test(a),
  );
  const dataDir =
    dataEq?.slice("--data=".length) ??
    (dataIdx >= 0 ? (rest[dataIdx + 1] ?? "./data") : (positional[0] ?? "./data"));

  return {
    dataDir,
    // 默认 dry-run（与 migrate-v2.ts 相反：这里把"什么都不做"当默认，安全优先）
    apply: rest.includes("--apply"),
    nodes: nodesVal.split(",").map((s) => s.trim()).filter(Boolean),
    all: rest.includes("--all"),
    includeMerged: rest.includes("--include-merged"),
    json: rest.includes("--json"),
    confirmAll: rest.includes("--confirm-all"),
  };
}

export async function runArchiveOrphanPages(argv: readonly string[]): Promise<number> {
  const args = parseArchiveScriptArgs(argv);
  const dataDir = path.resolve(args.dataDir);

  if (args.all && args.apply && !args.confirmAll) {
    console.error("拒绝执行：--all --apply 需要额外 --confirm-all（全库操作风险高，请优先用 --nodes 白名单）。");
    return 2;
  }

  const plan = await planArchiveMigration(dataDir, {
    nodes: args.nodes,
    all: args.all,
    includeMerged: args.includeMerged,
  });

  if (args.json) {
    console.log(JSON.stringify({ ...args, dataDir, plan }, null, 2));
  } else {
    console.log(formatArchiveMigrationPlan(plan));
  }

  if (!args.apply) return 0;
  if (plan.entries.length === 0) {
    console.log("没有需要归档的文件（幂等：可能已经归档过）。");
    return 0;
  }

  const service = new MapService(dataDir);
  let archived = 0;
  for (const entry of plan.entries) {
    const results = await service.archiveHtmlFiles(entry.userId, entry.nodeId, entry.toArchive);
    for (const r of results) {
      console.log(
        r.archived
          ? `✅ ${entry.userId}/${entry.nodeId}: ${r.filename} → archive/（显示页 ${r.primaryBefore} 不变）`
          : `↩️ ${entry.userId}/${entry.nodeId}: ${r.filename} 跳过（${r.skipReason}）`,
      );
      if (r.archived) archived++;
    }
  }
  console.log(`完成：归档 ${archived} 个文件。数据目录是 git 仓库 ⇒ 快照可回退（POST /api/history/:userId/revert-to）。`);
  return 0;
}

// 仅在"被直接执行"时跑（被 import 时不执行，便于测试与复用）
// 用 pathToFileURL 而非手拼 `file://`：Windows 盘符路径下手拼会得到错误的 href。
const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  runArchiveOrphanPages(process.argv)
    .then((code) => process.exit(code))
    .catch((err: unknown) => {
      console.error("归档脚本失败：", err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
