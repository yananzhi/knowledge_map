import type { Transport } from "../transport.js";
import { defaultTransport } from "./transport.js";

// ---------------------------------------------------------------------------
// 内置依赖树（Learning Dependency Graph）前端 API。
// 契约（与后端一致）：
// - GET /api/dependency-graph/:userId → {version, nodes, edges}
// - PUT /api/dependency-graph/:userId body {version, nodes, edges} → {ok, commit_hash}
// 双模式：两端都走 HttpTransport（channelToHttpRequest 把除
// _url/_method/_signal/userId 外的字段打包成 JSON body，见 http-transport.ts）。
// ---------------------------------------------------------------------------

export type DepNodeType = "concept" | "skill";
export type DepEdgeType = "required" | "helpful";

export interface DepNode {
  id: string;
  name: string;
  type: DepNodeType;
  domain?: string;
  level?: string;
  description?: string;
}

export interface DepEdge {
  from: string;
  to: string;
  type: DepEdgeType;
  required_level?: string;
}

export interface DependencyGraph {
  version: number;
  nodes: DepNode[];
  edges: DepEdge[];
}

export interface DependencyGraphSaveResult {
  ok: boolean;
  commit_hash: string | null;
}

function depGraphUrl(userId: string): string {
  return `/api/dependency-graph/${encodeURIComponent(userId)}`;
}

/** GET /api/dependency-graph/:userId */
export async function apiGetDependencyGraph(
  userId: string,
  transport: Transport = defaultTransport(),
): Promise<DependencyGraph> {
  return (await transport.request("dependency-graph:get", {
    _url: depGraphUrl(userId),
    userId,
  })) as DependencyGraph;
}

/**
 * PUT /api/dependency-graph/:userId。
 * version/nodes/edges 直接平铺进 params（仿照 apiWriteSkill 的 _method 写法）——
 * HttpTransport 会把 version/nodes/edges 打包成 JSON body。
 */
export async function apiSaveDependencyGraph(
  userId: string,
  graph: DependencyGraph,
  transport: Transport = defaultTransport(),
): Promise<DependencyGraphSaveResult> {
  return (await transport.request("dependency-graph:save", {
    _url: depGraphUrl(userId),
    _method: "PUT",
    userId,
    version: graph.version,
    nodes: graph.nodes,
    edges: graph.edges,
  })) as DependencyGraphSaveResult;
}

/** 上传结果：path 是**最终落盘的文件名**（重名时已加学科前缀改名）。 */
export interface DependencyGraphUploadResult {
  ok: boolean;
  path: string;
  commit_hash: string | null;
}

/** 把 transport 的 `Request failed: 4xx {json}` 还原成后端的中文错误文案。 */
function uploadErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const m = /Request failed:\s*\d{3}\s*([\s\S]*)/.exec(raw);
  if (!m) return raw;
  const body = (m[1] ?? "").trim();
  try {
    const parsed = JSON.parse(body) as { error?: unknown };
    if (typeof parsed.error === "string" && parsed.error.length > 0) return parsed.error;
  } catch {
    /* 非 JSON 错误体：保留原文 */
  }
  return body || raw;
}

/**
 * POST /api/dependency-graph/:userId/upload —— 上传一个做好的依赖文件。
 * 内容是纯文本 YAML（走 JSON body，不需要 multipart）；重名由后端静默改名。
 */
export async function apiUploadDependencyGraph(
  userId: string,
  filename: string,
  content: string,
  transport: Transport = defaultTransport(),
): Promise<DependencyGraphUploadResult> {
  try {
    return (await transport.request("dependency-graph:upload", {
      _url: `${depGraphUrl(userId)}/upload`,
      _method: "POST",
      userId,
      filename,
      content,
    })) as DependencyGraphUploadResult;
  } catch (err) {
    throw new Error(uploadErrorMessage(err));
  }
}

/** GET /api/dependency-graph/:userId/files → 相对路径列表（含子目录）。 */
export async function apiListDependencyGraphFiles(
  userId: string,
  transport: Transport = defaultTransport(),
): Promise<string[]> {
  const res = (await transport.request("dependency-graph:list", {
    _url: `${depGraphUrl(userId)}/files`,
    userId,
  })) as { files: string[] };
  return res.files;
}

/** 跨文件节点索引里的一条（方案 B：解析"被引用的外部节点"）。 */
export interface DepNodeIndexEntry {
  id: string;
  name: string;
  type: string;
  level?: string;
  /** 该节点所属文件的相对路径（如 `mathematics/mathematics.yaml`）。 */
  file: string;
}

/**
 * GET /api/dependency-graph/:userId/node-index
 *
 * 扫描**全部** yaml 返回 `id → 节点` 索引。编辑器一次只加载一个文件，
 * 靠这个索引才能把"物理引用的数学节点"解析出来——否则跨文件边会被
 * 布局静默丢弃（见 components/DependencyGraph/cross-subject.ts）。
 */
export async function apiGetDependencyGraphNodeIndex(
  userId: string,
  transport: Transport = defaultTransport(),
): Promise<DepNodeIndexEntry[]> {
  const res = (await transport.request("dependency-graph:node-index", {
    _url: `${depGraphUrl(userId)}/node-index`,
    userId,
  })) as { nodes: DepNodeIndexEntry[] };
  return res.nodes;
}

/** 可浏览的根目录（「打开」面板的目录树起点）。 */
export type DepGraphRootId = "data" | "project";

export interface DepGraphRootInfo {
  id: DepGraphRootId;
  label: string;
  path: string;
}

export interface DepGraphBrowseResult {
  dirs: string[];
  files: string[];
  /** 当前目录（相对根的路径，根为 ""）。 */
  dir: string;
  root: DepGraphRootInfo;
}

/** GET /api/dependency-graph/:userId/roots */
export async function apiListDependencyGraphRoots(
  userId: string,
  transport: Transport = defaultTransport(),
): Promise<DepGraphRootInfo[]> {
  const res = (await transport.request("dependency-graph:roots", {
    _url: `${depGraphUrl(userId)}/roots`,
    userId,
  })) as { roots: DepGraphRootInfo[] };
  return res.roots;
}

/** GET /api/dependency-graph/:userId/browse?root=&dir= */
export async function apiBrowseDependencyGraphRoot(
  userId: string,
  rootId: DepGraphRootId,
  dir: string,
  transport: Transport = defaultTransport(),
): Promise<DepGraphBrowseResult> {
  const qs = `root=${encodeURIComponent(rootId)}&dir=${encodeURIComponent(dir)}`;
  return (await transport.request("dependency-graph:browse", {
    _url: `${depGraphUrl(userId)}/browse?${qs}`,
    userId,
    root: rootId,
    dir,
  })) as DepGraphBrowseResult;
}

/** GET /api/dependency-graph/:userId/file?path=<rel>（缺席 404，不回退 seed）。 */
export async function apiGetDependencyGraphFile(
  userId: string,
  relPath: string,
  rootId: DepGraphRootId = "data",
  transport: Transport = defaultTransport(),
): Promise<DependencyGraph> {
  const qs = `path=${encodeURIComponent(relPath)}&root=${encodeURIComponent(rootId)}`;
  return (await transport.request("dependency-graph:getFile", {
    _url: `${depGraphUrl(userId)}/file?${qs}`,
    userId,
    path: relPath,
    root: rootId,
  })) as DependencyGraph;
}

/**
 * PUT /api/dependency-graph/:userId/file。
 * path/root/version/nodes/edges 平铺进 params → JSON body；自动建父目录 + 快照。
 */
export async function apiSaveDependencyGraphFile(
  userId: string,
  relPath: string,
  graph: DependencyGraph,
  rootId: DepGraphRootId = "data",
  transport: Transport = defaultTransport(),
): Promise<DependencyGraphSaveResult> {
  return (await transport.request("dependency-graph:saveFile", {
    _url: `${depGraphUrl(userId)}/file`,
    _method: "PUT",
    userId,
    path: relPath,
    root: rootId,
    version: graph.version,
    nodes: graph.nodes,
    edges: graph.edges,
  })) as DependencyGraphSaveResult;
}
