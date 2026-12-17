/**
 * usage-cache.ts — 缓存读计数的双形状归一 + fail-open（M1 测量 plumbing）。
 *
 * 纯函数模块，无副作用，不 import 任何 service/agent-flow/chat-service，避免循环依赖。
 * 只读 usage，不改发送；只透传、不重算（不做 disjoint 减法，分母口径由 report 侧声明）。
 */

export type UsageCacheSource = "v2-flat" | "v3-nested" | "absent";

export interface UsageCacheReading {
  /** 缓存读 token 数；缺席/非法一律 null（fail-open，禁止 undefined——JSON 会丢 key）。 */
  cacheRead: number | null;
  /** 输入总量口径；缺席/非法一律 null。 */
  inputTotal: number | null;
  /** 命中哪个形状分支；调用方原样落盘，供 report 选择分母口径。 */
  source: UsageCacheSource;
}

const ABSENT: UsageCacheReading = { cacheRead: null, inputTotal: null, source: "absent" };

function asFiniteNonNeg(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

/** 双形状归一 + fail-open。只读 usage，不抛错。 */
export function extractCacheUsage(usage: unknown): UsageCacheReading {
  if (typeof usage !== "object" || usage === null) return ABSENT;
  const u = usage as Record<string, unknown>;

  // 分支 1 — V3-nested（mock-llm / @ai-sdk/openai 归一形状）：inputTokens 为对象。优先判。
  const it = u.inputTokens;
  if (typeof it === "object" && it !== null) {
    const o = it as Record<string, unknown>;
    const total = asFiniteNonNeg(o.total);
    const cacheRead = asFiniteNonNeg(o.cacheRead);
    if (total === null && cacheRead === null) return ABSENT;
    return { cacheRead, inputTotal: total, source: "v3-nested" };
  }

  // 分支 2 — V2-flat（存量 trace 形状）：inputTokens 为数字，缓存读在顶层 cachedInputTokens。
  if (typeof u.inputTokens === "number" || typeof u.cachedInputTokens === "number") {
    const total = asFiniteNonNeg(u.inputTokens);
    const cacheRead = asFiniteNonNeg(u.cachedInputTokens);
    if (total === null && cacheRead === null) return ABSENT;
    return { cacheRead, inputTotal: total, source: "v2-flat" };
  }

  // 分支 3 — raw 旁路兜底（DeepSeek 原生拼写等）：只读不动结构。
  const raw = u.raw as Record<string, unknown> | undefined;
  const details = raw?.prompt_tokens_details as Record<string, unknown> | undefined;
  const hit = asFiniteNonNeg(raw?.prompt_cache_hit_tokens) ?? asFiniteNonNeg(details?.cached_tokens);
  if (hit !== null) {
    return { cacheRead: hit, inputTotal: asFiniteNonNeg(u.inputTokens), source: "v2-flat" };
  }
  return ABSENT;
}
