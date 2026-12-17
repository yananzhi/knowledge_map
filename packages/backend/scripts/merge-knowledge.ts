/**
 * merge-knowledge.ts — 把多张 knowledge YAML 合并为运行时 graph.yaml。
 *
 * 用法：
 *   node --import tsx scripts/merge-knowledge.ts <outGraphYaml> <in1.yaml> [in2.yaml ...]
 *
 * 行为：nodes/edges 拼接（version 取 1）；若 out 已存在，先备份为
 * graph.yaml.bak-<时间戳>；写盘后走生产路径 getGraph 校验，不合法则
 * 恢复备份并 exit 1。跨文件 id 重名直接报错（不静默覆盖）。
 */
import fse from "fs-extra";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { DependencyGraphService, DependencyGraphError } from "../src/services/dependency-graph-service.js";

interface FlatNode {
  id: string;
  [key: string]: unknown;
}

interface FlatEdge {
  from: string;
  to: string;
  [key: string]: unknown;
}

async function main(): Promise<void> {
  const [, , outFile, ...inFiles] = process.argv;
  if (!outFile || inFiles.length === 0) {
    console.error("用法：merge-knowledge.ts <outGraphYaml> <in1.yaml> [in2.yaml ...]");
    process.exit(1);
  }

  const nodes: FlatNode[] = [];
  const edges: FlatEdge[] = [];
  const seenIds = new Map<string, string>();
  for (const f of inFiles) {
    const raw = await fse.readFile(f, "utf8");
    const parsed = parseYaml(raw) as { nodes?: FlatNode[]; edges?: FlatEdge[] };
    for (const n of parsed.nodes ?? []) {
      if (seenIds.has(n.id)) {
        console.error(`[merge] 跨文件 id 重名: ${n.id}（${seenIds.get(n.id)} / ${f}），拒绝合并`);
        process.exit(1);
      }
      seenIds.set(n.id, f);
      nodes.push(n);
    }
    for (const e of parsed.edges ?? []) {
      edges.push(e);
    }
    console.log(`[merge] 读入 ${f}：nodes=${parsed.nodes?.length ?? 0}, edges=${parsed.edges?.length ?? 0}`);
  }

  const merged = { version: 1, nodes, edges };

  let backup: string | null = null;
  if (await fse.pathExists(outFile)) {
    backup = `${outFile}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    await fse.copy(outFile, backup);
    console.log(`[merge] 已备份旧文件 → ${backup}`);
  }
  await fse.ensureDir(path.dirname(outFile));
  await fse.writeFile(outFile, stringifyYaml(merged), "utf8");

  // 生产路径校验：outFile 必须是 <dataDir>/<userId>/dependency-graph/graph.yaml 布局。
  const userId = path.basename(path.dirname(path.dirname(outFile)));
  const dataDir = path.dirname(path.dirname(path.dirname(outFile)));
  const service = new DependencyGraphService(dataDir);
  try {
    const checked = await service.getGraph(userId);
    console.log(
      `[merge] 生产路径校验通过：${outFile}（nodes=${checked.nodes.length}, edges=${checked.edges.length}）`,
    );
  } catch (err) {
    const msg =
      err instanceof DependencyGraphError
        ? `[${err.code}] ${err.message}`
        : err instanceof Error
          ? err.message
          : String(err);
    console.error(`[merge] 校验失败：${msg}`);
    if (backup) {
      await fse.copy(backup, outFile);
      console.error(`[merge] 已从备份恢复旧文件`);
    } else {
      await fse.remove(outFile);
    }
    process.exit(1);
  }
}

await main();
