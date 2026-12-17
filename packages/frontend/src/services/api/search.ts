import type { Transport } from "../transport.js";
import { defaultTransport } from "./transport.js";

// ---------------------------------------------------------------------------
// Content search (full-text search over node HTML)
// ---------------------------------------------------------------------------

export type ContentSearchMode = "all" | "any" | "exact";

export interface ContentSearchResult {
  nodeId: string;
  htmlFile: string;
  title: string;
  /** 面包屑路径，如 "数学 > 代数 > 分数" */
  breadcrumb: string;
  /** 命中片段，命中词用 {{hit}}...{{/hit}} 标记，前端转高亮 */
  snippet: string;
  score: number;
}

export async function apiSearchContent(
  userId: string,
  q: string,
  mode: ContentSearchMode,
  transport: Transport = defaultTransport(),
): Promise<ContentSearchResult[]> {
  const url = `/api/search/${userId}/content?q=${encodeURIComponent(q)}&mode=${mode}`;
  return transport.request("content:search", {
    _url: url,
    userId,
    q,
    mode,
  }) as Promise<ContentSearchResult[]>;
}
