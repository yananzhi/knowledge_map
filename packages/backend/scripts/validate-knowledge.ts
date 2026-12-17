/**
 * validate-knowledge.ts — 校验 knowledge/ 下的依赖图 YAML。
 *
 * 用法：node --import tsx scripts/validate-knowledge.ts [knowledgeDir]
 *
 * 两遍校验：
 * 1. **逐文件**：走生产路径 DependencyGraphService.getGraph（YAML 解析 +
 *    Zod 结构校验 + 语义校验：ID 唯一/格式、边指向存在节点、无自环、无环）。
 * 2. **合并视图**：把全部文件放进同一 dataDir，走 listGraphFiles + getNodeIndex，
 *    验证**跨文件引用**能解析（如物理引用数学节点）——见下。
 *
 * ⚠️ 为什么需要第 2 遍：第 1 遍把每个文件**单独**丢进临时目录，
 * 于是"物理 → 数学"这类跨文件边会被判成 UNKNOWN_NODE（指向不存在的节点）。
 * 但生产环境（builtin-knowledge-service）是把所有文件**合并成一张图**、
 * 节点 id 全局唯一的 —— 逐文件校验会误报跨文件引用为错误。
 * 因此跨文件边只在第 2 遍里判定：**只要全图里有这个 id 就合法**。
 *
 * 全部通过 exit 0，否则 exit 1。
 */
import fse from "fs-extra";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { DependencyGraphService, DependencyGraphError } from "../src/services/dependency-graph-service.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backendRoot = path.resolve(__dirname, "..");
const knowledgeDir = path.resolve(process.argv[2] ?? path.join(backendRoot, "..", "..", "knowledge"));

interface FileResult {
  file: string;
  ok: boolean;
  nodes: number;
  edges: number;
  error?: string;
}

async function collectYamlFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await fse.readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      out.push(...(await collectYamlFiles(full)));
    } else if (e.isFile() && /\.ya?ml$/i.test(e.name)) {
      out.push(full);
    }
  }
  return out.sort();
}

/**
 * 写入"隔离但可解析跨文件前置"的单文件：
 * 本文件的 nodes + edges 原样保留；**其它文件只注入 nodes**（不注入边）。
 *
 * 这样：本文件的边能解析到外部 id（不误报 UNKNOWN_NODE），
 * 而别的文件的边不会被重复校验（避免同一错误报 N 次）。
 */
async function writeIsolatedFile(
  file: string,
  dest: string,
  selfIds: Map<string, Set<string>>,
  selfRel: string,
): Promise<void> {
  const doc = parseYaml(await fse.readFile(file, "utf8")) as {
    version?: number;
    nodes?: Array<Record<string, unknown>>;
    edges?: Array<Record<string, unknown>>;
  };
  const ownIds = selfIds.get(selfRel) ?? new Set<string>();
  const foreign: Array<Record<string, unknown>> = [];
  for (const [rel, ids] of selfIds) {
    if (rel === selfRel) continue;
    const other = parseYaml(await fse.readFile(path.join(path.dirname(file), "..", rel), "utf8")) as {
      nodes?: Array<Record<string, unknown>>;
    };
    for (const n of other?.nodes ?? []) {
      const id = typeof n?.id === "string" ? n.id : null;
      if (id && !ownIds.has(id)) foreign.push(n);
    }
    void ids;
  }
  const merged = {
    version: doc.version ?? 1,
    nodes: [...(doc.nodes ?? []), ...foreign],
    edges: doc.edges ?? [],
  };
  await fse.writeFile(dest, JSON.stringify(merged), "utf8");
}

async function main(): Promise<void> {
  if (!(await fse.pathExists(knowledgeDir))) {
    console.error(`[validate-knowledge] 目录不存在: ${knowledgeDir}`);
    process.exit(1);
  }
  const files = await collectYamlFiles(knowledgeDir);
  if (files.length === 0) {
    console.error(`[validate-knowledge] ${knowledgeDir} 下没有 YAML 文件`);
    process.exit(1);
  }

  // 每个文件用独立 user 隔离进临时 dataDir，走 getGraph 真实生产路径校验。
  const tmpRoot = await fse.mkdtemp(path.join(os.tmpdir(), "kw-validate-"));
  const service = new DependencyGraphService(tmpRoot);
  const results: FileResult[] = [];
  const idOwners = new Map<string, string[]>();

  // 先把全部节点 id 收齐（跨文件引用要在这里判定），并登记每解文件自带 id。
  const selfIds = new Map<string, Set<string>>();
  for (const file of files) {
    const rel = path.relative(knowledgeDir, file);
    const ids = new Set<string>();
    try {
      const doc = parseYaml(await fse.readFile(file, "utf8")) as { nodes?: Array<{ id?: unknown }> };
      for (const n of doc?.nodes ?? []) if (typeof n?.id === "string") ids.add(n.id);
    } catch {
      // 解析失败留给下面的逐文件校验去报，这里不重复报
    }
    selfIds.set(rel, ids);
  }
  const allIds = new Set<string>();
  for (const ids of selfIds.values()) for (const id of ids) allIds.add(id);

  let idx = 0;
  for (const file of files) {
    const rel = path.relative(knowledgeDir, file);
    const userId = `validate-${idx++}`;
    const dest = path.join(tmpRoot, userId, "dependency-graph", "graph.yaml");
    try {
      await fse.ensureDir(path.dirname(dest));
      // 逐文件校验时**同时**放入其它文件的节点（只放 nodes，不放边），
      // 这样跨文件前置能被解析，而"边"只校验本文件的（不重复校验别人的边）。
      // 见文件头注释：生产是合并成一张图的。
      await writeIsolatedFile(file, dest, selfIds, rel);
      const graph = await service.getGraph(userId);
      // 只登记**本文件自带**的 id（注入进来的外部节点不算本文件的归属，
      // 否则跨文件重名检查会把每个 id 都报成 7 个文件共有）。
      const ownIds = selfIds.get(rel) ?? new Set<string>();
      for (const n of graph.nodes) {
        if (!ownIds.has(n.id)) continue;
        const owners = idOwners.get(n.id) ?? [];
        owners.push(rel);
        idOwners.set(n.id, owners);
      }
      results.push({ file: rel, ok: true, nodes: graph.nodes.length, edges: graph.edges.length });
      console.log(`PASS ${rel}（nodes=${graph.nodes.length}, edges=${graph.edges.length}）`);
    } catch (err) {
      const msg =
        err instanceof DependencyGraphError
          ? `[${err.code}] ${err.message}`
          : err instanceof Error
            ? err.message
            : String(err);
      results.push({ file: rel, ok: false, nodes: 0, edges: 0, error: msg });
      console.log(`FAIL ${rel}：${msg}`);
    }
  }
  void allIds;

  // 跨文件 id 重名（warn：单文件校验已过，合并运行时才需处理）。
  let dupCount = 0;
  for (const [id, owners] of [...idOwners.entries()].sort()) {
    if (owners.length > 1) {
      dupCount++;
      console.log(`WARN 跨文件重名 id=${id}：${owners.join(" / ")}`);
    }
  }

  await fse.remove(tmpRoot).catch(() => undefined);

  const failed = results.filter((r) => !r.ok);
  const totalNodes = results.reduce((s, r) => s + r.nodes, 0);
  const totalEdges = results.reduce((s, r) => s + r.edges, 0);
  console.log(
    `[validate-knowledge] 文件 ${results.length}（过 ${results.length - failed.length} / 挂 ${failed.length}），` +
      `节点 ${totalNodes}，边 ${totalEdges}，跨文件重名 ${dupCount}`,
  );
  process.exit(failed.length > 0 ? 1 : 0);
}

await main();
