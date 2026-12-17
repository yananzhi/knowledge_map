/**
 * cache-hit-aggregate.ts — M7 会话级聚合口径纯函数（T5 定稿，T7 雏形）。
 *
 * - 纯函数：不读文件、不碰磁盘、不 import service/agent/chat（避免循环依赖）。
 * - 公式与 `scripts/cache-hit-report.mjs summarizeRows` 逐行同义（TC-M7-3 锁定，
 *   防两套公式漂移）；脚本本身不动（T10 才对齐）。
 * - 口径版本：CALIBER_VERSION = 1 —— as-reported + uncached 加法字段；
 *   `input_total` 含 `cacheRead` 已确认（T5 实证 2026-09-16，见 M7 设计 §10），
 *   故 `hitRate = cacheRead / input_total` 即标准定义，无需切分母。
 */

export const CALIBER_VERSION = 1;

/** 单 agent / 单 turn 分组汇总（T7；口径复用 summarizeStepFinishRows，公式锁定）。 */
export interface AgentGroupSummary {
  readonly agentId: string;
  readonly rows: Array<Record<string, unknown>>;
  readonly summary: StepFinishSummary;
  /** usage_output 有限数之和（report 脚本外的新维度；缺席为 0）。 */
  readonly output: number;
}

export interface TurnGroupSummary {
  /** 分组键：turn_trace_id ?? `turn:<n>` ?? "unknown"。 */
  readonly key: string;
  readonly turn: number | null;
  readonly turnTraceId: string | null;
  readonly rows: Array<Record<string, unknown>>;
  readonly summary: StepFinishSummary;
  readonly output: number;
  /** 组内首个非空 assembly_prefix_hash（turn 代表值；全空为 null）。 */
  readonly prefixHash: string | null;
  /** 与上一 turn 代表值比较；首轮为 null（无前驱）。 */
  prefixHit: boolean | null;
}

export interface StepFinishSummary {
  readonly requests: number;
  readonly cacheRead: number;
  readonly input: number;
  /** T5 加法字段：双桶俱全的行才计 `input - cacheRead`（含缓存口径下恒 ≥ 0）。 */
  readonly uncachedInput: number;
  /** M1 红线：无有效账单一律 null，禁 0 冒充"测得零命中"。 */
  readonly hitRate: number | null;
  /** 相邻 prefix 相等占比；<2 个 hash 为 null（n/a）。 */
  readonly prefixStable: number | null;
  /** 真带账单的行数（cacheRead 非 null）。 */
  readonly cache_rows: number;
  /** 双桶俱全的行数（uncached 可派生）。 */
  readonly uncached_rows: number;
  /** 坏 JSON 行数（跳过，不中断）。 */
  readonly parse_errors: number;
}

function finiteNum(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

/** 解析单行 trace：坏行/空行回 null（调用方计 parse_errors）。 */
export function parseTraceLine(line: string): Record<string, unknown> | null {
  if (line.trim() === "") return null;
  try {
    const row = JSON.parse(line) as unknown;
    return typeof row === "object" && row !== null ? (row as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * 聚合一批 step_finish 行（已解析对象或原始 JSON 行混排均可）。
 * 只认 `event === "step_finish"`；归属字段（agent_id/session_id/turn/span…）原样忽略——
 * 这正是 TC-M7-3 的断言：新旧两路同数同值。
 */
export function summarizeStepFinishRows(rows: ReadonlyArray<unknown>): StepFinishSummary {
  let requests = 0;
  let cacheRead = 0;
  let input = 0;
  let uncachedInput = 0;
  let cacheRows = 0;
  let uncachedRows = 0;
  let parseErrors = 0;
  const prefixHashes: string[] = [];

  for (const item of rows) {
    let d: Record<string, unknown> | null = null;
    if (typeof item === "string") {
      if (item.trim() === "") continue; // 空行跳过不计数（与 report 脚本入参已过滤语义一致）
      d = parseTraceLine(item);
      if (d === null) {
        parseErrors++;
        continue;
      }
    } else if (typeof item === "object" && item !== null) {
      d = item as Record<string, unknown>;
    } else {
      continue; // 非法输入跳过不计数（fail-open）
    }
    if (d["event"] !== "step_finish") continue;
    requests++;
    const cr = finiteNum(d["usage_cache_read"]);
    const it = finiteNum(d["usage_input_total"]);
    if (cr !== null) {
      cacheRows++;
      cacheRead += cr;
    }
    if (it !== null) input += it;
    if (cr !== null && it !== null) {
      uncachedRows++;
      uncachedInput += it - cr;
    }
    if (typeof d["assembly_prefix_hash"] === "string") {
      prefixHashes.push(d["assembly_prefix_hash"]);
    }
  }

  let prefixStable: number | null = null;
  if (prefixHashes.length > 1) {
    let same = 0;
    for (let i = 1; i < prefixHashes.length; i++) {
      if (prefixHashes[i] === prefixHashes[i - 1]) same++;
    }
    prefixStable = same / (prefixHashes.length - 1);
  }

  return {
    requests,
    cacheRead,
    input,
    uncachedInput,
    hitRate: cacheRows > 0 && input > 0 ? cacheRead / input : null,
    prefixStable,
    cache_rows: cacheRows,
    uncached_rows: uncachedRows,
    parse_errors: parseErrors,
  };
}

function finiteOutputOf(row: Record<string, unknown>): number {
  const v = row["usage_output"];
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
}

function turnNumberOf(row: Record<string, unknown>): number | null {
  const v = row["turn"];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * 按 agent / turn 分组（T7 纯函数；只认 event === "step_finish" 的已解析行，
 * 坏 JSON 由调用方在 parse 层过滤——service 用 readAgentFile 已解析行）。
 */
export function groupStepFinishRows(rows: ReadonlyArray<Record<string, unknown>>): {
  byAgent: AgentGroupSummary[];
  byTurn: TurnGroupSummary[];
} {
  const finishes = rows.filter((r) => r["event"] === "step_finish");
  const agentMap = new Map<string, Array<Record<string, unknown>>>();
  const turnMap = new Map<string, Array<Record<string, unknown>>>();
  const turnMeta = new Map<string, { turn: number | null; turnTraceId: string | null }>();
  for (const r of finishes) {
    const agentId = typeof r["agent_id"] === "string" ? r["agent_id"] : "unknown";
    const turnTraceId = typeof r["turn_trace_id"] === "string" ? r["turn_trace_id"] : null;
    const turn = turnNumberOf(r);
    const key = turnTraceId ?? (turn !== null ? `turn:${turn}` : "unknown");
    if (!agentMap.has(agentId)) agentMap.set(agentId, []);
    agentMap.get(agentId)!.push(r);
    if (!turnMap.has(key)) {
      turnMap.set(key, []);
      turnMeta.set(key, { turn, turnTraceId });
    }
    turnMap.get(key)!.push(r);
  }
  const byAgent: AgentGroupSummary[] = [...agentMap.entries()].map(([agentId, rs]) => ({
    agentId,
    rows: rs,
    summary: summarizeStepFinishRows(rs),
    output: rs.reduce((n, r) => n + finiteOutputOf(r), 0),
  }));
  const byTurn: TurnGroupSummary[] = [...turnMap.entries()]
    .map(([key, rs]) => {
      const meta = turnMeta.get(key)!;
      let prefixHash: string | null = null;
      for (const r of rs) {
        if (typeof r["assembly_prefix_hash"] === "string") {
          prefixHash = r["assembly_prefix_hash"];
          break;
        }
      }
      return {
        key, turn: meta.turn, turnTraceId: meta.turnTraceId, rows: rs,
        summary: summarizeStepFinishRows(rs),
        output: rs.reduce((n, r) => n + finiteOutputOf(r), 0),
        prefixHash, prefixHit: null as boolean | null,
      };
    })
    .sort((a, b) => (a.turn ?? Number.MAX_SAFE_INTEGER) - (b.turn ?? Number.MAX_SAFE_INTEGER)
      || (a.turnTraceId ?? a.key).localeCompare(b.turnTraceId ?? b.key));
  for (let i = 1; i < byTurn.length; i++) {
    const prev = byTurn[i - 1].prefixHash;
    const cur = byTurn[i].prefixHash;
    byTurn[i].prefixHit = prev !== null && cur !== null ? prev === cur : null;
  }
  return { byAgent, byTurn };
}

/**
 * turn 代表值相邻比较（会话级 prefixStableRate；null 代表"本轮无 hash"跳过；
 * <2 个有效值 → null，即 n/a）。
 * 口径声明：本函数是会话级口径（同会话内 turn 代表值相邻比较）；另有 scripts/cache-hit-report.mjs 的相邻 step_finish 行口径与 M7 会话级 API 口径，三者适用范围不同，暂不统一（2026-09-21 决策）。per-day 分组为非目标。
 */
export function prefixStableRate(hashes: ReadonlyArray<string | null>): number | null {
  const valid = hashes.filter((h): h is string => h !== null);
  if (valid.length < 2) return null;
  let same = 0;
  for (let i = 1; i < valid.length; i++) {
    if (valid[i] === valid[i - 1]) same++;
  }
  return same / (valid.length - 1);
}

/**
 * M12：按 turn 分组取 ts 首尾差（墙钟毫秒）。
 * - 分组键与 groupStepFinishRows 完全同构：
 *     turn_trace_id(string) ?? (turn(number) ? `turn:${turn}` : "unknown")
 * - 输入是「全部已解析行」（含非 step_finish），以匹配 M12 §3.1「全部 trace 行」。
 * - 组内可解析 ts 数为 0 ⇒ null；否则 max-min（单行 ⇒ 0）。
 * - ts 用 Date.parse；非字符串 / NaN 一律忽略。
 */
export function deriveTurnDurations(
  rows: ReadonlyArray<Record<string, unknown>>,
): Map<string, number | null> {
  const minMax = new Map<string, { min: number; max: number } | null>();
  for (const r of rows) {
    const turnTraceId = typeof r["turn_trace_id"] === "string" ? r["turn_trace_id"] : null;
    const turn = typeof r["turn"] === "number" && Number.isFinite(r["turn"]) ? r["turn"] : null;
    const key = turnTraceId ?? (turn !== null ? `turn:${turn}` : "unknown");
    const tsRaw = r["ts"];
    const ms = typeof tsRaw === "string" ? Date.parse(tsRaw) : Number.NaN;
    if (!Number.isFinite(ms)) {
      if (!minMax.has(key)) minMax.set(key, null);
      continue;
    }
    const cur = minMax.get(key);
    if (cur === undefined || cur === null) {
      minMax.set(key, { min: ms, max: ms });
    } else {
      if (ms < cur.min) cur.min = ms;
      if (ms > cur.max) cur.max = ms;
    }
  }
  const out = new Map<string, number | null>();
  for (const [key, v] of minMax) out.set(key, v === null ? null : Math.max(0, v.max - v.min));
  return out;
}
