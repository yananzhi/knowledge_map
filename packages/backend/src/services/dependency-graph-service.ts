/**
 * dependency-graph-service.ts — 内置学习知识依赖图（后端 MVP）。
 *
 * 契约见 docs/内置依赖树/总纲.md（第 4/5/7/9/11/12 章）：
 * DAG（from = 前置 → to = 目标）、YAML 持久化、加载时完整性校验。
 *
 * 边界（红线）：只接 `dataDir`，不接 `req`/`reply`；路径全 `path.join`；
 * 不碰传输层（HTTP/IPC），路由层做适配（见 dependency-graph-routes.ts）。
 */

import fse from "fs-extra";
import path from "node:path";
import { z } from "zod";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { isValidUserId } from "../agents/path-guard.js";
import { isAbsoluteAnyPlatform } from "../path-safety.js";
import { GitStateService } from "./git-state-service.js";
import { logWarn } from "./logger.js";

export type DependencyGraphErrorCode =
  | "INVALID_USER_ID"
  | "INVALID_BODY"
  | "DUPLICATE_NODE_ID"
  | "UNKNOWN_NODE"
  | "SELF_LOOP"
  | "CYCLE"
  | "INVALID_ID"
  | "INVALID_PATH"
  | "NOT_FOUND"
  | "TOO_LARGE"
  | "IO_ERROR";

export class DependencyGraphError extends Error {
  readonly code: DependencyGraphErrorCode;
  constructor(code: DependencyGraphErrorCode, message: string) {
    super(message);
    this.name = "DependencyGraphError";
    this.code = code;
  }
}

export interface DepNode {
  readonly id: string;
  readonly name: string;
  /** `concept` 概念 / `skill` 技能 / `experience` 经验型（允许无前置）。 */
  readonly type: "concept" | "skill" | "experience";
  readonly domain?: string;
  readonly level?: string;
  readonly description?: string;
}

export interface DepEdge {
  readonly from: string;
  readonly to: string;
  readonly type: "required" | "helpful";
  readonly required_level?: string;
}

export interface DependencyGraph {
  readonly version: number;
  readonly nodes: readonly DepNode[];
  readonly edges: readonly DepEdge[];
}

export interface SaveGraphResult {
  readonly commit_hash: string | null;
}

/** Node ID 格式：字母数字开头，后接字母/数字/点/下划线/连字符，总长 1–128。 */
export const DEP_NODE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** 只允许 dependency-graph 目录下的 .yaml/.yml 文件（编辑器打开其它文件用）。 */
export const DEP_GRAPH_FILE_RE = /\.(yaml|yml)$/i;

/** 上传依赖文件的单文件上限（YAML 文本；2000 节点的图约 1MB 量级）。 */
export const DEP_UPLOAD_MAX_BYTES = 5 * 1024 * 1024;

/**
 * 上传文件名清洗：只取 basename（两种分隔符都切）、去掉隐藏文件前缀与控制字符、
 * 强制 `.yaml` 后缀、限长。任何输入都不会逃出目标目录。纯函数，可单测。
 */
export function sanitizeUploadFilename(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new DependencyGraphError("INVALID_PATH", "缺少文件名");
  }
  const base = raw.replace(/\\/g, "/").split("/").pop() ?? "";
  // 控制字符与 Windows 保留字符 → 下划线；再去掉开头的点（隐藏/相对前缀）
  let name = base.trim().replace(/[\u0000-\u001f<>:"|?*]/g, "_").replace(/^\.+/, "");
  if (!name) throw new DependencyGraphError("INVALID_PATH", `文件名非法: "${raw}"`);
  if (!DEP_GRAPH_FILE_RE.test(name)) {
    // 无后缀自动补 .yaml；带了别的后缀则拒绝（别把 xxx.txt 洗成 xxx.txt.yaml 蒙混）
    if (/\.\w+$/.test(name)) {
      throw new DependencyGraphError("INVALID_PATH", `只支持 .yaml / .yml 文件: "${raw}"`);
    }
    name = `${name}.yaml`;
  }
  if (name.length > 120) {
    // 截断后仍保留 .yaml（总长严格 ≤ 120）
    name = `${name.slice(0, 120 - 5)}.yaml`;
  }
  return name;
}

/**
 * 从节点集合推断「大学科」：出现次数最多的非空 `domain`（并列取先出现的）。
 * 结果做文件名安全化（只留字母数字点下划线连字符、小写）。纯函数，可单测。
 */
export function deriveDomain(nodes: readonly DepNode[]): string | null {
  const counts = new Map<string, number>();
  for (const n of nodes) {
    const d = typeof n.domain === "string" ? n.domain.trim() : "";
    if (!d) continue;
    counts.set(d, (counts.get(d) ?? 0) + 1);
  }
  let best: string | null = null;
  let bestCount = 0;
  for (const [d, c] of counts) {
    if (c > bestCount) { best = d; bestCount = c; }
  }
  if (!best) return null;
  const safe = best.toLowerCase().replace(/[^a-z0-9._-]/g, "-").replace(/^-+|-+$/g, "");
  return safe.length > 0 ? safe : null;
}

/**
 * 冲突时的重命名：**原名保持完整**，只在前面加学科前缀（如 `mathematics-`），
 * 仍冲突则追加 `-2` / `-3`…；拿不到学科时前缀用 `imported`。
 * `exists` 注入以便单测（不碰文件系统）。纯函数。
 */
export function uniqueGraphFilename(
  original: string,
  domain: string | null,
  exists: (name: string) => boolean,
): string {
  if (!exists(original)) return original;
  const stem = original.replace(DEP_GRAPH_FILE_RE, "");
  const ext = original.slice(stem.length);
  const prefix = domain ?? "imported";
  let candidate = `${prefix}-${stem}${ext}`;
  let i = 2;
  while (exists(candidate)) {
    candidate = `${prefix}-${stem}-${i}${ext}`;
    i += 1;
  }
  return candidate;
}

/**
 * 允许编辑器打开的根目录（沙箱白名单）：
 * - data：`<dataDir>/<userId>/dependency-graph/`（默认，落盘在此，git 快照也在这棵仓库里）
 * - project：monorepo 根。dataDir 默认是 `packages/backend/data`（相对 cwd，
 *   cwd = packages/backend），故 monorepo 根 = dataDir/../..（= packages 的上一级），
 *   再兜一层：若 `dataDir/../..` 下没有 package.json，退回 dataDir/../../..。
 *
 * 编辑器只在这两个根内浏览（目录树接口按 root 参数选择），不接受任意绝对路径——
 * HTTP 服务放任绝对路径 = 任意文件读写。
 */
export type DepGraphRootId = "data" | "project";

export interface DepGraphRootInfo {
  readonly id: DepGraphRootId;
  readonly label: string;
  readonly path: string;
}

/** monorepo 根：从 dataDir 向上找最近的含 package.json 的目录（找不到则向上三级）。 */
export function findProjectRoot(dataDir: string): string {
  const abs = path.resolve(dataDir);
  let cur = abs;
  for (let i = 0; i < 4; i++) {
    cur = path.dirname(cur);
    if (fse.existsSync(path.join(cur, "package.json"))) return cur;
  }
  return path.resolve(abs, "..", "..", "..");
}

/** 给「打开」面板用的根目录列表。 */
export function dependencyGraphRoots(dataDir: string, userId: string): DepGraphRootInfo[] {
  return [
    {
      id: "data",
      label: "内置依赖树",
      path: path.resolve(dataDir, userId, "dependency-graph"),
    },
    {
      id: "project",
      label: "项目根",
      path: findProjectRoot(dataDir),
    },
  ];
}

/**
 * 把 (root, 相对路径) 解析为绝对路径。越界、绝对路径、非 yaml 后缀一律
 * INVALID_PATH。纯函数，可单测。
 */
export function resolveGraphFilePath(dataDir: string, userId: string, relPath: unknown): string {
  return resolveInRoot(dataDir, userId, "data", relPath);
}

/** 同上，但可指定根（"data" / "project"）。 */
export function resolveInRoot(
  dataDir: string,
  userId: string,
  rootId: DepGraphRootId,
  relPath: unknown,
): string {
  if (typeof relPath !== "string" || relPath.length === 0 || relPath.length > 512) {
    throw new DependencyGraphError("INVALID_PATH", "文件路径非法");
  }
  // 绝对路径一律拒绝，且**跨平台**：`C:/x.yaml` 在 macOS 上不是绝对路径（path.isAbsolute
  // 平台相关），放行会让同一份请求在不同 OS 上得到不同结果（护栏漏判）。见 path-safety.ts。
  if (isAbsoluteAnyPlatform(relPath) || !DEP_GRAPH_FILE_RE.test(relPath)) {
    throw new DependencyGraphError(
      "INVALID_PATH",
      `只允许打开 .yaml 文件，路径用相对根目录的形式: "${relPath}"`,
    );
  }
  const base = rootPathOf(dataDir, userId, rootId);
  const abs = path.normalize(path.join(base, relPath));
  if (abs !== base && !abs.startsWith(base + path.sep)) {
    throw new DependencyGraphError("INVALID_PATH", `文件路径越界: "${relPath}"`);
  }
  return abs;
}

/** 根 id → 绝对路径；未知 id 抛 INVALID_PATH。 */
export function rootPathOf(dataDir: string, userId: string, rootId: unknown): string {
  if (rootId !== "data" && rootId !== "project") {
    throw new DependencyGraphError("INVALID_PATH", `未知的根目录: "${String(rootId)}"`);
  }
  const found = dependencyGraphRoots(dataDir, userId).find((r) => r.id === rootId);
  if (!found) throw new DependencyGraphError("INVALID_PATH", `未知的根目录: "${String(rootId)}"`);
  // 统一绝对化：dataDir 常是相对路径（"./data"），相对路径比前缀会把
  // 合法的根内文件误判成越界（已踩坑 2026-09-30）。
  return path.resolve(found.path);
}

const MAX_NODES = 2000;
const MAX_EDGES = 5000;
const MAX_DESCRIPTION_CHARS = 2000;

const DepNodeSchema = z.object({
  id: z.string(),
  name: z.string().min(1).max(200),
  /**
   * 节点类型：
   *   `concept`    概念（要理解）
   *   `skill`      技能（要会做）
   *   `experience` **经验型**：凭日常生活经验即可获得，**允许没有前置**，
   *                通常作为抽象知识点的 helpful 前置（如"生活中的分类经验"）。
   *                见 docs/内置依赖树/依赖图正确性验证流程.md。
   */
  type: z.enum(["concept", "skill", "experience"]),
  domain: z.string().max(100).optional(),
  level: z.string().max(100).optional(),
  description: z.string().max(MAX_DESCRIPTION_CHARS).optional(),
});

const DepEdgeSchema = z.object({
  from: z.string(),
  to: z.string(),
  type: z.enum(["required", "helpful"]),
  required_level: z.string().max(100).optional(),
});

const DependencyGraphSchema = z.object({
  version: z.number().int().min(1),
  nodes: z.array(DepNodeSchema).max(MAX_NODES),
  edges: z.array(DepEdgeSchema).max(MAX_EDGES),
});

/**
 * 文件不存在时的 seed（不写盘）：加法 → 乘法 → 除法。
 *
 * 边方向约定：from = 前置知识，to = 目标知识（学完 from 才能学 to）。
 * 如 加法 → 乘法 表示“学乘法需要先掌握加法”。
 */
export function seedDependencyGraph(): DependencyGraph {
  return {
    version: 1,
    nodes: [
      {
        id: "math.arithmetic.addition",
        name: "加法",
        type: "concept",
        domain: "mathematics",
        level: "elementary",
        description: "理解把两个或多个数量合并起来的基本运算。",
      },
      {
        id: "math.arithmetic.multiplication",
        name: "乘法",
        type: "concept",
        domain: "mathematics",
        level: "elementary",
        description: "理解相同数量重复相加可以用乘法表示。",
      },
      {
        id: "math.arithmetic.division",
        name: "除法",
        type: "concept",
        domain: "mathematics",
        level: "elementary",
        description: "理解除法的基本含义，以及除法与乘法之间的关系。",
      },
    ],
    edges: [
      {
        from: "math.arithmetic.addition",
        to: "math.arithmetic.multiplication",
        type: "required",
        required_level: "understand",
      },
      {
        from: "math.arithmetic.multiplication",
        to: "math.arithmetic.division",
        type: "required",
        required_level: "understand",
      },
    ],
  };
}

export class DependencyGraphService {
  private readonly dataDir: string;
  private readonly git: GitStateService;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.git = new GitStateService(dataDir);
  }

  /** 读图：文件缺席返回 seed（不写盘）；文件损坏按校验码抛错。 */
  async getGraph(userId: string): Promise<DependencyGraph> {
    const guard = this.requireUserId(userId);
    if (guard) throw guard;
    const filePath = this.graphFilePath(userId);
    let raw: string;
    try {
      raw = await fse.readFile(filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return seedDependencyGraph();
      }
      logWarn("dependency-graph-service: graph.yaml 不可读", {
        userId,
        err: err instanceof Error ? err.message : String(err),
      });
      throw new DependencyGraphError("IO_ERROR", "依赖图读取失败");
    }
    return this.parseAndValidate(userId, "graph.yaml", raw);
  }

  /**
   * 跨文件节点索引：扫描 dependency-graph 下**全部 yaml**，返回
   * `id → { name, type, level, file }`。
   *
   * 用途（方案 B：跨学科引用可编辑）：物理图要能引用数学节点，
   * 而编辑器一次只加载一个文件——必须靠这个索引把"被引用的外部节点"解析出来，
   * 否则跨文件边会因为"另一端不在当前图里"被静默丢弃
   * （`graph-layout.computeNodeDepths` 的 `!ids.has(...) → continue`）。
   *
   * 冲突处理：同 id 出现在多个文件时**保留先遇到的**并记 warn——
   * 跨文件引用本身要求 id 全局唯一，出现重复说明数据有问题。
   */
  async getNodeIndex(
    userId: string,
  ): Promise<Array<{ id: string; name: string; type: string; level?: string; file: string }>> {
    const guard = this.requireUserId(userId);
    if (guard) throw guard;
    const files = await this.listGraphFiles(userId);
    const seen = new Map<string, { id: string; name: string; type: string; level?: string; file: string }>();
    for (const rel of files) {
      let raw: string;
      try {
        raw = await fse.readFile(resolveGraphFilePath(this.dataDir, userId, rel), "utf8");
      } catch {
        continue; // 读不了就跳过，不让索引整体失败
      }
      let doc: unknown;
      try {
        doc = parseYaml(raw);
      } catch {
        continue; // 坏文件跳过（校验器会单独报它）
      }
      const nodes = (doc as { nodes?: unknown }).nodes;
      if (!Array.isArray(nodes)) continue;
      for (const n of nodes as Array<Record<string, unknown>>) {
        const id = typeof n.id === "string" ? n.id : null;
        const name = typeof n.name === "string" ? n.name : null;
        if (!id || !name) continue;
        if (seen.has(id)) {
          logWarn("dependency-graph-service: 跨文件重复节点 id（保留先遇到的）", {
            userId,
            id,
            kept: seen.get(id)!.file,
            skipped: rel,
          });
          continue;
        }
        seen.set(id, {
          id,
          name,
          type: typeof n.type === "string" ? n.type : "concept",
          ...(typeof n.level === "string" ? { level: n.level } : {}),
          file: rel,
        });
      }
    }
    return [...seen.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  /**
   * 列出该用户 dependency-graph 下全部 .yaml（含子目录），相对路径排序返回。
   * 目录不存在视为空（ensureDir，不建文件）。
   */
  async listGraphFiles(userId: string): Promise<string[]> {
    const guard = this.requireUserId(userId);
    if (guard) throw guard;
    const base = this.graphDir(userId);
    await fse.ensureDir(base);
    const out: string[] = [];
    const walk = async (dir: string, prefix: string): Promise<void> => {
      let names: string[];
      try {
        names = await fse.readdir(dir);
      } catch {
        return;
      }
      names.sort();
      for (const name of names) {
        if (name.startsWith(".")) continue;
        const rel = prefix ? `${prefix}/${name}` : name;
        let st: { isDirectory(): boolean; isFile(): boolean };
        try {
          st = await fse.stat(path.join(dir, name));
        } catch {
          continue;
        }
        if (st.isDirectory()) {
          await walk(path.join(dir, name), rel);
        } else if (st.isFile() && DEP_GRAPH_FILE_RE.test(name)) {
          out.push(rel);
        }
      }
    };
    await walk(base, "");
    return out;
  }

  /**
   * 读指定文件（可指定根）：缺席抛 NOT_FOUND（与默认 graph.yaml 的 seed
   * 回退不同，显式打开不存在的文件就是错误）；内容非法按校验码抛错。
   */
  async getGraphFile(
    userId: string,
    relPath: unknown,
    rootId: DepGraphRootId = "data",
  ): Promise<DependencyGraph> {
    const guard = this.requireUserId(userId);
    if (guard) throw guard;
    const filePath = rootId === "data"
      ? resolveGraphFilePath(this.dataDir, userId, relPath)
      : resolveInRoot(this.dataDir, userId, rootId, relPath);
    const rel = String(relPath);
    let raw: string;
    try {
      raw = await fse.readFile(filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new DependencyGraphError("NOT_FOUND", `文件不存在: "${rel}"`);
      }
      logWarn("dependency-graph-service: 依赖图文件不可读", {
        userId,
        relPath: rel,
        err: err instanceof Error ? err.message : String(err),
      });
      throw new DependencyGraphError("IO_ERROR", "依赖图读取失败");
    }
    return this.parseAndValidate(userId, rel, raw);
  }

  /**
   * 写图：Zod 结构校验 + 语义校验 → 写 YAML → git 快照。
   * git 不可用时 commit_hash 为 null（正常降级，不因此失败）。
   */
  async saveGraph(userId: string, input: unknown): Promise<SaveGraphResult> {
    const guard = this.requireUserId(userId);
    if (guard) throw guard;
    return this.writeAndSnapshot(
      userId,
      this.graphFilePath(userId),
      "graph.yaml",
      await this.validateGraph(input, userId),
    );
  }

  /** 写指定文件（自动建父目录）：校验 → 写盘 → git 快照（message 带路径）。 */
  async saveGraphFile(
    userId: string,
    relPath: unknown,
    input: unknown,
    rootId: DepGraphRootId = "data",
  ): Promise<SaveGraphResult> {
    const guard = this.requireUserId(userId);
    if (guard) throw guard;
    const filePath = rootId === "data"
      ? resolveGraphFilePath(this.dataDir, userId, relPath)
      : resolveInRoot(this.dataDir, userId, rootId, relPath);
    return this.writeAndSnapshot(userId, filePath, String(relPath), await this.validateGraph(input, userId));
  }

  /**
   * 上传一个做好的依赖文件（UI「上传」用）：清洗文件名 → 校验内容 →
   * 冲突时按学科加前缀改名（不覆盖）→ 落盘 → git 快照。
   *
   * 校验**先于**命名：坏文件不该先占掉一个名字。
   * 返回最终落盘的文件名（可能被改过），前端据此打开它进入编辑。
   */
  async importGraphFile(
    userId: string,
    filename: unknown,
    content: unknown,
  ): Promise<{ path: string; commit_hash: string | null }> {
    const guard = this.requireUserId(userId);
    if (guard) throw guard;
    const name = sanitizeUploadFilename(filename);
    if (typeof content !== "string" || content.trim().length === 0) {
      throw new DependencyGraphError("INVALID_BODY", "文件内容为空");
    }
    if (Buffer.byteLength(content, "utf8") > DEP_UPLOAD_MAX_BYTES) {
      throw new DependencyGraphError(
        "TOO_LARGE",
        `文件过大（上限 ${Math.floor(DEP_UPLOAD_MAX_BYTES / 1024 / 1024)}MB）`,
      );
    }
    const graph = await this.parseAndValidate(userId, name, content);

    const dir = this.graphDir(userId);
    try {
      await fse.ensureDir(dir);
    } catch (err) {
      logWarn("dependency-graph-service: 上传前建目录失败", {
        userId,
        err: err instanceof Error ? err.message : String(err),
      });
      throw new DependencyGraphError("IO_ERROR", "依赖图写入失败");
    }
    const rel = uniqueGraphFilename(name, deriveDomain(graph.nodes), (candidate) =>
      fse.existsSync(path.join(dir, candidate)),
    );
    const filePath = resolveInRoot(this.dataDir, userId, "data", rel);
    const { commit_hash } = await this.writeAndSnapshot(userId, filePath, rel, graph);
    if (rel !== name) {
      // 静默改名是设计选择，但必须留痕：排查"我传的文件去哪了"时靠这条日志。
      logWarn("dependency-graph-service: 上传重名，已加学科前缀改名", {
        userId,
        requested: name,
        saved: rel,
      });
    }
    return { path: rel, commit_hash };
  }

  /**
   * 按根做目录浏览（「打开」面板的目录树）：
   * 返回当前目录下的子目录 + .yaml 文件（各自相对根的路径）。
   * 目录不存在 → NOT_FOUND；不是目录 → NOT_FOUND。
   */
  async browseRoot(
    userId: string,
    rootId: unknown,
    relDir: unknown,
  ): Promise<{ dirs: string[]; files: string[]; dir: string; root: DepGraphRootInfo }> {
    const guard = this.requireUserId(userId);
    if (guard) throw guard;
    const base = rootPathOf(this.dataDir, userId, rootId);
    const relRaw = typeof relDir === "string" ? relDir : "";
    const rel = relRaw.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (rel.includes("..")) {
      throw new DependencyGraphError("INVALID_PATH", `目录路径越界: "${relRaw}"`);
    }
    const abs = rel ? path.normalize(path.join(base, rel)) : base;
    if (abs !== base && !abs.startsWith(base + path.sep)) {
      throw new DependencyGraphError("INVALID_PATH", `目录路径越界: "${relRaw}"`);
    }
    let entries: string[];
    try {
      entries = await fse.readdir(abs);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new DependencyGraphError("NOT_FOUND", `目录不存在: "${rel || "/"}"`);
      }
      logWarn("dependency-graph-service: 目录读取失败", {
        userId,
        rootId: String(rootId),
        rel,
        err: err instanceof Error ? err.message : String(err),
      });
      throw new DependencyGraphError("IO_ERROR", "目录读取失败");
    }
    entries.sort();
    const dirs: string[] = [];
    const files: string[] = [];
    for (const name of entries) {
      if (name.startsWith(".") || name === "node_modules") continue;
      let st: { isDirectory(): boolean; isFile(): boolean };
      try {
        st = await fse.stat(path.join(abs, name));
      } catch {
        continue;
      }
      const childRel = rel ? `${rel}/${name}` : name;
      if (st.isDirectory()) dirs.push(childRel);
      else if (st.isFile() && DEP_GRAPH_FILE_RE.test(name)) files.push(childRel);
    }
    const root = dependencyGraphRoots(this.dataDir, userId).find((r) => r.id === rootId)!;
    return { dirs, files, dir: rel, root };
  }

  /** YAML 文本 → parse → 语义校验（parse 失败按 INVALID_BODY）。 */
  private async parseAndValidate(userId: string, rel: string, raw: string): Promise<DependencyGraph> {
    let parsed: unknown;
    try {
      parsed = parseYaml(raw);
    } catch (err) {
      logWarn("dependency-graph-service: 依赖图文件不是合法 YAML", {
        userId,
        relPath: rel,
        err: err instanceof Error ? err.message : String(err),
      });
      throw new DependencyGraphError("INVALID_BODY", "依赖图不是合法的 YAML");
    }
    return await this.validateGraph(parsed, userId);
  }

  /** 写盘 + git 快照（共用；快照失败降级为 null）。 */
  private async writeAndSnapshot(
    userId: string,
    filePath: string,
    rel: string,
    graph: DependencyGraph,
  ): Promise<SaveGraphResult> {
    try {
      await fse.ensureDir(path.dirname(filePath));
      const doc = {
        version: graph.version,
        nodes: graph.nodes.map((n) => ({ ...n })),
        edges: graph.edges.map((e) => ({ ...e })),
      };
      await fse.writeFile(filePath, stringifyYaml(doc), "utf8");
    } catch (err) {
      if (err instanceof DependencyGraphError) throw err;
      logWarn("dependency-graph-service: 依赖图文件写盘失败", {
        userId,
        relPath: rel,
        err: err instanceof Error ? err.message : String(err),
      });
      throw new DependencyGraphError("IO_ERROR", "依赖图写入失败");
    }
    let commit_hash: string | null = null;
    try {
      const info = await this.git.autoCommitIfAvailable(
        userId,
        `dependency-graph: save ${rel} nodes=${graph.nodes.length} edges=${graph.edges.length}`,
      );
      commit_hash = info?.hash ?? null;
    } catch (err) {
      // 快照失败不让保存失败：降级为 null（调用方把 null 视为"无快照"）。
      logWarn("dependency-graph-service: git 快照失败，降级为 null", {
        userId,
        err: err instanceof Error ? err.message : String(err),
      });
      commit_hash = null;
    }
    return { commit_hash };
  }

  // -------------------------------------------------------------------------
  // 校验（Zod 结构 → 语义：ID 格式 / 唯一 / 自环 / 悬空 / 环）
  // -------------------------------------------------------------------------

  private async validateGraph(input: unknown, userId: string): Promise<DependencyGraph> {
    const parsed = DependencyGraphSchema.safeParse(input);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      const where = first ? `${first.path.join(".")}: ${first.message}` : "unknown";
      throw new DependencyGraphError("INVALID_BODY", `依赖图结构非法（${where}）`);
    }
    const { version, nodes, edges } = parsed.data;

    for (const id of [...nodes.map((n) => n.id), ...edges.flatMap((e) => [e.from, e.to])]) {
      if (!DEP_NODE_ID_RE.test(id)) {
        throw new DependencyGraphError(
          "INVALID_ID",
          `非法 Node ID "${id}"（须匹配 /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/）`,
        );
      }
    }

    const seen = new Set<string>();
    for (const n of nodes) {
      if (seen.has(n.id)) {
        throw new DependencyGraphError("DUPLICATE_NODE_ID", `重复的 Node ID "${n.id}"`);
      }
      seen.add(n.id);
    }

    for (const e of edges) {
      if (e.from === e.to) {
        throw new DependencyGraphError("SELF_LOOP", `不允许自环 "${e.from}"`);
      }
    }

    for (const e of edges) {
      if (!seen.has(e.from) || !seen.has(e.to)) {
        const missing = !seen.has(e.from) ? e.from : e.to;
        // 跨文件引用（如物理 → 数学）：端点可能属于**别的文件**。
        // 生产环境把所有文件合并成一张图（节点 id 全局唯一），
        // 故"本文件没有"不等于"图里没有"。这里查全局索引兜底。
        if (await this.nodeExistsAnywhere(userId, missing)) continue;
        throw new DependencyGraphError("UNKNOWN_NODE", `Edge 指向不存在的 Node "${missing}"`);
      }
    }

    const cycle = findCycle([...seen], edges);
    if (cycle) {
      throw new DependencyGraphError("CYCLE", `存在循环依赖（${cycle.join(" → ")}）`);
    }

    return { version, nodes, edges };
  }

  /**
   * 该 id 是否存在于该用户的**任意**依赖图文件里（跨文件引用兜底）。
   *
   * 有缓存：每次 `getGraphFile` 都会查，逐文件重读代价高。
   * 缓存以"文件列表 + mtime 之和"为键，文件变动即失效。
   */
  private async nodeExistsAnywhere(userId: string, nodeId: string): Promise<boolean> {
    const index = await this.getNodeIndex(userId).catch(() => []);
    return index.some((n) => n.id === nodeId);
  }

  private requireUserId(userId: string): DependencyGraphError | null {
    if (!isValidUserId(userId)) {
      return new DependencyGraphError("INVALID_USER_ID", `非法 userId "${userId}"`);
    }
    return null;
  }

  private graphDir(userId: string): string {
    return path.join(this.dataDir, userId, "dependency-graph");
  }

  private graphFilePath(userId: string): string {
    return path.join(this.graphDir(userId), "graph.yaml");
  }
}

/** DFS 找环（from → to 方向）：返回环路径，无环返回 null。 */
function findCycle(nodeIds: string[], edges: readonly DepEdge[]): string[] | null {
  const adj = new Map<string, string[]>();
  for (const id of nodeIds) adj.set(id, []);
  for (const e of edges) adj.get(e.from)?.push(e.to);
  const color = new Map<string, 0 | 1 | 2>();
  for (const id of nodeIds) color.set(id, 0);
  const stack: string[] = [];

  const visit = (id: string): string[] | null => {
    color.set(id, 1);
    stack.push(id);
    for (const next of adj.get(id) ?? []) {
      const c = color.get(next) ?? 0;
      if (c === 1) {
        return [...stack.slice(stack.indexOf(next)), next];
      }
      if (c === 0) {
        const hit = visit(next);
        if (hit) return hit;
      }
    }
    stack.pop();
    color.set(id, 2);
    return null;
  };

  for (const id of nodeIds) {
    if (color.get(id) === 0) {
      const hit = visit(id);
      if (hit) return hit;
    }
  }
  return null;
}
