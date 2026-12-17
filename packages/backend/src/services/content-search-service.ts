/**
 * ContentSearchService — 节点正文内容全文检索。
 *
 * 索引策略（2026-09-23，见 plan/tmp/2026-09-23-search-index-cache-recheck.md）：
 * - 进程内缓存 MiniSearch 实例，键 = dataDir + userId（service 层模块级单例，
 *   HTTP 与桌面端共用）；有效性用 node.json + 全部 html 文件的 (mtimeMs,size)
 *   指纹自校验——命中则只剩查询，未命中则全量重建。无跨层标脏钩子、无落盘、
 *   无增量 add/remove（语料超阈值再优化）。
 * - 数据源：MapService.readFullMap 拿到所有 nodeId + html_files，逐文件读 + 提取纯文本。
 * - 中文分词：minisearch 默认按非字母数字切词，中文整段当一个 token，长段落搜"分数"
 *   命中不了。用 2-gram processTerm 把中文连续段切成单字 + 滑动 2-gram。
 * - 友好布尔：mode = all(AND) / any(OR) / exact(整句单 token)。
 * - snippet：命中词前后各 ~30 字，命中词用 {{hit}}...{{/hit}} 标记，前端转高亮。
 */

import path from "node:path";
import fse from "fs-extra";
import MiniSearch from "minisearch";
import type { MapService } from "./map-service.js";
import { extractSearchableMarkdown, extractSearchableText } from "./content-extract.js";
import { isValidUserId, validateSafePath } from "../agents/path-guard.js";
import { logWarn } from "./logger.js";

export type SearchMode = "all" | "any" | "exact";

export interface ContentSearchResult {
  nodeId: string;
  htmlFile: string;
  title: string;
  /** 面包屑路径（沿 parent 回溯），如 "数学 > 代数 > 分数" */
  breadcrumb: string;
  /** 命中片段，命中词用 {{hit}}...{{/hit}} 标记 */
  snippet: string;
  score: number;
}

interface IndexedDoc {
  /** 唯一 id = nodeId|htmlFile，避免同节点多 html 文件冲突 */
  id: string;
  nodeId: string;
  htmlFile: string;
  title: string;
  headings: string;
  body: string;
}

interface SearchableMapNode {
  html_files?: string[];
  has_note?: boolean;
  label?: string;
}

const MAX_RESULTS = 20;
const SNIPPET_RADIUS = 30;

/**
 * 进程内索引缓存：键 = dataDir + userId。MiniSearch 实例只读复用是安全的
 * （search() 同步执行不变更索引）；并发 miss 时各自重建、后写者胜，无害。
 */
interface SearchIndexCacheEntry {
  fingerprint: string;
  ms: MiniSearch<IndexedDoc>;
}

const searchIndexCache = new Map<string, SearchIndexCacheEntry>();

const searchIndexCacheStats = { hits: 0, misses: 0, rebuilds: 0 };

/** 缓存用户数上限（FIFO 淘汰最老），防多用户内存无界增长。 */
const MAX_SEARCH_INDEX_CACHE_ENTRIES = 50;

/** 清空索引缓存与计数（测试隔离用）。 */
export function clearSearchIndexCache(): void {
  searchIndexCache.clear();
  searchIndexCacheStats.hits = 0;
  searchIndexCacheStats.misses = 0;
  searchIndexCacheStats.rebuilds = 0;
}

/** 缓存命中统计（测试断言 + 日后 debug 可观测）。 */
export function getSearchIndexCacheStats(): {
  hits: number;
  misses: number;
  rebuilds: number;
  entries: number;
} {
  return {
    hits: searchIndexCacheStats.hits,
    misses: searchIndexCacheStats.misses,
    rebuilds: searchIndexCacheStats.rebuilds,
    entries: searchIndexCache.size,
  };
}

/**
 * 中文 2-gram 分词器：minisearch processTerm 用。
 * - 连续中文段：切单字 + 滑动 2-gram（"分数运算" → 分/数/算/分数/数算/运算）
 * - 非中文（英文/数字）：按非字母数字切，保留原 token，小写化
 * 这样长段落里的"分数"子串能被 2-gram 命中，绕开 minisearch 默认中文整段单 token 的缺陷。
 */
function tokenizeChinese(text: string): string[] {
  if (!text) return [];
  const tokens: string[] = [];
  // 按"中文段 / 非中文段"交替切分
  const segments = text.split(/([一-鿿]+)/u);
  for (const seg of segments) {
    if (!seg) continue;
    if (/[一-鿿]/u.test(seg)) {
      // 中文段：单字 + 2-gram
      const chars = [...seg];
      for (let i = 0; i < chars.length; i++) {
        tokens.push(chars[i]);
        if (i + 1 < chars.length) tokens.push(chars[i] + chars[i + 1]);
      }
    } else {
      // 非中文段：按非字母数字切，小写
      const parts = seg.toLowerCase().split(/[^a-z0-9]+/i).filter(Boolean);
      tokens.push(...parts);
    }
  }
  return tokens;
}

/** 构造面包屑：沿 parent 链向上回溯。 */
function buildBreadcrumb(
  nodes: Record<string, { label?: string; parent?: string }>,
  nodeId: string,
): string {
  const parts: string[] = [];
  let current: string | undefined = nodeId;
  const visited = new Set<string>();
  while (current && !visited.has(current)) {
    visited.add(current);
    const node: { label?: string; parent?: string } | undefined = nodes[current];
    if (!node) break;
    parts.unshift(node.label ?? current);
    current = node.parent;
  }
  return parts.join(" > ");
}

/** 从正文生成命中片段，命中词用 {{hit}}...{{/hit}} 标记。 */
function buildSnippet(body: string, queryLower: string, _mode: SearchMode): string {
  if (!body) return "";
  const lowerBody = body.toLowerCase();
  // 用查询的第一个有效 token 定位命中位置（足够给用户看上下文）
  const needle = queryLower.trim().split(/\s+/)[0];
  if (!needle) return body.slice(0, SNIPPET_RADIUS * 2);
  const idx = lowerBody.indexOf(needle);
  if (idx === -1) {
    // 2-gram 切词后命中，但原始 needle 可能不在 body（如查 2-gram "分数" 但 body 是长串）
    // 退化：返回开头
    return body.slice(0, SNIPPET_RADIUS * 2);
  }
  const start = Math.max(0, idx - SNIPPET_RADIUS);
  const end = Math.min(body.length, idx + needle.length + SNIPPET_RADIUS);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < body.length ? "…" : "";
  const matched = body.slice(idx, idx + needle.length);
  return `${prefix}${body.slice(start, idx)}{{hit}}${matched}{{/hit}}${body.slice(idx + needle.length, end)}${suffix}`;
}

export class ContentSearchService {
  constructor(
    private readonly mapService: MapService,
    private readonly dataDir: string,
  ) {}

  async search(userId: string, query: string, mode: SearchMode): Promise<ContentSearchResult[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];

    if (!isValidUserId(userId)) {
      logWarn("content-search: invalid userId", { userId });
      return [];
    }

    // 1. 拿到所有节点 + html_files（breadcrumb 每次都用新鲜结构现算，不会过期）
    const fullMap = await this.mapService.readFullMap(userId);
    const nodes = fullMap.nodes;

    // 2. mtime 指纹命中则复用索引实例（只剩查询），未命中则全量重建。
    const fingerprint = await this.computeFingerprint(userId, nodes);
    const cacheKey = `${this.dataDir}${userId}`;
    const cached = searchIndexCache.get(cacheKey);
    let ms: MiniSearch<IndexedDoc> | null;
    if (cached && cached.fingerprint === fingerprint) {
      searchIndexCacheStats.hits++;
      ms = cached.ms;
    } else {
      searchIndexCacheStats.misses++;
      ms = await this.buildIndex(userId, nodes);
      if (ms === null) return [];
      searchIndexCacheStats.rebuilds++;
      if (!searchIndexCache.has(cacheKey) && searchIndexCache.size >= MAX_SEARCH_INDEX_CACHE_ENTRIES) {
        const oldestKey = searchIndexCache.keys().next();
        if (!oldestKey.done) searchIndexCache.delete(oldestKey.value);
      }
      searchIndexCache.set(cacheKey, { fingerprint, ms });
    }

    // 3. 按 mode 构造查询
    const results = this.runQuery(ms, trimmed, mode);
    if (results.length === 0) return [];

    // 4. 转 ContentSearchResult，取 Top 20
    const out: ContentSearchResult[] = [];
    for (const r of results.slice(0, MAX_RESULTS)) {
      const doc = r as unknown as { nodeId: string; htmlFile: string; title: string; body: string };
      out.push({
        nodeId: doc.nodeId,
        htmlFile: doc.htmlFile,
        title: doc.title,
        breadcrumb: buildBreadcrumb(nodes, doc.nodeId),
        snippet: buildSnippet(doc.body, trimmed.toLowerCase(), mode),
        score: r.score,
      });
    }
    return out;
  }

  /**
   * mtime 指纹：node.json + 全部经路径防护的 html 文件，任一新增/修改/删除即失效。
   * node.json 纳入指纹的原因：move/改 label 只动 node.json，breadcrumb 必须跟着新鲜。
   */
  private async computeFingerprint(
    userId: string,
    nodes: Record<string, SearchableMapNode>,
  ): Promise<string> {
    const targets: Array<{ rel: string; abs: string }> = [];
    for (const [nodeId, node] of Object.entries(nodes)) {
      if (nodeId === "root") continue;
      targets.push({
        rel: `nodes/${nodeId}/node.json`,
        abs: path.join(this.dataDir, userId, "nodes", nodeId, "node.json"),
      });
      const htmlFiles = node.html_files ?? [];
      for (const htmlFile of htmlFiles) {
        const relativePath = path.join("nodes", nodeId, htmlFile);
        if (!validateSafePath(this.dataDir, userId, relativePath, "read").safe) continue;
        targets.push({ rel: relativePath, abs: path.join(this.dataDir, userId, relativePath) });
      }
      if (node.has_note) {
        const relativePath = path.join("nodes", nodeId, "note.md");
        if (validateSafePath(this.dataDir, userId, relativePath, "read").safe) {
          targets.push({ rel: relativePath, abs: path.join(this.dataDir, userId, relativePath) });
        }
      }
    }
    const segments = await Promise.all(
      targets.map(async (t) => {
        try {
          const st = await fse.stat(t.abs);
          // mtime 取整到毫秒：亚毫秒位是 double 浮点噪声（stat→utimes 往返都保不住），
          // 取整后 utimes 毫秒级恢复即精确命中；同毫秒同大小的连续重写理论上会漏检，
          // 概率可忽略（且后果只是 stale 到下一次变更）。
          return `${t.rel}:${Math.floor(st.mtimeMs)}:${st.size}`;
        } catch {
          return `${t.rel}:missing`;
        }
      }),
    );
    return segments.join("|");
  }

  /**
   * 全量重建 MiniSearch 索引（缓存 miss 路径，与旧"每次重建"逻辑逐行一致）。
   * 无可索引文档时返回 null（调用方回 []，不缓存空索引）。
   */
  private async buildIndex(
    userId: string,
    nodes: Record<string, SearchableMapNode>,
  ): Promise<MiniSearch<IndexedDoc> | null> {
    // 逐文件读 HTML + 提取文本，建索引文档
    const docs: IndexedDoc[] = [];
    for (const [nodeId, node] of Object.entries(nodes)) {
      if (nodeId === "root") continue;
      const htmlFiles = node.html_files ?? [];
      for (const htmlFile of htmlFiles) {
        const relativePath = path.join("nodes", nodeId, htmlFile);
        const guardResult = validateSafePath(this.dataDir, userId, relativePath, "read");
        if (!guardResult.safe) {
          logWarn("content-search: path guard rejected", { userId, nodeId, htmlFile });
          continue;
        }
        const fullPath = path.join(this.dataDir, userId, relativePath);
        let html: string;
        try {
          html = await fse.readFile(fullPath, "utf-8");
        } catch (err) {
          logWarn("content-search: skipping unreadable html", { userId, nodeId, htmlFile, err: err instanceof Error ? err.message : String(err) });
          continue;
        }
        const { title, headings, body } = extractSearchableText(html);
        docs.push({
          id: `${nodeId}|${htmlFile}`,
          nodeId,
          htmlFile,
          title,
          headings,
          body,
        });
      }
      if (node.has_note) {
        const relativePath = path.join("nodes", nodeId, "note.md");
        const guardResult = validateSafePath(this.dataDir, userId, relativePath, "read");
        if (!guardResult.safe) {
          logWarn("content-search: note path guard rejected", { userId, nodeId });
          continue;
        }
        const fullPath = path.join(this.dataDir, userId, relativePath);
        try {
          const markdown = await fse.readFile(fullPath, "utf-8");
          const extracted = extractSearchableMarkdown(markdown, node.label ?? "");
          docs.push({
            id: `${nodeId}|note.md`,
            nodeId,
            htmlFile: "note.md",
            title: node.label ?? extracted.title ?? nodeId,
            headings: extracted.headings,
            body: extracted.body,
          });
        } catch (err) {
          logWarn("content-search: skipping unreadable note markdown", {
            userId,
            nodeId,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    if (docs.length === 0) return null;

    // 建 minisearch（字段加权：title > headings > body），中文 2-gram 分词
    const ms = new MiniSearch<IndexedDoc>({
      fields: ["title", "headings", "body"],
      storeFields: ["nodeId", "htmlFile", "title", "body"],
      searchOptions: {
        // prefix 允许前缀匹配（输入"分"能命中"分数"）
        prefix: true,
        fuzzy: 0.2,
      },
      processTerm: (term) => {
        // minisearch 默认用 term 本身做 key，中文需要先切词再分别索引。
        // 但 processTerm 返回单个 string，无法直接返回多 token。
        // 因此这里用 2-gram 拼成空格分隔串，让 minisearch 按 tokenize 进一步切。
        const tokens = tokenizeChinese(term);
        return tokens.join(" ");
      },
      tokenize: (text) => {
        // 对索引文档：用同样的中文 2-gram 分词
        return tokenizeChinese(text);
      },
    });

    // 手动注入权重：title 命中应高于 body。minisearch 用 boost 字段。
    // 通过两次 add + 字段权重实现：用 extractField + 权重在 searchOptions.combineWith 之前更简单，
    // 这里用 fields 默认权重 + 额外把 title/headings 内容也拼进一个加权 body 不优雅，
    // 改用 searchOptions 的 boost per-term 实现。但 minisearch boost 在 search 时按 term 传。
    // 简化：靠字段顺序 + storeFields，标题命中天然 score 高（title 短，TF 高）。
    ms.addAll(docs);
    return ms;
  }

  /** 按 mode 跑 minisearch 查询。 */
  private runQuery(ms: MiniSearch<IndexedDoc>, query: string, mode: SearchMode): Array<{ id: string; score: number; terms: string[] }> {
    if (mode === "exact") {
      // 整句：不切词，作为一个 term 查（中文靠 2-gram processTerm 切，整句会切成多个 2-gram token）
      // exact 语义=连续出现，用 AND 全部 2-gram token，且用 phrase 不可行（minisearch 无 phrase），
      // 退化为：对该整句切出的所有 2-gram 做 AND，配合 prefix=false 提高精确度。
      const tokens = tokenizeChinese(query);
      if (tokens.length === 0) return [];
      const queries = tokens.map((t) => ({ queries: [t], combineWith: "AND" as const }));
      // 多个 term AND：minisearch 接受空格分隔 + combineWith
      return ms.search(tokens.join(" "), { combineWith: "AND", prefix: false, fuzzy: 0 });
    }

    if (mode === "any") {
      // 任一：OR
      const tokens = tokenizeChinese(query);
      if (tokens.length === 0) return [];
      return ms.search(tokens.join(" "), { combineWith: "OR", prefix: true, fuzzy: 0.2 });
    }

    // mode === "all"：AND（所有词都出现）
    const tokens = tokenizeChinese(query);
    if (tokens.length === 0) return [];
    return ms.search(tokens.join(" "), { combineWith: "AND", prefix: true, fuzzy: 0.2 });
  }
}
