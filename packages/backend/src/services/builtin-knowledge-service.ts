/**
 * builtin-knowledge-service.ts — 内置知识依赖图（随包发布）的加载与查询。
 *
 * 数据来源：仓库根 `knowledge/<subject>/<file>.yaml`（数学已合并为
 * `mathematics/mathematics.yaml`，其余学科按学段分文件），与内置依赖树
 * 编辑器看到的格式完全一致（version/nodes/edges）。学段信息记在**节点**的
 * `level` 字段上（elementary / middle-school / high-school），不靠文件名区分。
 *
 * 目录解析（仿 seed-service.resolveSeedDir 的三级回落，覆盖三种发布形态）：
 *   1. BUILTIN_KNOWLEDGE_DIR 环境变量（Docker / 自定义部署）
 *   2. `<backend>/../../../../knowledge`（dev/tsc：仓库根）
 *   3. `resources/backend/knowledge`（Electron 打包态）
 *
 * 只读：这是**随软件发布的内置数据**，用户要改请走编辑器的「上传」（落到 dataDir）。
 * 加载结果按目录+文件清单做进程内缓存，避免每次工具调用都读盘。
 */

import fse from "fs-extra";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { logWarn } from "./logger.js";

export interface KnowledgeNode {
  readonly id: string;
  readonly name: string;
  /**
   * 节点类型：`concept` 概念 / `skill` 技能 /
   * `experience` **经验型**（凭日常经验即可获得，**允许无前置**，
   * 通常作为抽象知识点的 helpful 前置）。
   */
  readonly type: "concept" | "skill" | "experience";
  readonly domain?: string;
  readonly level?: string;
  readonly description?: string;
}

export interface KnowledgeEdge {
  /**
   * 边方向约定（**与产品契约一致**，见 docs/内置依赖树/总纲.md §7 与
   * dependency-graph-service.ts / graph-layout.ts）：
   *   `from` = **前置知识**，`to` = 目标知识（学完 from 才能学 to）。
   * 例：`加法 → 乘法` 表示"学乘法需要先掌握加法"。
   *
   * 历史教训：本服务曾把方向**写反**（当成 from=依赖方），导致内置数学数据
   * 整体反向（"无前置节点"虚高到 35%），并与编辑器/校验器/前端布局三方冲突。
   * 已按契约统一，并由 knowledge-golden-pairs.test.ts 守护。
   */
  readonly from: string;
  readonly to: string;
  readonly type: "required" | "helpful";
  readonly required_level?: string;
}

/** 一个内置知识文件（物理单位）。 */
export interface KnowledgeFile {
  /** 相对内置根的文件名，如 `mathematics/mathematics.yaml`。 */
  readonly file: string;
  readonly subject: string;
  readonly level: string;
  readonly nodes: readonly KnowledgeNode[];
  readonly edges: readonly KnowledgeEdge[];
}

export interface BuiltinKnowledgeGraph {
  readonly files: readonly KnowledgeFile[];
  /** id → 节点（跨文件合并；同 id 后者覆盖并告警）。 */
  readonly nodes: ReadonlyMap<string, KnowledgeNode>;
  /** id → 它依赖的节点 id（出边，去重后按发现序）。 */
  readonly prerequisites: ReadonlyMap<string, readonly string[]>;
  /** id → 依赖它的节点 id（入边）。 */
  readonly dependents: ReadonlyMap<string, readonly string[]>;
  /** 节点所属文件（用于回执里告知出处）。 */
  readonly fileOf: ReadonlyMap<string, string>;
}

/** 解析内置知识根目录；找不到返回 null（工具据此降级报错，不静默瞎猜）。 */
export function resolveBuiltinKnowledgeDir(): string | null {
  const fromEnv = process.env.BUILTIN_KNOWLEDGE_DIR;
  if (fromEnv && fse.pathExistsSync(fromEnv)) return path.resolve(fromEnv);

  const dir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    // dev/tsc：packages/backend/{src,dist}/services/ → 上四级才是仓库根 knowledge/
    path.resolve(dir, "../../../../knowledge"),
    // 打包态：resources/backend/backend.js 同级 → resources/backend/knowledge/
    path.resolve(dir, "../knowledge"),
    // 兜底：bundle 被放到 resources/ 时
    path.resolve(dir, "../../knowledge"),
  ];
  for (const candidate of candidates) {
    if (fse.pathExistsSync(candidate)) return candidate;
  }
  return null;
}

/** 目录名校验（防越界/异常名混入 subject 过滤）。 */
const SAFE_SEGMENT_RE = /^[a-z0-9][a-z0-9._-]*$/i;

/** 列出内置知识根下的所有 `<subject>/<file>.yaml`（排序，稳定）。 */
export async function listKnowledgeFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  let subjects: string[];
  try {
    subjects = await fse.readdir(root);
  } catch (err) {
    logWarn("builtin-knowledge: 内置知识根不可读", {
      root,
      err: err instanceof Error ? err.message : String(err),
    });
    return out;
  }
  for (const subject of subjects.sort()) {
    if (!SAFE_SEGMENT_RE.test(subject)) continue;
    const sub = path.join(root, subject);
    let st: { isDirectory(): boolean };
    try {
      st = await fse.stat(sub);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;
    let names: string[];
    try {
      names = await fse.readdir(sub);
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      if (!/\.ya?ml$/i.test(name)) continue;
      out.push(`${subject}/${name}`);
    }
  }
  return out;
}

/** 解析单个知识文件；结构非法返回 null（并告警），不炸整图。 */
export async function parseKnowledgeFile(
  root: string,
  relFile: string,
): Promise<KnowledgeFile | null> {
  const abs = path.join(root, relFile);
  let raw: string;
  try {
    raw = await fse.readFile(abs, "utf8");
  } catch (err) {
    logWarn("builtin-knowledge: 知识文件不可读", {
      file: relFile,
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
  let doc: unknown;
  try {
    doc = parseYaml(raw);
  } catch (err) {
    logWarn("builtin-knowledge: 知识文件不是合法 YAML", {
      file: relFile,
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
  const obj = (doc ?? {}) as { nodes?: unknown; edges?: unknown };
  const nodes = Array.isArray(obj.nodes)
    ? (obj.nodes as KnowledgeNode[]).filter((n) => n && typeof n.id === "string")
    : [];
  const edges = Array.isArray(obj.edges)
    ? (obj.edges as KnowledgeEdge[]).filter(
        (e) => e && typeof e.from === "string" && typeof e.to === "string",
      )
    : [];
  const segs = relFile.split("/");
  return {
    file: relFile,
    subject: segs[0] ?? "",
    level: (segs[1] ?? "").replace(/\.ya?ml$/i, ""),
    nodes,
    edges,
  };
}

/** 把多文件合并成带双向索引的图（悬空边忽略）。 */
export function buildKnowledgeGraph(files: readonly KnowledgeFile[]): BuiltinKnowledgeGraph {
  const nodes = new Map<string, KnowledgeNode>();
  const fileOf = new Map<string, string>();
  const prereqSets = new Map<string, Set<string>>();
  const dependentSets = new Map<string, Set<string>>();

  for (const f of files) {
    for (const n of f.nodes) {
      if (nodes.has(n.id)) {
        logWarn("builtin-knowledge: 跨文件重复节点 id（后者覆盖）", { id: n.id, file: f.file });
      }
      nodes.set(n.id, n);
      fileOf.set(n.id, f.file);
    }
  }
  for (const f of files) {
    for (const e of f.edges) {
      // 悬空边忽略：内置数据出错时不该让工具崩，但也别造出不存在的依赖
      if (!nodes.has(e.from) || !nodes.has(e.to) || e.from === e.to) continue;
      // 契约：from = 前置，to = 目标 ⇒ to 的前置集含 from；from 的后继集含 to。
      if (!prereqSets.has(e.to)) prereqSets.set(e.to, new Set());
      prereqSets.get(e.to)!.add(e.from);
      if (!dependentSets.has(e.from)) dependentSets.set(e.from, new Set());
      dependentSets.get(e.from)!.add(e.to);
    }
  }
  const toReadonly = (m: Map<string, Set<string>>): Map<string, readonly string[]> => {
    const out = new Map<string, readonly string[]>();
    for (const [k, v] of m) out.set(k, [...v]);
    return out;
  };
  return {
    files,
    nodes,
    prerequisites: toReadonly(prereqSets),
    dependents: toReadonly(dependentSets),
    fileOf,
  };
}

/**
 * 按学科/学段过滤文件。`subject` 为空表示全部；大小写不敏感。
 * 二者都支持前缀匹配数组（如 subject=["mathematics"]）。
 */
export function filterKnowledgeFiles(
  files: readonly KnowledgeFile[],
  opts: { subject?: string; level?: string } = {},
): KnowledgeFile[] {
  const norm = (s: string | undefined): string => (s ?? "").trim().toLowerCase();
  const subject = norm(opts.subject);
  const level = norm(opts.level);
  return files.filter((f) => {
    if (subject && norm(f.subject) !== subject) return false;
    if (level && norm(f.level) !== level) return false;
    return true;
  });
}

// ---------------------------------------------------------------------------
// 进程内缓存（按根目录 + 文件列表指纹）
// ---------------------------------------------------------------------------

interface CacheEntry {
  key: string;
  graph: BuiltinKnowledgeGraph;
}
let cache: CacheEntry | null = null;

/** 清缓存（测试用；也供未来"内置文件被换掉"的场景手动失效）。 */
export function clearBuiltinKnowledgeCache(): void {
  cache = null;
}

/**
 * 加载知识图（带缓存）。根目录不存在返回 null。
 * key = 根目录 + 文件清单，清单变了自动重载（够用且比逐文件 mtime 便宜）。
 *
 * **读哪里**（D1 目录方案）：
 *   默认读 `BUILTIN_KNOWLEDGE_USER_DIR` 指定的**用户工作区**（`data/{userId}/dependency-graph/`），
 *   该目录由 `knowledge-seed-service.syncSeedToUserDir()` 在启动时从 seed 初始化。
 *   未设置该环境变量时回落到 seed 目录（`knowledge/`）—— 供测试与"无用户上下文"的离线脚本使用。
 *
 * 为什么工具要读用户工作区：用户可以改自己的工作区（增删节点/边），
 * 而 seed 是随包发布的只读数据。若工具直读 seed，用户的修改就白改了。
 */
export async function loadBuiltinKnowledge(): Promise<BuiltinKnowledgeGraph | null> {
  const root = resolveKnowledgeReadDir();
  if (!root) return null;
  const relFiles = await listKnowledgeFiles(root);
  const key = `${root}::${relFiles.join(",")}`;
  if (cache && cache.key === key) return cache.graph;

  const parsed: KnowledgeFile[] = [];
  for (const rel of relFiles) {
    const f = await parseKnowledgeFile(root, rel);
    if (f) parsed.push(f);
  }
  const graph = buildKnowledgeGraph(parsed);
  cache = { key, graph };
  return graph;
}

/**
 * 实际读取目录：优先用户工作区（`BUILTIN_KNOWLEDGE_USER_DIR`），否则回落到 seed。
 * 用户工作区为空（如尚未 seed）时也回落，避免"首启即查不到前置"。
 */
export function resolveKnowledgeReadDir(): string | null {
  const userDir = process.env.BUILTIN_KNOWLEDGE_USER_DIR;
  if (userDir && fse.pathExistsSync(userDir)) {
    // 目录存在但还没有任何 yaml ⇒ 回落到 seed（保证工具可用）
    try {
      if (fse.readdirSync(userDir).some((name) => !name.startsWith(".") && !name.startsWith("_"))) {
        return path.resolve(userDir);
      }
    } catch {
      /* 读不了就回落 */
    }
  }
  return resolveBuiltinKnowledgeDir();
}

// ---------------------------------------------------------------------------
// 查询原语（纯函数，供工具层与单测直接用）
// ---------------------------------------------------------------------------

export interface PrerequisiteHit {
  readonly id: string;
  readonly name: string;
  /** 距目标的最短依赖距离（1 = 直接前置）。 */
  readonly depth: number;
  readonly type: "required" | "helpful";
  /** 直接父级（用于展示"经由谁"）。 */
  readonly via: string;
}

/**
 * 前置闭包（BFS，取**最短距离**；同一节点经多条路径到达时保留最小 depth）。
 *
 * depth 语义：直接依赖 = 1，间接 +1。`includeHelpful=false` 时只走 required 边
 * （helpful 边不产生前置，也不作为传播路径）。
 */
export function collectPrerequisites(
  graph: BuiltinKnowledgeGraph,
  startId: string,
  opts: { depth?: number; includeHelpful?: boolean } = {},
): PrerequisiteHit[] {
  const maxDepth = Math.max(1, Math.min(opts.depth ?? 3, 10));
  // 默认带上 helpful：`helpful` 现在是"**建议一起学 / 相互促进**"的教学信息
  // （不只是"非必需前置"），默认丢掉等于让学生错过同期印证的机会。
  // 需要严格学习顺序时显式传 includeHelpful:false。
  const includeHelpful = opts.includeHelpful ?? true;
  if (!graph.nodes.has(startId)) return [];

  const best = new Map<string, PrerequisiteHit>();
  const queue: Array<{ id: string; depth: number; via: string; type: "required" | "helpful" }> = [];
  for (const pre of graph.prerequisites.get(startId) ?? []) {
    // 参数顺序：前置, 目标
    queue.push({ id: pre, depth: 1, via: startId, type: edgeTypeBetween(graph, pre, startId) });
  }
  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++];
    if (cur.depth > maxDepth) continue;
    if (cur.type === "helpful" && !includeHelpful) continue;
    const known = best.get(cur.id);
    if (known && known.depth <= cur.depth) continue;
    best.set(cur.id, { id: cur.id, name: graph.nodes.get(cur.id)?.name ?? cur.id, depth: cur.depth, type: cur.type, via: cur.via });
    for (const next of graph.prerequisites.get(cur.id) ?? []) {
      queue.push({ id: next, depth: cur.depth + 1, via: cur.id, type: edgeTypeBetween(graph, next, cur.id) });
    }
  }
  return [...best.values()].sort((a, b) => a.depth - b.depth || a.id.localeCompare(b.id));
}

/** 查「目标 ← 前置」这条边的类型（找不到按 required）。参数顺序：前置, 目标。 */
function edgeTypeBetween(
  graph: BuiltinKnowledgeGraph,
  prerequisite: string,
  target: string,
): "required" | "helpful" {
  for (const f of graph.files) {
    for (const e of f.edges) {
      // 契约：from = 前置，to = 目标
      if (e.from === prerequisite && e.to === target) return e.type;
    }
  }
  return "required";
}

/** 仅将完整的同义表述转成正式名。是否收录仍由当前图决定，不从句中截取另一个概念。 */
export function knowledgeAliasTarget(query: string): string | undefined {
  const phrase = query.replace(/[的\s]/gu, "");
  if (/^(?:同|等)底(?:同|等)高(?:两个?)?三角形(?:面积(?:相等|相同|一样|不变)|等积)$/u.test(phrase)
    || /^(?:三角形等积变形|三角形(?:同|等)底(?:同|等)高(?:面积相等|等积)?)$/u.test(phrase)) {
    return "等积变形：同底等高判等积";
  }
  return undefined;
}

/**
 * 按名字/ID 找节点：先精确 ID、精确名，再查别名和省略“的”的完整名称，最后唯一子串命中。
 * 多义（多个子串命中）返回 candidates 让调用方（LLM）消歧，不瞎猜。
 */
export function findKnowledgeNodes(
  graph: BuiltinKnowledgeGraph,
  query: string,
): { exact: KnowledgeNode | null; candidates: KnowledgeNode[] } {
  const q = query.trim();
  if (!q) return { exact: null, candidates: [] };
  const byId = graph.nodes.get(q);
  if (byId) return { exact: byId, candidates: [] };

  const lower = q.toLowerCase();
  const all = [...graph.nodes.values()];
  const byName = all.filter((n) => n.name.trim().toLowerCase() === lower);
  if (byName.length === 1) return { exact: byName[0]!, candidates: [] };
  if (byName.length > 1) return { exact: null, candidates: byName };

  const alias = knowledgeAliasTarget(q);
  const compact = (name: string) => name.trim().toLowerCase().replace(/的/gu, "");
  const target = compact(alias ?? q);
  if (target) {
    const matches = all.filter(n => compact(n.name) === target);
    if (matches.length === 1) return { exact: matches[0]!, candidates: [] };
    if (matches.length > 1 || alias) return { exact: null, candidates: matches };
  }

  const partial = all.filter(
    (n) => n.name.toLowerCase().includes(lower) || n.id.toLowerCase().includes(lower),
  );
  if (partial.length === 1) return { exact: partial[0]!, candidates: [] };
  return { exact: null, candidates: partial.slice(0, 20) };
}
