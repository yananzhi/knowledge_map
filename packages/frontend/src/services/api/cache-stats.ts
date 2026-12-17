import type { Transport } from "../transport.js";
import { defaultTransport } from "./transport.js";

// ---------------------------------------------------------------------------
// M7 会话缓存视图类型（T13 用户态端点响应；与 T8 debug 端点同构）。
// 只读消费：字段缺失/类型不符一律按"无数据"处理，不抛错。
// ---------------------------------------------------------------------------

export interface SessionCacheAgentStat {
  agent_id: string;
  kind: string;
  parent_agent_id: string | null;
  requests: number;
  cacheRead: number;
  input: number;
  output: number;
  hitRate: number | null;
  usage_recorded: boolean;
  cache_rows: number;
}

export interface SessionCacheTurnStat {
  turn: number | null;
  turn_trace_id: string | null;
  requests: number;
  cacheRead: number;
  input: number;
  hitRate: number | null;
  prefix_hash: string | null;
  prefix_hit: boolean | null;
  /** M12：本轮墙钟毫秒（旧后端响应缺席；null 表无时长）。 */
  duration_ms?: number | null;
  /** M12：本轮输出 tokens（旧后端响应缺席）。 */
  output?: number;
}

export interface SessionCacheTotals {
  requests: number;
  cacheRead: number;
  cacheWrite: number;
  uncachedInput: number;
  input: number;
  output: number;
  cache_rows: number;
  uncached_rows: number;
  parse_errors: number;
  /** M12：各轮时长之和（旧后端响应缺席）。 */
  wall_ms?: number | null;
}

export interface SessionCacheView {
  session_id: string;
  totals: SessionCacheTotals;
  hitRate: number | null;
  prefixStableRate: number | null;
  agents: SessionCacheAgentStat[];
  turns: SessionCacheTurnStat[];
}

/** T13：GET /api/chat/:userId/sessions/:sessionId/cache-stats（用户鉴权走 cookie）。 */
export async function apiGetSessionCacheStats(
  userId: string,
  sessionId: string,
  transport: Transport = defaultTransport(),
): Promise<SessionCacheView | null> {
  try {
    const view = await transport.request("chat:cacheStats", {
      _url: `/api/chat/${encodeURIComponent(userId)}/sessions/${encodeURIComponent(sessionId)}/cache-stats`,
      userId,
      sessionId,
    }) as SessionCacheView;
    if (!view || typeof view !== "object" || !view.totals) return null;
    return view;
  } catch {
    // 404（新空会话）/断网一律静默按无数据处理（D5）
    return null;
  }
}
