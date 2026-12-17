import fse from "fs-extra";
import path from "node:path";
import { open, type FileHandle } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { currentSpan } from "./trace-span-als.js";

/** S3 架构约束：trace.ts 不得反向导入 service 层（否则运行时成环）。
 *  内部 fail-open 告警直接走 console（与既有 agentLog 同通道），不用日志服务模块。 */
function traceWarn(msg: string, ctx: Record<string, unknown>): void {
  console.warn(JSON.stringify({ ts: new Date().toISOString(), warn: msg, ...ctx }));
}

export function generateTraceId(): string {
  const ts = Date.now();
  const rand = Math.random().toString(36).slice(2, 8);
  return `t_${ts}_${rand}`;
}

/**
 * 嵌套 span 上下文。子 agent（SubAgentRunner）在隔离上下文里执行时，
 * 通过 runSpan 包裹，其 appendTraceLog 自动带上这里的 span 字段。
 * - traceId：批次/会话级 traceId（复用 generateTraceId）
 * - spanId：本 span id（generateSpanId）
 * - parentSpanId：父 span（嵌套时由父传入，根 span 无）
 * - depth：嵌套深度（根 span = 0，子 = parent.depth + 1）
 * - taskId：关联任务节点（Orchestrator 用，可选）
 */
export interface TraceSpanContext {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  depth: number;
  taskId?: string;
}

/** 生成 span id，格式 s_{timestamp}_{random}，对齐 generateTraceId 的 t_ 前缀 */
export function generateSpanId(): string {
  const ts = Date.now();
  const rand = Math.random().toString(36).slice(2, 8);
  return `s_${ts}_${rand}`;
}

/** 构造根 span（主 agent / 父 LLM turn / Orchestrator 批次用，depth=0） */
export function rootSpan(traceId: string, taskId?: string): TraceSpanContext {
  return { traceId, spanId: generateSpanId(), depth: 0, taskId };
}

/** 构造子 span（子 agent 用，depth = parent.depth + 1，parentSpanId = parent.spanId） */
export function childSpan(parent: TraceSpanContext, taskId?: string): TraceSpanContext {
  return {
    traceId: parent.traceId,
    spanId: generateSpanId(),
    parentSpanId: parent.spanId,
    depth: parent.depth + 1,
    taskId,
  };
}

export function agentLog(traceId: string, event: string, data: Record<string, unknown>): void {
  console.log(JSON.stringify({
    ts: new Date().toISOString(),
    trace_id: traceId,
    event,
    ...data,
  }));
}

// ---------------------------------------------------------------------------
// M7-T1：一个 Agent 一个日志文件 + header 谱系 + 兼容索引
// ---------------------------------------------------------------------------

/** header 行 schema 版本（独立于 CURRENT_DATA_VERSION；不匹配只影响新读端，不迁移）。 */
export const TRACE_HEADER_VERSION = 1;

/** 兼容索引文件名（traces/ 下，与 turn 文件、agents/ 目录平级）。 */
export const TRACE_INDEX_FILE = "_index.jsonl";

/** agent 文件名安全字符集之外一律下划线（保留字母数字/_/-）。 */
export function sanitizeAgentId(agentId: string): string {
  return agentId.replace(/[^A-Za-z0-9_-]/g, "_");
}

/**
 * agent 文件路由（appendTraceLog 第 5 参）。
 * 传了 agentId → 写 agents/{agentId}.jsonl（新布局，带 header + 归属字段）；
 * 不传 → 写 traces/{traceId}.jsonl（legacy 行为，字节级不变）。
 */
export interface AgentTraceRoute {
  /** 主 agent = effectiveSessionId；子 agent = `ag_${taskId}`；无会话回落 `ag_${traceId}` */
  agentId: string;
  kind: "main" | "subagent";
  /** 主 agent 必填；子 agent 填其祖先会话（未知时 null，聚合期爬 parent_agent_id 补） */
  sessionId?: string | null;
  /** 主 agent 为 null（= DAG 根）；子 agent 填其派发者 agentId */
  parentAgentId?: string | null;
  /** 子 agent 的任务标识（批量 task_id / review 任务 id），主 agent 不填 */
  taskId?: string | null;
  /** 已知才填（主流程 turn 序号）；未知不填（聚合期经 turn_trace_id 归位，不许编造） */
  turn?: number | null;
}

/** 进程内已写过 header 的 agent 文件（跨 turn 常驻；索引行同 key 去重）。 */
const headerWritten = new Set<string>();
const indexWritten = new Set<string>();
/**
 * 正在执行 header 初始化的 key → promise。并发 append 必须 await 同一 promise，
 * 不能只查 boolean 标记就返回（否则后来者可能在 ensureDir 完成前写事件行 → ENOENT）。
 */
const headerPending = new Map<string, Promise<void>>();

function agentsDir(dataDir: string, userId: string): string {
  return path.join(dataDir, userId, "traces", "agents");
}

function indexPath(dataDir: string, userId: string): string {
  return path.join(dataDir, userId, "traces", TRACE_INDEX_FILE);
}

function agentFileKey(dataDir: string, userId: string, agentId: string): string {
  return `${dataDir}\u0000${userId}\u0000${agentId}`;
}

async function ensureHeader(
  dataDir: string,
  userId: string,
  agentFile: string,
  route: AgentTraceRoute,
): Promise<void> {
  const key = agentFileKey(dataDir, userId, route.agentId);
  // 有正在进行的初始化：等它完成（保证 ensureDir + header 落盘后才写事件行）
  const inflight = headerPending.get(key);
  if (inflight) {
    await inflight;
    return;
  }
  if (headerWritten.has(key)) {
    // 快路径：文件仍在即完成；被外部删过（如测试清目录）则重走初始化
    try {
      if (await fse.pathExists(agentFile)) return;
    } catch {
      return; // stat 失败不阻断 turn（fail-open）
    }
    headerWritten.delete(key);
  }
  const p = (async () => {
    try {
      if (await fse.pathExists(agentFile)) return; // 跨进程已存在：首 header 为准
      const sessionId = route.sessionId ?? null;
      const header = {
        ts: new Date().toISOString(),
        type: "trace_header",
        header_version: TRACE_HEADER_VERSION,
        agent_id: route.agentId,
        kind: route.kind,
        session_id: sessionId,
        parent_agent_id: route.parentAgentId ?? null,
        root_session_id: sessionId,
        task_id: route.taskId ?? null,
        created_at: new Date().toISOString(),
        cwd: null,
      };
      await fse.ensureDir(path.dirname(agentFile));
      await fse.appendFile(agentFile, JSON.stringify(header) + "\n", "utf-8");
      headerWritten.add(key); // 仅成功才标记；失败下次 append 重试
    } catch (err) {
      // header 写失败不阻断 turn（fail-open）；行缺 header 即 legacy 待遇
      traceWarn("trace: ensureHeader failed (fail-open)", {
        userId, agentId: route.agentId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  })();
  headerPending.set(key, p);
  try {
    await p;
  } finally {
    // 等待者清理（幂等；先完成的 waiter 删，后到的 get 已 miss 即跳过）
    if (headerPending.get(key) === p) headerPending.delete(key);
  }
}

/** 索引行 best-effort 追加（turn_trace_id → agent 文件解析用；写失败只告警）。 */
async function appendIndexRow(
  dataDir: string,
  userId: string,
  traceId: string,
  route: AgentTraceRoute,
): Promise<void> {
  const key = `${dataDir}\u0000${userId}\u0000${traceId}\u0000${route.agentId}`;
  if (indexWritten.has(key)) return;
  indexWritten.add(key);
  try {
    const row = {
      turn_trace_id: traceId,
      agent_id: route.agentId,
      session_id: route.sessionId ?? null,
      turn: route.turn ?? null,
      ts: new Date().toISOString(),
    };
    await fse.ensureDir(path.join(dataDir, userId, "traces"));
    await fse.appendFile(indexPath(dataDir, userId), JSON.stringify(row) + "\n", "utf-8");
  } catch (err) {
    traceWarn("trace: appendIndexRow failed (fail-open)", {
      userId, traceId, agentId: route.agentId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function appendTraceLog(
  dataDir: string,
  userId: string,
  traceId: string,
  record: Record<string, unknown>,
  route?: AgentTraceRoute,
): Promise<void> {
  // 从 ALS 取当前 span，有则合并嵌套字段；无则原样（向后兼容现有调用点）
  const span = currentSpan();
  const withSpan: Record<string, unknown> = span
    ? {
        ...record,
        span_id: span.spanId,
        parent_span_id: span.parentSpanId,
        depth: span.depth,
        task_id: span.taskId,
      }
    : record;

  // 不带路由 = legacy 行为（字节级不变，直写 turn 文件）
  if (!route?.agentId) {
    const tracesDir = path.join(dataDir, userId, "traces");
    await fse.ensureDir(tracesDir);
    const filePath = path.join(tracesDir, `${traceId}.jsonl`);
    const line = JSON.stringify({ ts: new Date().toISOString(), ...withSpan }) + "\n";
    await fse.appendFile(filePath, line, "utf-8");
    // Also log to console for real-time debugging
    agentLog(traceId, record.event as string || "trace", record);
    return;
  }

  // 新布局：agents/{agentId}.jsonl（header 懒写 + 归属字段合并 + 索引行）
  const agentFile = path.join(agentsDir(dataDir, userId), `${sanitizeAgentId(route.agentId)}.jsonl`);
  await ensureHeader(dataDir, userId, agentFile, route);
  const routed: Record<string, unknown> = {
    ...withSpan,
    agent_id: route.agentId,
    agent_kind: route.kind,
    turn_trace_id: traceId,
  };
  if (route.sessionId !== undefined) routed["session_id"] = route.sessionId;
  if (route.parentAgentId !== undefined) routed["parent_agent_id"] = route.parentAgentId;
  if (route.taskId !== undefined) routed["task_id"] = route.taskId;
  if (route.turn !== undefined && route.turn !== null) routed["turn"] = route.turn;
  const line = JSON.stringify({ ts: new Date().toISOString(), ...routed }) + "\n";
  await fse.appendFile(agentFile, line, "utf-8");
  // Also log to console for real-time debugging
  agentLog(traceId, record.event as string || "trace", record);
  // 索引行 best-effort（读端解析 turn → 文件用）
  await appendIndexRow(dataDir, userId, traceId, route);
}

/** 读兼容索引（坏行跳过；索引缺失/损坏返回空数组，调用方回落）。 */
export async function readTraceIndex(
  dataDir: string,
  userId: string,
): Promise<Array<Record<string, unknown>>> {
  try {
    const content = await fse.readFile(indexPath(dataDir, userId), "utf-8");
    const out: Array<Record<string, unknown>> = [];
    for (const line of content.split("\n")) {
      if (line.trim() === "") continue;
      try {
        const row = JSON.parse(line) as Record<string, unknown>;
        if (typeof row["turn_trace_id"] === "string" && typeof row["agent_id"] === "string") out.push(row);
      } catch {
        continue; // 坏行跳过
      }
    }
    return out;
  } catch {
    return [];
  }
}

/** 读单个 agent 文件（header 行自动过滤，只返回事件行；坏行跳过）。 */
export async function readAgentFile(
  dataDir: string,
  userId: string,
  agentId: string,
): Promise<Array<Record<string, unknown>>> {
  const filePath = path.join(agentsDir(dataDir, userId), `${sanitizeAgentId(agentId)}.jsonl`);
  try {
    const content = await fse.readFile(filePath, "utf-8");
    const out: Array<Record<string, unknown>> = [];
    for (const line of content.split("\n")) {
      if (line.trim() === "") continue;
      try {
        const row = JSON.parse(line) as Record<string, unknown>;
        if (row["type"] === "trace_header") continue;
        out.push(row);
      } catch {
        continue; // 坏行跳过（与 legacy readTraceLog 同策略）
      }
    }
    return out;
  } catch {
    return [];
  }
}

/** 列出全部 agent 文件的 agentId（含无 header 的裸文件；_index 不在 agents/ 下故天然排除）。 */

/** 读 agent 文件首个 trace_header 行（M7 派生层归属用；无 header/坏行回 null）。
 *
 * 性能：只读文件头部（首个非空行），不整文件 readFile。生产 agent 文件可达
 * 数十 MB，旧实现为读 1 行 header 做整文件读 + split，老 cache-hit 全量
 * 列表因此被放大为 O(会话数×文件数) 次大文件全读。语义与旧实现一致：
 * 跳过前导空行、首个非空行是 header 即返回、否则 null、全程 fail-open。 */
export async function readAgentHeader(
  dataDir: string,
  userId: string,
  agentId: string,
): Promise<Record<string, unknown> | null> {
  const filePath = path.join(agentsDir(dataDir, userId), `${sanitizeAgentId(agentId)}.jsonl`);
  let handle: FileHandle | null = null;
  try {
    handle = await open(filePath, "r");
    const decoder = new StringDecoder("utf-8");
    const chunk = Buffer.alloc(64 * 1024);
    let pending = "";
    // 首个非空行至多向前看 1MB：header 是写入的第一行，超限即视为无 header。
    const SCAN_LIMIT = 1024 * 1024;
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      pending += decoder.write(chunk.subarray(0, bytesRead));
      if (pending.length > SCAN_LIMIT) return null;
      const nl = pending.indexOf("\n");
      if (nl === -1) continue;
      const firstLine = pending.slice(0, nl);
      if (firstLine.trim() !== "") return parseHeaderLine(firstLine);
      // 首行是空行：极罕见（写端 header 恒为第一行），退回整文件读保语义一致。
      return await readAgentHeaderSlow(filePath);
    }
    pending += decoder.end();
    const firstLine = pending.split("\n").find((l) => l.trim() !== "");
    if (firstLine === undefined) return null;
    return parseHeaderLine(firstLine);
  } catch {
    return null;
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch (err) {
        traceWarn("trace: readAgentHeader close failed (fail-open)", {
          userId, agentId, err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
}

/** header 首行解析：是 trace_header 即返回，否则 null（裸文件/坏行，fail-open）。 */
function parseHeaderLine(line: string): Record<string, unknown> | null {
  try {
    const row = JSON.parse(line) as Record<string, unknown>;
    if (row["type"] === "trace_header") return row;
    return null;
  } catch {
    return null;
  }
}

/** 慢路：文件以空行开头时的全量回落（与旧实现逐行语义一致）。 */
async function readAgentHeaderSlow(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const content = await fse.readFile(filePath, "utf-8");
    for (const line of content.split("\n")) {
      if (line.trim() === "") continue;
      return parseHeaderLine(line);
    }
    return null;
  } catch {
    return null;
  }
}export async function listAgentFiles(dataDir: string, userId: string): Promise<string[]> {
  try {
    const dir = agentsDir(dataDir, userId);
    if (!(await fse.pathExists(dir))) return [];
    return (await fse.readdir(dir))
      .filter((f) => f.endsWith(".jsonl"))
      .map((f) => f.slice(0, -".jsonl".length));
  } catch {
    return [];
  }
}

function compareTs(a: Record<string, unknown>, b: Record<string, unknown>): number {
  const ta = typeof a["ts"] === "string" ? a["ts"] : "";
  const tb = typeof b["ts"] === "string" ? b["ts"] : "";
  return ta < tb ? -1 : ta > tb ? 1 : 0;
}

/**
 * 按 turn_trace_id 读事件（新旧双路）：
 * 1. legacy 文件 `traces/{traceId}.jsonl` 存在 → 直读（坏行按行跳过）；
 * 2. 另叠加索引命中的 agent 文件行（按 turn_trace_id 过滤）；
 * 3. 两者皆无 → 兜底扫 agents/ 全目录找 turn_trace_id（索引丢失时的 fail-safe）。
 * 合并按 ts 排序。header 行永不返回。
 */
export async function readTraceLog(
  dataDir: string,
  userId: string,
  traceId: string
): Promise<Record<string, unknown>[]> {
  const merged: Array<Record<string, unknown>> = [];
  let legacyHit = false;

  // 1. legacy 路径（M7-COMPAT：坏行按行跳过，与 §2.6 事实行损坏策略一致；
  // 老行为"坏 JSON 整文件→[]" 已放宽——好文件逐字节同结果，无回归）。
  try {
    const content = await fse.readFile(path.join(dataDir, userId, "traces", `${traceId}.jsonl`), "utf-8");
    legacyHit = true;
    for (const line of content.split("\n")) {
      if (line.trim() === "") continue;
      try {
        merged.push(JSON.parse(line));
      } catch {
        continue; // 坏行跳过（COMPAT：旧数据一行坏不断整文件）
      }
    }
  } catch {
    // 不存在或不可读：继续走新布局
  }

  // 2. 索引命中的 agent 文件
  const indexRows = await readTraceIndex(dataDir, userId);
  const seenAgents = new Set<string>();
  let indexHit = false;
  for (const row of indexRows) {
    if (row["turn_trace_id"] !== traceId) continue;
    const agentId = row["agent_id"] as string;
    if (seenAgents.has(agentId)) continue;
    seenAgents.add(agentId);
    indexHit = true;
    for (const r of await readAgentFile(dataDir, userId, agentId)) {
      if (r["turn_trace_id"] === traceId) merged.push(r);
    }
  }

  // 3. 兜底全目录扫描（索引丢失时；legacy 与索引皆无才触发）
  if (!legacyHit && !indexHit) {
    for (const agentFileId of await listAgentFiles(dataDir, userId)) {
      for (const r of await readAgentFile(dataDir, userId, agentFileId)) {
        if (r["turn_trace_id"] === traceId) merged.push(r);
      }
    }
  }

  merged.sort(compareTs);
  return merged;
}
