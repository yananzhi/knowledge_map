/**
 * import-legacy-map.ts — 部署侧「从已有目录接入地图」CLI（F05.1）。
 *
 * 用法（在 packages/backend 下）：
 *   node --import tsx scripts/import-legacy-map.ts preview --data-dir <DATA_DIR> --source <旧目录> [--user-id default]
 *   node --import tsx scripts/import-legacy-map.ts apply   --data-dir <DATA_DIR> --source <旧目录> [--user-id default] [--name 名称]
 *
 * 约定：
 *   · `preview` 只读，不写任何文件；`apply` 走 I03 发布（暂存 + 整目录原子 rename）。
 *   · 源目录始终只读；共享设置（config/skills/dependency-graph）不随接入复制。
 *   · 部署侧已有写进程时，先用停机窗口再执行 apply（避免与运行中的后端并发写）。
 *
 * 退出码：0 成功；1 参数/业务错误。
 */

import fse from "fs-extra";
import path from "node:path";
import { importLegacyMap, previewLegacyImport } from "../src/services/knowledge-maps/legacy-import.js";

interface CliArgs {
  readonly command: "preview" | "apply" | "help";
  readonly dataDir: string;
  readonly sourceDir: string;
  readonly userId: string;
  readonly name?: string;
}

function parseArgs(argv: readonly string[]): CliArgs {
  const positional = argv.filter((value) => !value.startsWith("--"));
  const command = positional[0];
  if (command !== "preview" && command !== "apply") {
    return { command: "help", dataDir: "", sourceDir: "", userId: "default" };
  }
  const readFlag = (flag: string): string | undefined => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const dataDir = readFlag("--data-dir") ?? process.env.DATA_DIR ?? "./data";
  const sourceDir = readFlag("--source");
  if (!sourceDir) {
    throw new Error("缺少 --source（要接入的旧数据目录）");
  }
  return {
    command,
    dataDir: path.resolve(dataDir),
    sourceDir: path.resolve(sourceDir),
    userId: readFlag("--user-id") ?? "default",
    name: readFlag("--name"),
  };
}

function printHelp(): void {
  console.log(`用法:
  node --import tsx scripts/import-legacy-map.ts preview --data-dir <DATA_DIR> --source <旧目录> [--user-id default]
  node --import tsx scripts/import-legacy-map.ts apply   --data-dir <DATA_DIR> --source <旧目录> [--user-id default] [--name 名称]`);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.command === "help") {
    printHelp();
    process.exit(0);
  }
  if (args.command === "preview") {
    const preview = await previewLegacyImport(args.sourceDir);
    console.log(JSON.stringify(preview, null, 2));
    if (preview.requires_selection) {
      console.error("\n传入的是数据根，请从 candidates 里选一个具体目录后再预览/接入。");
      process.exit(2);
    }
    return;
  }

  if (!(await fse.pathExists(args.dataDir))) {
    throw new Error(`数据目录不存在：${args.dataDir}`);
  }

  const result = await importLegacyMap({
    dataRoot: args.dataDir,
    userId: args.userId,
    sourceDir: args.sourceDir,
    ...(args.name !== undefined ? { name: args.name } : {}),
  });
  console.log(
    JSON.stringify(
      {
        map_id: result.map.id,
        map_name: result.map.name,
        operation_id: result.operation_id,
        node_count: result.node_count,
        source_dir: result.source_dir,
      },
      null,
      2,
    ),
  );
}

main().catch((err: unknown) => {
  console.error(`[import-legacy-map] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
