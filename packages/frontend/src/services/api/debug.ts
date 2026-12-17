import type { Transport } from "../transport.js";
import { defaultTransport } from "./transport.js";
import type { BuildInfo } from "./health.js";

// ---------------------------------------------------------------------------
// Debug dashboard — token-guarded read-only introspection.
// Used only by the /debug page. These go through the Transport abstraction
// (like every other api.ts call) so desktop (IPC) and server (HTTP) both work.
// The DEBUG_TOKEN rides in the ?token= query string on the _url, matching the
// backend's debug-routes token guard. The endpoints are exempt from cookie
// auth, so no login is needed.
// ---------------------------------------------------------------------------

/** Build a /api/debug/* URL with the token in the query string. */
function debugPath(path: string, token: string): string {
  const sep = path.includes("?") ? "&" : "?";
  return `${path}${sep}token=${encodeURIComponent(token)}`;
}

export interface DebugProcessInfo {
  pid: number;
  platform: string;
  arch: string;
  nodeVersion: string;
  cwd: string;
  dataDir: string;
  startedAt: number;
  uptimeSec: number;
  build: BuildInfo;
  env: { enableReplayApi: boolean; enableDebugCommits: boolean; dataDirEnvSet: boolean };
}

export interface DebugLockEntry {
  userId: string;
  holding: boolean;
  holderSessionId: string | null;
  acquiredAt: number | null;
  queueLength: number;
}

export interface DebugSubagentStepTiming {
  step: number;
  llmMs: number;
  toolMs: number;
}

/** Breakdown of a sub-agent tool's internal time (e.g. review_page):
 *  how much was LLM-wait vs internal tool execution, per step. Lets the debug
 *  page tell whether a slow "tool" call was actually the LLM thinking. */
export interface DebugSubagentBreakdown {
  toolName: string;
  subagentLlmMs: number;
  subagentToolMs: number;
  stepCount: number;
  perStepMs?: DebugSubagentStepTiming[];
}

export interface DebugPhaseSegment {
  phase: "waiting_llm" | "executing_tool";
  toolName?: string;
  startAt: number;
  durationMs: number;
  ended: boolean;
  subagent?: DebugSubagentBreakdown;
}

export interface DebugTimelineAggregate {
  segments: number;
  waitingLlmMs: number;
  executingToolMs: number;
  /** Sub-agent internal LLM time (subset of executingToolMs). */
  subagentLlmMs: number;
  /** executingToolMs minus subagentLlmMs — actual tool work, not sub-agent LLM. */
  effectiveToolMs: number;
  totalMs: number;
  perToolMs: Record<string, number>;
  finishedAt: number;
  totalElapsedMs: number;
}

export interface DebugTurnEntry {
  traceId: string;
  userId: string;
  sessionId: string | null;
  /** 会话标题（后端只读 join，无标题/读失败为 null，前端回落短 id）。 */
  session_title?: string | null;
  userMessagePreview: string;
  startedAt: number;
  phase: "queued" | "waiting_llm" | "executing_tool" | "post_processing" | "done" | "error";
  roundIndex: number;
  currentToolName: string | null;
  lastToolDurationMs: number | null;
  lockAcquiredAt: number | null;
  elapsedSec: number;
  lockHoldSec: number | null;
  timeline: DebugPhaseSegment[];
}

export interface DebugCompletedTurn extends DebugTurnEntry {
  finishedAt: number;
  elapsedSec: number;
  aggregate?: DebugTimelineAggregate;
}

export interface DebugTurnsResponse {
  turns: DebugTurnEntry[];
  count: number;
  lastCompleted: DebugCompletedTurn | null;
  /** 最近完成的 turn（最新在前，最多3个；老后端无此字段，前端回落 []）。 */
  recentCompleted?: DebugCompletedTurn[];
}

export interface DebugDataVersionInfo {
  currentDataVersion: number;
  currentFormatVersion: number;
  detectedDataVersion: number;
  migrationFailed: boolean;
}

export interface DebugLlmConfigInfo {
  userId: string;
  protocol: string;
  provider: string;
  model: string;
  baseUrl: string;
  maxTokens: number | null;
  apiKeySet: boolean;
  apiKeyRedacted: string;
}

// ---------------------------------------------------------------------------
// Batch summaries (S12a) — read-only views over long-task batches for the
// /debug page. Mirrors the backend DebugBatchSummary / DebugBatchTaskNode
// shapes returned by GET /api/debug/batches/:userId.
// ---------------------------------------------------------------------------

export interface DebugBatchTaskNode {
  id: string;
  parentId: string | null;
  type: string;
  status: string;
  label: string;          // = spec.description
  attempt: number;
  childIds: string[];
  reportSummary?: string; // = result.report.slice(0, 200)
  startedAt?: string;
  completedAt?: string;
}

export interface DebugBatchSummary {
  batchId: string;
  status: string;
  userRequest: string;
  parentSessionId: string;
  traceId: string;
  rootTaskId: string;
  concurrency: number;
  taskCount: number;
  createdAt: string;
  updatedAt: string;
  tasks: DebugBatchTaskNode[];
}

export interface DebugCacheHitListResponse {
  sessions: Array<{
    session_id: string;
    /** 会话标题（路由层 join；无标题/无会话→null，前端显示 —） */
    title: string | null;
    requests: number;
    cacheRead: number;
    input: number;
    hitRate: number | null;
    cache_rows: number;
    updated_at: string;
  }>;
  unattributed_files: number;
}

/** Debug-dashboard API. Each call carries the DEBUG_TOKEN in the query string.
 *  Pass a transport explicitly in tests; production uses the default singleton. */
export const debugApi = {
  process: (token: string, transport: Transport = defaultTransport()) =>
    transport.request("debug:process", { _url: debugPath("/api/debug/process", token) }) as Promise<DebugProcessInfo>,

  locks: async (token: string, transport: Transport = defaultTransport()): Promise<DebugLockEntry[]> =>
    (await transport.request("debug:locks", { _url: debugPath("/api/debug/locks", token) }) as { locks: DebugLockEntry[] }).locks,

  turns: async (token: string, transport: Transport = defaultTransport()): Promise<DebugTurnsResponse> =>
    transport.request("debug:turns", { _url: debugPath("/api/debug/turns", token) }) as Promise<DebugTurnsResponse>,

  dataVersion: (token: string, transport: Transport = defaultTransport()) =>
    transport.request("debug:data-version", { _url: debugPath("/api/debug/data-version", token) }) as Promise<DebugDataVersionInfo>,

  llmConfig: (token: string, userId = "default", transport: Transport = defaultTransport()) =>
    transport.request("debug:llm-config", { _url: debugPath(`/api/debug/llm-config?userId=${encodeURIComponent(userId)}`, token) }) as Promise<DebugLlmConfigInfo>,

  batches: async (token: string, userId: string, transport: Transport = defaultTransport()): Promise<DebugBatchSummary[]> =>
    (await transport.request("debug:batches", { _url: debugPath(`/api/debug/batches/${encodeURIComponent(userId)}`, token) }) as { batches: DebugBatchSummary[] }).batches,

  // ----- M7 会话缓存命中率（T9）— 只读派生视图 -----

  cacheHit: (token: string, userId: string, transport: Transport = defaultTransport()) =>
    transport.request("debug:cacheHit", { _url: debugPath(`/api/debug/cache-hit?userId=${encodeURIComponent(userId)}`, token) }) as Promise<DebugCacheHitListResponse>,

  cacheHitSession: (token: string, userId: string, sessionId: string, transport: Transport = defaultTransport()) =>
    transport.request("debug:cacheHitSession", { _url: debugPath(`/api/debug/cache-hit?userId=${encodeURIComponent(userId)}&sessionId=${encodeURIComponent(sessionId)}`, token) }) as Promise<import("./cache-stats.js").SessionCacheView>,

  // ----- Batch control (S12b) — write ops, POST. token rides in query string. -----

  pauseBatch: (token: string, userId: string, batchId: string, transport: Transport = defaultTransport()) =>
    transport.request("debug:pauseBatch", { _url: debugPath(`/api/debug/batch-control/${encodeURIComponent(userId)}/${encodeURIComponent(batchId)}/pause`, token), _method: "POST" }) as Promise<{ ok: boolean; batchId: string; paused: boolean }>,

  resumeBatch: (token: string, userId: string, batchId: string, transport: Transport = defaultTransport()) =>
    transport.request("debug:resumeBatch", { _url: debugPath(`/api/debug/batch-control/${encodeURIComponent(userId)}/${encodeURIComponent(batchId)}/resume`, token), _method: "POST" }) as Promise<{ ok: boolean; batchId: string; paused: boolean }>,

  stepBatch: (token: string, userId: string, batchId: string, transport: Transport = defaultTransport()) =>
    transport.request("debug:stepBatch", { _url: debugPath(`/api/debug/batch-control/${encodeURIComponent(userId)}/${encodeURIComponent(batchId)}/step`, token), _method: "POST" }) as Promise<{ ok: boolean; batchId: string; stepped: boolean }>,

  rerunTask: (token: string, userId: string, batchId: string, taskId: string, transport: Transport = defaultTransport()) =>
    transport.request("debug:rerunTask", { _url: debugPath(`/api/debug/batch-control/${encodeURIComponent(userId)}/${encodeURIComponent(batchId)}/rerun/${encodeURIComponent(taskId)}`, token), _method: "POST" }) as Promise<{ ok: boolean; batchId: string; taskId: string; rerun: boolean; warning?: string }>,

  // ----- 自检 L3 Debug 入口 — 运行第一层自检并投进新聊天 Session -----
};

export interface DebugSelfcheckSummary {
  total: number;
  byLevel: { info: number; warn: number; error: number };
  withToolHint: number;
  withoutFix: number;
}

/** 探针给出的可执行修复指针（工具名 + 完整参数；前端不拼参数，只照抄）。 */
export interface DebugSelfcheckToolHint {
  tool: string;
  args: Record<string, unknown>;
}

/** 单条 finding（L2 结果模型；前端只读展示 + 按 toolHint 给按钮，不重算判定）。 */
export interface DebugSelfcheckFinding {
  checkId: string;
  level: "info" | "warn" | "error";
  title: string;
  detail: string;
  evidence: {
    nodeId?: string;
    diskFile?: string;
    route?: string;
    extra?: Record<string, unknown>;
  };
  fix?: {
    fixability: "A" | "B" | "C";
    toolHint?: DebugSelfcheckToolHint;
    manualGuide?: string;
    recheck: { probe: string; expect: string };
  };
}

export interface DebugSelfcheckReport {
  version: number;
  summary: DebugSelfcheckSummary;
  findings: DebugSelfcheckFinding[];
}

export interface DebugSelfcheckResult {
  sessionId: string;
  summary: DebugSelfcheckSummary;
  probeErrors: number;
  /** 报告本体。老后端不返回该字段时按空列表渲染（只显示摘要）。 */
  report?: DebugSelfcheckReport;
}

export async function apiRunSelfcheck(
  token: string,
  userId: string,
  opts?: { checkIds?: string[]; category?: string },
  transport: Transport = defaultTransport(),
): Promise<DebugSelfcheckResult> {
  return transport.request("debug:runSelfcheck", {
    _url: debugPath(`/api/debug/selfcheck/${encodeURIComponent(userId)}`, token),
    _method: "POST",
    ...(opts?.checkIds ? { checkIds: opts.checkIds } : {}),
    ...(opts?.category ? { category: opts.category } : {}),
  }) as Promise<DebugSelfcheckResult>;
}

export interface DebugSelfcheckRepairResult {
  ok: boolean;
  /** 一句话回执：修了什么 + 快照 hash + 复检结论（拒绝时是拒绝理由）。 */
  display: string;
  updatedNodes: string[];
  data: Record<string, unknown>;
}

/**
 * 人工修复入口（Debug 自检页的「认领 / 归档」按钮）。
 *
 * 与聊天里的 LLM 工具共用后端 `services/selfcheck/repair-actions.ts` 的执行语义：
 * 前置校验 → 修前 Git 快照 → 修 → 重跑探针复检。被拒绝时后端返回 4xx + 可读理由
 * （transport 会把 `error` 抛成 Error），所以调用方只需处理异常。
 */
export async function apiRepairSelfcheck(
  token: string,
  userId: string,
  req: { action: "adopt" | "archive"; nodeId: string; filenames: string[]; setPrimary?: boolean },
  transport: Transport = defaultTransport(),
): Promise<DebugSelfcheckRepairResult> {
  return transport.request("debug:repairSelfcheck", {
    _url: debugPath(`/api/debug/selfcheck/${encodeURIComponent(userId)}/repair`, token),
    _method: "POST",
    action: req.action,
    nodeId: req.nodeId,
    filenames: req.filenames,
    ...(req.setPrimary === undefined ? {} : { setPrimary: req.setPrimary }),
  }) as Promise<DebugSelfcheckRepairResult>;
}

// ---------------------------------------------------------------------------
// Debug token - issued by the cookie-auth-gated /api/debug-token endpoint so
// the in-app "triple-click 关于" shortcut can open /debug?token=... without the
// user typing the secret. Unlike debugApi above, this is a normal authenticated
// call (no token in the URL); the cookie session is the gate. Returns
// { token: null } when DEBUG_TOKEN is unset (dashboard disabled).
// ---------------------------------------------------------------------------

export async function apiGetDebugToken(transport: Transport = defaultTransport()): Promise<{ token: string | null }> {
  return transport.request("debug-token", { _url: "/api/debug-token" }) as Promise<{ token: string | null }>;
}
