/**
 * cache-stats-service.ts — M7 派生层：会话级覆盖式小文件（T6，决策 D2）。
 *
 * - 纯派生：事实层（traces/agents/）是唯一真相；本文件可删、可丢、可重建。
 * - 写纪律：整份替换（tmp → fsync → atomicRename）；ver 不符丢弃重算；
 *   坏 JSON 移 `.bak.<stamp>` 后重建；读端点水位落后懒补。
 * - 口径：聚合复用 cache-hit-aggregate.ts 纯函数（与 Phase B 同一公式）。
 * - 本模块只 import trace（事实读）+ aggregate（纯函数）+ atomicRename + logger，
 *   不 import 任何 route/service 聚合层，避免循环依赖。
 */
import path from "node:path";
import fse from "fs-extra";
import { listAgentFiles, readAgentFile, readAgentHeader } from "../agents/trace.js";
import {
  summarizeStepFinishRows,
  groupStepFinishRows,
  deriveTurnDurations,
  prefixStableRate,
  CALIBER_VERSION,
} from "./cache-hit-aggregate.js";
import { atomicRename } from "./concurrency/atomic-rename.js";
import { logWarn } from "./logger.js";

/** 派生文件 schema 版本；不匹配一律丢弃重算（永不迁移）。M12：1→2（新增时长三字段）。 */
export const CACHE_STATS_VER = 2;
/** 无会话 turn 的归属桶（不混入任何用户会话）。 */
export const NO_SESSION_BUCKET = "_no-session";

export interface AgentNodeStat {
  readonly agent_id: string;
  readonly kind: string;
  readonly parent_agent_id: string | null;
  readonly requests: number;
  readonly cacheRead: number;
  readonly input: number;
  readonly output: number;
  readonly hitRate: number | null;
  readonly usage_recorded: boolean;
  readonly cache_rows: number;
}

export interface TurnStat {
  readonly turn: number | null;
  readonly turn_trace_id: string | null;
  readonly requests: number;
  readonly cacheRead: number;
  readonly input: number;
  readonly hitRate: number | null;
  readonly prefix_hash: string | null;
  readonly prefix_hit: boolean | null;
  /** M12：本轮墙钟毫秒（ts 首尾差；无可解析 ts ⇒ null）。 */
  readonly duration_ms: number | null;
  /** M12：本轮 usage_output 之和（与 TurnGroupSummary.output 同值）。 */
  readonly output: number;
}

export interface SessionCacheView {
  readonly ver: number;
  readonly caliber_version: number;
  readonly session_id: string;
  readonly updated_at: string;
  readonly seq: { trace_files: number; events: number; last_turn: number };
  readonly totals: {
    requests: number; cacheRead: number; cacheWrite: number;
    uncachedInput: number; input: number; output: number;
    cache_rows: number; uncached_rows: number; parse_errors: number;
    /** M12：各轮 duration_ms 之和（全轮 null ⇒ null；含 0 仍求和）。 */
    wall_ms: number | null;
  };
  readonly hitRate: number | null;
  readonly prefixStableRate: number | null;
  readonly agents: AgentNodeStat[];
  readonly turns: TurnStat[];
}

export interface SessionSummaryRow {
  readonly session_id: string;
  readonly requests: number;
  readonly cacheRead: number;
  readonly input: number;
  readonly hitRate: number | null;
  readonly cache_rows: number;
  readonly updated_at: string;
}

export function statsFilePath(dataDir: string, userId: string, sessionId: string): string {
  return path.join(dataDir, userId, "cache-stats", `${sessionId}.json`);
}

function str(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

/** 文件归属会话：header.session_id 为准；裸文件回落到行 session_id（T3 归属字段）；皆无 → null。 */
function attributeFile(
  header: Record<string, unknown> | null,
  rows: Array<Record<string, unknown>>,
): string | null {
  const hs = header ? str(header["session_id"]) : null;
  if (hs !== null) return hs;
  for (const r of rows) {
    const s = str(r["session_id"]);
    if (s !== null) return s;
  }
  return null;
}

/** 快扫水位（只数行数不 parse；与 seq 比对判落后）。 */
async function quickScan(dataDir: string, userId: string): Promise<{ files: number; events: number }> {
  let files = 0;
  let events = 0;
  for (const agentId of await listAgentFiles(dataDir, userId)) {
    files++;
    try {
      const content = await fse.readFile(
        path.join(dataDir, userId, "traces", "agents", `${agentId}.jsonl`), "utf-8");
      for (const line of content.split("\n")) {
        if (line.trim() !== "") events++;
      }
    } catch {
      // 读不到即视为无行（fail-open；重建时同样跳过）
    }
  }
  return { files, events };
}

/** 单个 agent 文件的一遍扫描快照（header + 事件行 + 归属桶）。 */
interface AgentFileSnapshot {
  readonly agentId: string;
  readonly header: Record<string, unknown> | null;
  readonly rows: Array<Record<string, unknown>>;
  /** 归属会话桶 = attributeFile(header, rows) ?? NO_SESSION_BUCKET */
  readonly bucket: string;
}

/** 参与聚合的 agent 描述（同会话归属的行 + kind/parent 谱系）。 */
interface AgentBlob {
  readonly agentId: string;
  readonly kind: string;
  readonly parent: string | null;
  readonly rows: Array<Record<string, unknown>>;
}

/** 全量扫描一次 agents/：每个文件只读一次（header 走流式首行，见 trace.ts）。
 * 旧 listSessionSummaries 在此之上对每个会话各做一次 quickScan + rebuild，
 * 即 O(会话数×文件数) 次整文件读——生产 16 会话时 cache-hit 35s+ 的主因。 */
async function scanAgentFiles(
  dataDir: string,
  userId: string,
): Promise<{ files: AgentFileSnapshot[]; fileCount: number; eventCount: number }> {
  const files: AgentFileSnapshot[] = [];
  let fileCount = 0;
  let eventCount = 0;
  for (const agentId of await listAgentFiles(dataDir, userId)) {
    const rows = await readAgentFile(dataDir, userId, agentId);
    const header = await readAgentHeader(dataDir, userId, agentId);
    fileCount++;
    eventCount += rows.length + (header ? 1 : 0);
    files.push({ agentId, header, rows, bucket: attributeFile(header, rows) ?? NO_SESSION_BUCKET });
  }
  return { files, fileCount, eventCount };
}

/** agent 谱系 + 归属推导（rebuild 与全量列表共用，规则唯一）。 */
function describeAgent(
  agentId: string,
  header: Record<string, unknown> | null,
  rows: Array<Record<string, unknown>>,
): { kind: string; parent: string | null; bucket: string } {
  const kind = (header && str(header["kind"]))
    ?? rows.map((r) => str(r["agent_kind"])).find((k) => k !== null)
    ?? (agentId.startsWith("ag_") ? "subagent" : "main");
  const parent = (header && (str(header["parent_agent_id"]) ?? null))
    ?? rows.map((r) => {
      const p = r["parent_agent_id"];
      return typeof p === "string" ? p : null;
    }).find((p) => p !== null) ?? null;
  return { kind, parent, bucket: attributeFile(header, rows) ?? NO_SESSION_BUCKET };
}

/** 纯聚合：由归属本会话的 agents 构建视图（不碰磁盘；写盘走 publishSessionView）。 */
function buildSessionView(
  sessionId: string,
  fileCount: number,
  eventCount: number,
  blobs: AgentBlob[],
): SessionCacheView {
  const ownedRows: Array<Record<string, unknown>> = [];
  for (const b of blobs) ownedRows.push(...b.rows);
  const totals = summarizeStepFinishRows(ownedRows);
  const groups = groupStepFinishRows(ownedRows);
  const durations = deriveTurnDurations(ownedRows);
  const output = groups.byAgent.reduce((n, g) => n + g.output, 0);
  const agents: AgentNodeStat[] = groups.byAgent.map((g) => {
    const meta = blobs.find((b) => b.agentId === g.agentId) ?? { kind: "unknown", parent: null };
    return {
      agent_id: g.agentId,
      kind: meta.kind,
      parent_agent_id: meta.parent,
      requests: g.summary.requests,
      cacheRead: g.summary.cacheRead,
      input: g.summary.input,
      output: g.output,
      hitRate: g.summary.hitRate,
      usage_recorded: g.summary.cache_rows > 0,
      cache_rows: g.summary.cache_rows,
    };
  }).sort((a, b) => a.agent_id.localeCompare(b.agent_id));
  const turns: TurnStat[] = groups.byTurn.map((t) => ({
    turn: t.turn,
    turn_trace_id: t.turnTraceId,
    requests: t.summary.requests,
    cacheRead: t.summary.cacheRead,
    input: t.summary.input,
    hitRate: t.summary.hitRate,
    prefix_hash: t.prefixHash,
    prefix_hit: t.prefixHit,
    duration_ms: durations.get(t.key) ?? null,
    output: t.output,
  }));
  let durationSum = 0;
  let durationKnown = false;
  for (const t of turns) {
    if (t.duration_ms !== null) { durationSum += t.duration_ms; durationKnown = true; }
  }
  const wallMs: number | null = durationKnown ? durationSum : null;
  const lastTurn = turns.reduce((m, t) => Math.max(m, t.turn ?? 0), 0);

  const view: SessionCacheView = {
    ver: CACHE_STATS_VER,
    caliber_version: CALIBER_VERSION,
    session_id: sessionId,
    updated_at: new Date().toISOString(),
    seq: { trace_files: fileCount, events: eventCount, last_turn: lastTurn },
    totals: {
      requests: totals.requests,
      cacheRead: totals.cacheRead,
      cacheWrite: 0, // 未采集（恒 0；§2.3 占位，与 DSH 四桶对齐预留）
      uncachedInput: totals.uncachedInput,
      input: totals.input,
      output,
      cache_rows: totals.cache_rows,
      uncached_rows: totals.uncached_rows,
      parse_errors: totals.parse_errors,
      wall_ms: wallMs,
    },
    hitRate: totals.hitRate,
    prefixStableRate: prefixStableRate(groups.byTurn.map((t) => t.prefixHash)),
    agents,
    turns,
  };

  return view;
}

/** 原子发布会话视图（同目录 tmp + rename；约束 §6，与旧 rebuild 内联写法一致）。 */
async function publishSessionView(
  dataDir: string,
  userId: string,
  view: SessionCacheView,
): Promise<void> {
  const finalPath = statsFilePath(dataDir, userId, view.session_id);
  await fse.ensureDir(path.dirname(finalPath));
  const tmpPath = `${finalPath}.tmp.${process.pid}`;
  await fse.writeFile(tmpPath, JSON.stringify(view), "utf-8");
  await atomicRename(tmpPath, finalPath);
}

/** 全量重建某会话视图并原子发布（水位/损坏/版本判断在读端做，这里只管算 + 写）。 */
export async function rebuildSessionStats(
  dataDir: string,
  userId: string,
  sessionId: string,
): Promise<SessionCacheView> {
  const scan = await scanAgentFiles(dataDir, userId);
  const blobs: AgentBlob[] = [];
  for (const f of scan.files) {
    // 无归属（null）即 _no-session 桶成员（TC-M7-12；不混入任何用户会话）
    if (f.bucket !== sessionId) continue;
    const { kind, parent } = describeAgent(f.agentId, f.header, f.rows);
    blobs.push({ agentId: f.agentId, kind, parent, rows: f.rows });
  }
  const view = buildSessionView(sessionId, scan.fileCount, scan.eventCount, blobs);
  await publishSessionView(dataDir, userId, view);
  return view;
}

/** 读缓存视图：缺失/坏 JSON → null（坏文件移 .bak 备份）；ver/水位由调用方判断。 */
async function readCachedView(
  dataDir: string,
  userId: string,
  sessionId: string,
): Promise<SessionCacheView | null> {
  const file = statsFilePath(dataDir, userId, sessionId);
  try {
    return await fse.readJson(file) as SessionCacheView;
  } catch {
    // 缺失或坏 JSON：坏文件先移走备份
    try {
      if (await fse.pathExists(file)) {
        await fse.move(file, `${file}.bak.${Date.now()}`, { overwrite: true });
      }
    } catch (err) {
      logWarn("cache-stats: bak move failed (fail-open)", {
        userId, sessionId, err: err instanceof Error ? err.message : String(err),
      });
    }
    return null;
  }
}

/** 读会话视图：缺失/ver 不符/坏 JSON/水位落后 → 重建后返回（永不阻塞读）。 */
export async function readSessionStats(
  dataDir: string,
  userId: string,
  sessionId: string,
): Promise<SessionCacheView> {
  const cached = await readCachedView(dataDir, userId, sessionId);
  if (cached === null || typeof cached !== "object" || cached.ver !== CACHE_STATS_VER) {
    return rebuildSessionStats(dataDir, userId, sessionId);
  }
  const scan = await quickScan(dataDir, userId);
  if (scan.files !== cached.seq.trace_files || scan.events !== cached.seq.events) {
    return rebuildSessionStats(dataDir, userId, sessionId);
  }
  return cached;
}

/** 全量列表：headers 枚举会话 ∪ 已有派生文件；legacy 直属文件计 unattributed。
 *
 * 性能：trace 只扫单遍（scanAgentFiles），各会话在内存分组 + 按需重建；
 * 旧实现每会话各触发一次 quickScan 全量读 + rebuild 全量读（O(会话数×文件数)），
 * 生产 16 会话时 /api/debug/cache-hit 35s+。水位/版本语义与 readSessionStats 一致。 */
export async function listSessionSummaries(
  dataDir: string,
  userId: string,
): Promise<{ sessions: SessionSummaryRow[]; unattributed_files: number }> {
  const scan = await scanAgentFiles(dataDir, userId);
  const ids = new Set<string>();
  for (const f of scan.files) ids.add(f.bucket);
  try {
    const dir = path.join(dataDir, userId, "cache-stats");
    if (await fse.pathExists(dir)) {
      for (const f of await fse.readdir(dir)) {
        if (f.endsWith(".json") && !f.includes(".bak.") && !f.endsWith(".tmp")) {
          ids.add(f.slice(0, -".json".length));
        }
      }
    }
  } catch {
    // 无派生目录即空列表（fail-open）
  }
  const sessions: SessionSummaryRow[] = [];
  for (const id of [...ids].sort()) {
    try {
      const cached = await readCachedView(dataDir, userId, id);
      let v: SessionCacheView;
      if (
        cached !== null && typeof cached === "object" && cached.ver === CACHE_STATS_VER
        && cached.seq.trace_files === scan.fileCount && cached.seq.events === scan.eventCount
      ) {
        v = cached; // 水位未动：直接复用，不碰 trace
      } else {
        const blobs: AgentBlob[] = [];
        for (const f of scan.files) {
          if (f.bucket !== id) continue;
          const { kind, parent } = describeAgent(f.agentId, f.header, f.rows);
          blobs.push({ agentId: f.agentId, kind, parent, rows: f.rows });
        }
        v = buildSessionView(id, scan.fileCount, scan.eventCount, blobs);
        await publishSessionView(dataDir, userId, v);
      }
      sessions.push({
        session_id: v.session_id,
        requests: v.totals.requests,
        cacheRead: v.totals.cacheRead,
        input: v.totals.input,
        hitRate: v.hitRate,
        cache_rows: v.totals.cache_rows,
        updated_at: v.updated_at,
      });
    } catch (err) {
      logWarn("cache-stats: list skip session (fail-open)", {
        userId, sessionId: id, err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  let unattributed = 0;
  try {
    const tracesDir = path.join(dataDir, userId, "traces");
    for (const f of await fse.readdir(tracesDir)) {
      if (!f.endsWith(".jsonl") || f === "_index.jsonl") continue;
      const st = await fse.stat(path.join(tracesDir, f));
      if (st.isFile()) unattributed++;
    }
  } catch {
    // 无 traces 目录即 0
  }
  return { sessions, unattributed_files: unattributed };
}
