/**
 * Debug dashboard page — mounted at the /debug route (see index.tsx).
 *
 * Polls the token-guarded /api/debug/* endpoints every 1.5s and renders four
 * read-only panels: process info, in-flight agent turns, write-lock queue, and
 * data-version / LLM config. The whole point: answer "which turn is the backend
 * on right now, and which step is it stuck on?" without digging through trace logs.
 *
 * This page is intentionally standalone — it does NOT use Layout / DeviceContext /
 * auth. The token comes from the ?token= URL param (or sessionStorage) and the
 * backend's DEBUG_TOKEN env gates access. Opens in a browser tab at
 * http://localhost:3001/debug?token=xxx (desktop) or /debug?token=xxx (server).
 */

import { useEffect, useState, useCallback, useRef, Fragment } from "react";
import { confirmDialog } from "../components/AppDialog/index.js";
import {
  debugApi,
  apiRunSelfcheck,
  apiRepairSelfcheck,
  type DebugProcessInfo,
  type DebugTurnEntry,
  type DebugCompletedTurn,
  type DebugLockEntry,
  type DebugDataVersionInfo,
  type DebugLlmConfigInfo,
  type DebugBatchSummary,
  type DebugCacheHitListResponse,
  type DebugSelfcheckFinding,
  type DebugSelfcheckResult,
} from "../services/api/index.js";
import { formatCompact, formatHitRate } from "../utils/cache-stats-format.js";
import { getDefaultBaseUrl, apiAbortChat } from "../services/api/index.js";
import { buildSessionHintHref } from "../services/session-hint.js";

const POLL_MS = 1500;
// 缓存命中率是重型派生查询（全量扫描 traces/agents），与快接口分开低频轮询，
// 避免它拖慢整页、避免 1.5s 无防重堆积压垮后端。
const CACHE_HIT_POLL_MS = 10_000;
const TRACE_LINK_BASE = "/api/traces";

// ---------------------------------------------------------------------------
// Token + userId resolution — URL ?token= / ?userId= take precedence, else
// sessionStorage / "default". The batches endpoint is per-user, so the debug
// page needs to know which user's batches to poll.
// ---------------------------------------------------------------------------

function resolveToken(): string | null {
  const fromUrl = new URLSearchParams(window.location.search).get("token");
  if (fromUrl) {
    sessionStorage.setItem("kw-debug-token", fromUrl);
    return fromUrl;
  }
  const fromStorage = sessionStorage.getItem("kw-debug-token");
  return fromStorage && fromStorage.length > 0 ? fromStorage : null;
}

function resolveUserId(): string {
  const fromUrl = new URLSearchParams(window.location.search).get("userId");
  if (fromUrl && fromUrl.length > 0) return fromUrl;
  return "default";
}

// ---------------------------------------------------------------------------
// Phase badge colors
// ---------------------------------------------------------------------------

const PHASE_STYLE: Record<DebugTurnEntry["phase"], { color: string; bg: string; label: string }> = {
  queued:          { color: "#666",    bg: "#eee", label: "排队中" },
  waiting_llm:     { color: "#0b5fa5", bg: "#e0efff", label: "等LLM" },
  executing_tool:  { color: "#9a5b00", bg: "#fff1d6", label: "执行工具" },
  post_processing: { color: "#6a2b8c", bg: "#f3e6fb", label: "后处理" },
  done:            { color: "#1a7d33", bg: "#e1f5e7", label: "完成" },
  error:           { color: "#a52323", bg: "#fde2e2", label: "错误" },
};

function shortId(id: string | null, n = 8): string {
  if (!id) return "—";
  return id.length <= n ? id : id.slice(0, n);
}

function fmtMs(ms: number | null): string {
  if (ms === null) return "—";
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function fmtSec(sec: number | null): string {
  if (sec === null) return "—";
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  return `${m}m${sec % 60}s`;
}

// ---------------------------------------------------------------------------
// Main page
// ---------------------------------------------------------------------------

export function DebugPage(): React.ReactElement {
  const token = resolveToken();
  const userId = resolveUserId();
  const [process, setProcess] = useState<DebugProcessInfo | null>(null);
  const [turns, setTurns] = useState<DebugTurnEntry[]>([]);
  const [lastCompleted, setLastCompleted] = useState<DebugCompletedTurn | null>(null);
  const [recentCompleted, setRecentCompleted] = useState<DebugCompletedTurn[]>([]);
  const [locks, setLocks] = useState<DebugLockEntry[]>([]);
  const [dataVersion, setDataVersion] = useState<DebugDataVersionInfo | null>(null);
  const [llm, setLlm] = useState<DebugLlmConfigInfo | null>(null);
  const [batches, setBatches] = useState<DebugBatchSummary[]>([]);
  // M7-T9：会话缓存命中率派生视图（失败 → null → Empty，不断整页）。
  const [cacheHit, setCacheHit] = useState<DebugCacheHitListResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lastUpdate, setLastUpdate] = useState<number | null>(null);
  const [now, setNow] = useState<number>(Date.now());

  // 快慢分离：快接口（百毫秒级）各自落盘，不等最慢的 cacheHit；
  // inflight  guard 防上一轮未回来就叠新一轮（慢查询在途时 1.5s  tick 直接跳过）。
  const fastInflight = useRef(false);
  const slowInflight = useRef(false);

  const pollFast = useCallback(async () => {
    if (!token || fastInflight.current) return;
    fastInflight.current = true;
    try {
      const [p, t, l, dv, ll, bs] = await Promise.all([
        debugApi.process(token),
        debugApi.turns(token),
        debugApi.locks(token),
        debugApi.dataVersion(token),
        debugApi.llmConfig(token).catch(() => null),
        debugApi.batches(token, userId).catch(() => [] as DebugBatchSummary[]),
      ]);
      setProcess(p);
      setTurns(t.turns);
      setLastCompleted(t.lastCompleted);
      setRecentCompleted(t.recentCompleted ?? []);
      setLocks(l);
      setDataVersion(dv);
      setLlm(ll);
      setBatches(bs);
      setError(null);
      setLastUpdate(Date.now());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      fastInflight.current = false;
    }
  }, [token, userId]);

  const pollSlow = useCallback(async () => {
    if (!token || slowInflight.current) return;
    slowInflight.current = true;
    try {
      const ch = await debugApi.cacheHit(token, userId);
      setCacheHit(ch);
      setLastUpdate(Date.now());
    } catch {
      // 慢查询失败不断整页：保留上次数据（fail-open），快区照常更新。
    } finally {
      slowInflight.current = false;
    }
  }, [token, userId]);

  // 兼容旧 poll 语义（终止 turn/批次操作后手动刷新快区）。
  const poll = useCallback(async () => { await pollFast(); }, [pollFast]);

  useEffect(() => {
    if (!token) return;
    void pollFast();
    void pollSlow();
    const fastId = setInterval(() => { void pollFast(); }, POLL_MS);
    const slowId = setInterval(() => { void pollSlow(); }, CACHE_HIT_POLL_MS);
    const nowId = setInterval(() => { setNow(Date.now()); }, 1000);
    return () => { clearInterval(fastId); clearInterval(slowId); clearInterval(nowId); };
  }, [pollFast, pollSlow, token]);

  if (!token) {
    return (
      <Shell>
        <Banner kind="error">
          未提供 debug token。请用 <code>/debug?token=你的DEBUG_TOKEN</code> 打开。
          DEBUG_TOKEN 在后端 .env 中配置（未配置时调试接口全部返回 403）。
        </Banner>
      </Shell>
    );
  }

  return (
    <Shell>
      <Header lastUpdate={lastUpdate} now={now} error={error} token={token} />
      {error && process === null ? (
        <Banner kind="error">后端调试接口不可达：{error}<br />确认后端已启动且 .env 配置了匹配的 DEBUG_TOKEN。</Banner>
      ) : (
        <>
          <Section title="进程基础信息">
            {process ? <ProcessTable info={process} now={now} /> : <Skeleton />}
          </Section>
          <Section title={`运行中的 Turn（${turns.length}）`} highlight={turns.length > 0}>
            {turns.length === 0 ? <Empty>当前无运行中的 turn</Empty> : <TurnsTable turns={turns} baseUrl={getDefaultBaseUrl()} token={token} now={now} onTerminated={poll} />}
          </Section>
          <Section title={`最近完成的 Turn（${recentCompleted.length}）`}>
            {recentCompleted.length === 0
              ? <Empty>暂无已完成的 turn</Empty>
              : <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  {recentCompleted.map((t) => <CompletedTurnView key={t.traceId} turn={t} baseUrl={getDefaultBaseUrl()} token={token} />)}
                </div>}
          </Section>
          <Section title={`长程任务批次（${batches.length}）`} highlight={batches.some((b) => b.status === "running")}>
            {batches.length === 0
              ? <Empty>用户「{userId}」无批次记录（URL 加 ?userId=xxx 切换用户）</Empty>
              : <BatchesView batches={batches} userId={userId} baseUrl={getDefaultBaseUrl()} token={token} onControl={poll} />}
          </Section>
          <Section title="自检（第一层只读探针 → 新聊天 Session）">
            <SelfcheckView userId={userId} token={token} />
          </Section>
          <Section title="上一条消息（已完成）">
            {lastCompleted ? <CompletedTurnView turn={lastCompleted} baseUrl={getDefaultBaseUrl()} token={token} /> : <Empty>尚无已完成的 turn</Empty>}
          </Section>
          <Section title="写锁 / 队列">
            <LocksTable locks={locks} now={now} />
          </Section>
          <Section title={`会话缓存命中率（${cacheHit ? cacheHit.sessions.length : "…"}）`}>
            {cacheHit ? <CacheHitView data={cacheHit} /> : <Empty>尚无派生数据（新 turn 跑完后自动生成）</Empty>}
          </Section>
          <Section title="数据版本 / 迁移 / LLM 配置">
            <VersionLlmGrid dataVersion={dataVersion} llm={llm} />
          </Section>
        </>
      )}
    </Shell>
  );
}

// ---------------------------------------------------------------------------
// Layout primitives
// ---------------------------------------------------------------------------

function Shell({ children }: { children: React.ReactNode }): React.ReactElement {
  return (
    <div style={{ fontFamily: "ui-monospace, Menlo, Consolas, monospace", fontSize: 13, background: "#fafafa", color: "#222", padding: "16px 20px", boxSizing: "border-box", height: "100vh", overflowY: "auto" }}>
      {children}
    </div>
  );
}

function Header({ lastUpdate, now, error, token }: { lastUpdate: number | null; now: number; error: string | null; token: string }): React.ReactElement {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12, borderBottom: "1px solid #ddd", paddingBottom: 8 }}>
      <div>
        <strong style={{ fontSize: 16 }}>KnowledgeWorld · Debug Dashboard</strong>
        <span style={{ marginLeft: 12, color: "#888" }}>
          {lastUpdate ? `更新于 ${fmtSec(Math.max(0, Math.round((now - lastUpdate) / 1000)))} 前` : "加载中…"}
        </span>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        {error && <span style={{ color: "#a52323" }}>● 部分请求失败</span>}
        <span style={{ color: "#888" }}>token: {shortId(token, 6)}…</span>
      </div>
    </div>
  );
}

function Banner({ kind, children }: { kind: "error" | "info"; children: React.ReactNode }): React.ReactElement {
  const bg = kind === "error" ? "#fde2e2" : "#e0efff";
  const color = kind === "error" ? "#a52323" : "#0b5fa5";
  return <div style={{ background: bg, color, padding: "12px 14px", borderRadius: 6, lineHeight: 1.6 }}>{children}</div>;
}

function Section({ title, children, highlight }: { title: string; children: React.ReactNode; highlight?: boolean }): React.ReactElement {
  return (
    <section style={{ marginTop: 16 }}>
      <h2 style={{ fontSize: 14, margin: "0 0 6px", color: highlight ? "#9a5b00" : "#444" }}>
        {highlight && "▸ "}{title}
      </h2>
      {children}
    </section>
  );
}

function Skeleton(): React.ReactElement {
  return <div style={{ color: "#aaa" }}>加载中…</div>;
}

function Empty({ children }: { children: React.ReactNode }): React.ReactElement {
  return <div style={{ color: "#aaa", padding: "4px 0" }}>{children}</div>;
}

// ---------------------------------------------------------------------------
// M7-T9：会话缓存命中率 Section（§2.4 三纪律：null→—、不凑 100%、样本量 cache_rows）。
// ---------------------------------------------------------------------------

export function CacheHitView({ data }: { data: DebugCacheHitListResponse }): React.ReactElement {
  if (data.sessions.length === 0 && data.unattributed_files === 0) {
    return <Empty>暂无会话缓存数据</Empty>;
  }
  return (
    <div>
      <table style={{ borderCollapse: "collapse", width: "100%" }}>
        <thead>
          <tr style={{ textAlign: "left", color: "#888" }}>
            <th>session</th><th>标题</th><th>requests</th><th>cacheRead</th><th>input</th>
            <th>hitRate</th><th>cache_rows</th>
          </tr>
        </thead>
        <tbody>
          {data.sessions.map((s) => (
            <tr key={s.session_id} style={{ borderTop: "1px solid #eee" }}>
              <td>{s.session_id}</td>
              <td>{s.title ?? "—"}</td>
              <td>{s.requests}</td>
              <td>{formatCompact(s.cacheRead)}</td>
              <td>{formatCompact(s.input)}</td>
              <td>{formatHitRate(s.hitRate)}</td>
              <td>{s.cache_rows}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {data.unattributed_files > 0 && (
        <div style={{ color: "#888", marginTop: 4 }}>
          未归属文件 {data.unattributed_files}（老 trace，无会话归属）
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

function ProcessTable({ info, now }: { info: DebugProcessInfo; now: number }): React.ReactElement {
  const liveUptime = Math.max(0, Math.round((now - info.startedAt) / 1000));
  const startedAtStr = new Date(info.startedAt).toLocaleString();
  const rows: Array<[string, React.ReactNode]> = [
    ["commit", info.build.commit.slice(0, 12)],
    ["version", info.build.version],
    ["buildTime", info.build.buildTime],
    ["platform", `${info.platform} / ${info.arch}`],
    ["node", info.nodeVersion],
    ["pid", String(info.pid)],
    ["cwd", info.cwd],
    ["dataDir", info.dataDir],
    ["启动时间", startedAtStr],
    ["存活时长", fmtSec(liveUptime)],
    ["DEBUG_COMMITS", String(info.env.enableDebugCommits)],
    ["REPLAY_API", String(info.env.enableReplayApi)],
  ];
  return (
    <table style={tableStyle}>
      <tbody>
        {rows.map(([k, v]) => (
          <tr key={k}><td style={keyCellStyle}>{k}</td><td style={valCellStyle}>{v}</td></tr>
        ))}
      </tbody>
    </table>
  );
}

function TurnsTable({ turns, baseUrl, token, now, onTerminated }: { turns: DebugTurnEntry[]; baseUrl: string; token: string; now: number; onTerminated: () => void }): React.ReactElement {
  const [confirming, setConfirming] = useState<string | null>(null);
  const [stopping, setStopping] = useState<string | null>(null);

  async function stop(t: DebugTurnEntry): Promise<void> {
    if (!t.sessionId || stopping) return;
    setStopping(t.traceId);
    try {
      await apiAbortChat(t.userId, t.sessionId);
    } catch { /* 中止失败 likewise 刷新列表看现状 */ }
    setStopping(null);
    setConfirming(null);
    onTerminated();
  }

  return (
    <table style={tableStyle}>
      <thead>
        <tr>{["traceId", "会话", "消息", "phase", "轮次", "当前工具", "上次工具耗时", "运行时长", "锁持有", "操作"].map((h) => <th key={h} style={thStyle}>{h}</th>)}</tr>
      </thead>
      <tbody>
        {turns.map((t) => {
          const ps = PHASE_STYLE[t.phase];
          const traceHref = `${baseUrl}${TRACE_LINK_BASE}/${t.userId}/${t.traceId}?token=${encodeURIComponent(token)}`;
          return (
            <Fragment key={t.traceId}>
              <tr>
                <td style={valCellStyle}>
                  <a href={traceHref} target="_blank" rel="noreferrer" style={{ color: "#0b5fa5" }}>{shortId(t.traceId)}</a>
                </td>
                <td style={{ ...valCellStyle, maxWidth: 140, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={t.sessionId ?? ""}>
                  {t.session_title ?? shortId(t.sessionId)}
                </td>
                <td style={{ ...valCellStyle, maxWidth: 220, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={t.userMessagePreview}>{t.userMessagePreview}</td>
                <td style={valCellStyle}><span style={{ color: ps.color, background: ps.bg, padding: "1px 6px", borderRadius: 3 }}>{ps.label}</span></td>
                <td style={valCellStyle}>{t.roundIndex}</td>
                <td style={valCellStyle}>{t.currentToolName ?? "—"}</td>
                <td style={valCellStyle}>{fmtMs(t.lastToolDurationMs)}</td>
                <td style={valCellStyle}>{fmtSec(t.elapsedSec)}</td>
                <td style={valCellStyle}>{fmtSec(t.lockHoldSec)}</td>
                <td style={valCellStyle}>
                  {!t.sessionId ? "—" : confirming === t.traceId ? (
                    <>
                      <button type="button" disabled={stopping === t.traceId} onClick={() => void stop(t)} style={{ color: "#fff", background: "#d32f2f", border: "none", borderRadius: 4, padding: "2px 8px", cursor: "pointer", marginRight: 4 }}>
                        {stopping === t.traceId ? "停止中…" : "确认终止"}
                      </button>
                      <button type="button" disabled={stopping === t.traceId} onClick={() => setConfirming(null)} style={{ border: "1px solid #ddd", borderRadius: 4, padding: "2px 8px", cursor: "pointer", background: "#fff" }}>
                        取消
                      </button>
                    </>
                  ) : (
                    <button type="button" disabled={stopping !== null} onClick={() => setConfirming(t.traceId)} style={{ border: "1px solid #ddd", borderRadius: 4, padding: "2px 8px", cursor: "pointer", background: "#fff" }}>
                      终止
                    </button>
                  )}
                </td>
              </tr>
              {t.timeline.length > 0 && (
                <tr>
                  <td style={valCellStyle} colSpan={10}>
                    <TimelineBar segments={t.timeline} now={now} />
                  </td>
                </tr>
              )}
            </Fragment>
          );
        })}
      </tbody>
    </table>
  );
}

function CompletedTurnView({ turn, baseUrl, token }: { turn: DebugCompletedTurn; baseUrl: string; token: string }): React.ReactElement {
  const agg = turn.aggregate;
  const ps = PHASE_STYLE[turn.phase] ?? PHASE_STYLE.done;
  const traceHref = `${baseUrl}${TRACE_LINK_BASE}/${turn.userId}/${turn.traceId}?token=${encodeURIComponent(token)}`;
  return (
    <div>
      <div style={{ marginBottom: 6, display: "flex", gap: 16, flexWrap: "wrap", alignItems: "center" }}>
        <span><a href={traceHref} target="_blank" rel="noreferrer" style={{ color: "#0b5fa5" }}>{shortId(turn.traceId)}</a></span>
        <span style={{ color: "#888" }}>会话：{turn.session_title ?? shortId(turn.sessionId)}</span>
        <span style={{ color: "#888" }} title={turn.userMessagePreview}>「{turn.userMessagePreview.length > 40 ? turn.userMessagePreview.slice(0, 40) + "…" : turn.userMessagePreview}」</span>
        <span style={{ color: ps.color, background: ps.bg, padding: "1px 6px", borderRadius: 3 }}>{ps.label}</span>
        <span style={{ color: "#888" }}>总耗时 <strong style={{ color: "#222" }}>{fmtSec(turn.elapsedSec)}</strong></span>
      </div>
      {turn.timeline.length > 0 && <TimelineBar segments={turn.timeline} now={turn.finishedAt} />}
      {agg && (
        <div style={{ marginTop: 6, fontSize: 12, color: "#444" }}>
          等LLM <strong style={{ color: "#0b5fa5" }}>{fmtMs(agg.waitingLlmMs)}</strong>
          {" · "}
          工具执行 <strong style={{ color: "#9a5b00" }}>{fmtMs(agg.executingToolMs)}</strong>
          {agg.subagentLlmMs > 0 && (
            <>
              {" = 实际工具 "}<strong style={{ color: "#9a5b00" }}>{fmtMs(agg.effectiveToolMs)}</strong>
              {" + 子代理LLM "}<strong style={{ color: "#6a2b8c" }}>{fmtMs(agg.subagentLlmMs)}</strong>
            </>
          )}
          {" · "}
          占比 等LLM {pct(agg.waitingLlmMs, agg.totalMs)} / 工具 {pct(agg.executingToolMs, agg.totalMs)}
          {agg.subagentLlmMs > 0 && (
            <span style={{ color: "#6a2b8c" }}>（含子代理LLM {pct(agg.subagentLlmMs, agg.totalMs)}）</span>
          )}
          {Object.keys(agg.perToolMs).length > 0 && (
            <span style={{ color: "#888" }}>（{Object.entries(agg.perToolMs).map(([k, v]) => `${k}:${fmtMs(v)}`).join(", ")}）</span>
          )}
        </div>
      )}
    </div>
  );
}

function TimelineBar({ segments, now }: { segments: DebugTurnEntry["timeline"]; now: number }): React.ReactElement {
  const computed = segments.map((s) => ({ ...s, dur: s.ended ? s.durationMs : Math.max(0, now - s.startAt) }));
  const total = computed.reduce((sum, s) => sum + s.dur, 0);
  if (total <= 0) return <span style={{ color: "#aaa" }}>—</span>;
  // Any segment carries a sub-agent breakdown? If so render the breakdown rows.
  const subSegments = computed.filter((s) => s.subagent);
  return (
    <div>
      <div style={{ display: "flex", gap: 1, alignItems: "center", flexWrap: "wrap" }}>
        {computed.map((s, i) => {
          const w = `${(s.dur / total) * 100}%`;
          const isWait = s.phase === "waiting_llm";
          const bg = isWait ? "#bcd9f5" : "#ffd9a0";
          const label = isWait ? "等LLM" : (s.toolName ?? "工具");
          return (
            <span key={i} style={{ display: "inline-flex", alignItems: "center", minWidth: 60 }} title={`${label}: ${fmtMs(s.dur)}${s.ended ? "" : " (进行中)"}`}>
              <span style={{ background: bg, color: "#333", padding: "1px 5px", borderRadius: 3, marginRight: 4, display: "inline-block", width: w, minWidth: 8, maxWidth: 120 }} />
              <span style={{ color: "#666", fontSize: 11 }}>{label} {fmtMs(s.dur)}{s.ended ? "" : "…"}</span>
            </span>
          );
        })}
      </div>
      {subSegments.map((s, i) => {
        const sa = s.subagent!;
        const saTotal = sa.subagentLlmMs + sa.subagentToolMs;
        return (
          <div key={`sub${i}`} style={{ marginTop: 4, padding: "4px 8px", background: "#fff7ed", border: "1px solid #fed7aa", borderRadius: 4, fontSize: 11, color: "#9a3412" }}>
            <strong>{sa.toolName}</strong> 子代理分解（{sa.stepCount} 步）：
            等 LLM <strong>{fmtMs(sa.subagentLlmMs)}</strong>{saTotal > 0 ? `（${pct(sa.subagentLlmMs, saTotal)}）` : ""}
            {" · "}内部工具 <strong>{fmtMs(sa.subagentToolMs)}</strong>{saTotal > 0 ? `（${pct(sa.subagentToolMs, saTotal)}）` : ""}
            {sa.perStepMs && sa.perStepMs.length > 0 && (
              <span style={{ color: "#a16207", marginLeft: 8 }}>
                每步: {sa.perStepMs.map((p) => `#${p.step}(L${Math.round(p.llmMs / 1000)}s/T${Math.round(p.toolMs / 1000)}s)`).join(" ")}
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}

function pct(part: number, total: number): string {
  if (total <= 0) return "—";
  return `${Math.round((part / total) * 100)}%`;
}

// ---------------------------------------------------------------------------
// Batches (S12a) — long-task batch task tree
// ---------------------------------------------------------------------------

const BATCH_STATUS_STYLE: Record<string, { color: string; bg: string; label: string }> = {
  planning: { color: "#6a2b8c", bg: "#f3e6fb", label: "规划中" },
  running:  { color: "#9a5b00", bg: "#fff1d6", label: "运行中" },
  reviewing:{ color: "#0b5fa5", bg: "#e0efff", label: "评审中" },
  completed:{ color: "#1a7d33", bg: "#e1f5e7", label: "完成" },
  failed:   { color: "#a52323", bg: "#fde2e2", label: "失败" },
  interrupted: { color: "#666", bg: "#eee", label: "中断" },
};

const TASK_STATUS_STYLE: Record<string, { color: string; bg: string; label: string }> = {
  pending:   { color: "#666",    bg: "#eee",     label: "待派" },
  running:   { color: "#9a5b00", bg: "#fff1d6",  label: "运行" },
  completed: { color: "#1a7d33", bg: "#e1f5e7",  label: "完成" },
  failed:    { color: "#a52323", bg: "#fde2e2",  label: "失败" },
  skipped:   { color: "#666",    bg: "#eee",     label: "跳过" },
  // 中断（batch-36536）：重启后 running/suspended 由 scanForResume 标 interrupted，
  // 缺了这条会回退显示英文原文，与批次级"规划中"并列造成"在跑又中断"的误读。
  interrupted: { color: "#8a6d00", bg: "#fdf3d7", label: "中断" },
};

function statusStyle(table: Record<string, { color: string; bg: string; label: string }>, status: string): { color: string; bg: string; label: string } {
  return table[status] ?? { color: "#666", bg: "#eee", label: status };
}

function BatchesView({ batches, userId, baseUrl, token, onControl }: { batches: DebugBatchSummary[]; userId: string; baseUrl: string; token: string; onControl: () => void }): React.ReactElement {
  return (
    <div>
      {batches.map((b) => (
        <BatchCard key={b.batchId} batch={b} userId={userId} baseUrl={baseUrl} token={token} onControl={onControl} />
      ))}
    </div>
  );
}

function BatchCard({ batch, userId, baseUrl, token, onControl }: { batch: DebugBatchSummary; userId: string; baseUrl: string; token: string; onControl: () => void }): React.ReactElement {
  const bs = statusStyle(BATCH_STATUS_STYLE, batch.status);
  const traceHref = `${baseUrl}${TRACE_LINK_BASE}/${encodeURIComponent(userId)}/${encodeURIComponent(batch.traceId)}?token=${encodeURIComponent(token)}`;
  const isRunning = batch.status === "running" || batch.status === "planning";
  const [busy, setBusy] = useState(false);

  const control = async (fn: () => Promise<unknown>): Promise<void> => {
    setBusy(true);
    try { await fn(); } finally { setBusy(false); onControl(); }
  };

  return (
    <div style={{ marginBottom: 12, border: "1px solid #ddd", borderRadius: 6, padding: "8px 10px", background: "#fff" }}>
      <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "center", marginBottom: 6 }}>
        <strong>{batch.batchId}</strong>
        <span style={{ color: bs.color, background: bs.bg, padding: "1px 6px", borderRadius: 3 }}>{bs.label}</span>
        <span style={{ color: "#888" }} title={batch.userRequest}>
          「{batch.userRequest.length > 50 ? batch.userRequest.slice(0, 50) + "…" : batch.userRequest}」
        </span>
        <span style={{ color: "#888" }}>并发 {batch.concurrency} · 任务 {batch.taskCount}</span>
        <a href={traceHref} target="_blank" rel="noreferrer" style={{ color: "#0b5fa5" }}>trace {shortId(batch.traceId)}</a>
        <span style={{ color: "#aaa", fontSize: 11 }}>更新 {new Date(batch.updatedAt).toLocaleString()}</span>
        {isRunning && (
          <span style={{ display: "inline-flex", gap: 4, marginLeft: "auto" }}>
            <button type="button" disabled={busy} style={btnStyle} onClick={() => void control(() => debugApi.pauseBatch(token, userId, batch.batchId))}>暂停</button>
            <button type="button" disabled={busy} style={btnStyle} onClick={() => void control(() => debugApi.stepBatch(token, userId, batch.batchId))}>单步</button>
            <button type="button" disabled={busy} style={btnStyle} onClick={() => void control(() => debugApi.resumeBatch(token, userId, batch.batchId))}>继续</button>
          </span>
        )}
      </div>
      <BatchTreeTable batch={batch} baseUrl={baseUrl} userId={userId} token={token} onControl={onControl} />
    </div>
  );
}

const btnStyle: React.CSSProperties = { fontSize: 11, padding: "2px 8px", cursor: "pointer", border: "1px solid #bbb", borderRadius: 3, background: "#fff" };

function BatchTreeTable({ batch, baseUrl, userId, token, onControl }: { batch: DebugBatchSummary; baseUrl: string; userId: string; token: string; onControl: () => void }): React.ReactElement {
  const [rerunBusy, setRerunBusy] = useState<string | null>(null);
  // Build child lookup + compute depth by walking parentId chain (root = depth 0).
  const depthById = new Map<string, number>();
  for (const t of batch.tasks) {
    let depth = 0;
    let cur: string | null = t.id;
    const guard = new Set<string>();
    while (cur && batch.tasks.find((x) => x.id === cur)?.parentId && !guard.has(cur)) {
      guard.add(cur);
      cur = batch.tasks.find((x) => x.id === cur)?.parentId ?? null;
      depth++;
    }
    depthById.set(t.id, depth);
  }
  // Sort: root first, then by depth then id for a stable tree-ish order.
  const sorted = [...batch.tasks].sort((a, b) => {
    const da = depthById.get(a.id) ?? 0;
    const db = depthById.get(b.id) ?? 0;
    return da !== db ? da - db : (a.id < b.id ? -1 : 1);
  });
  const rerun = async (taskId: string): Promise<void> => {
    setRerunBusy(taskId);
    try { await debugApi.rerunTask(token, userId, batch.batchId, taskId); } finally { setRerunBusy(null); onControl(); }
  };
  return (
    <table style={tableStyle}>
      <thead>
        <tr>{["id", "状态", "类型", "描述", "尝试", "报告摘要", "trace", "操作"].map((h) => <th key={h} style={thStyle}>{h}</th>)}</tr>
      </thead>
      <tbody>
        {sorted.map((t) => {
          const ts = statusStyle(TASK_STATUS_STYLE, t.status);
          const isRoot = t.id === batch.rootTaskId;
          const depth = depthById.get(t.id) ?? 0;
          const traceHref = `${baseUrl}${TRACE_LINK_BASE}/${encodeURIComponent(userId)}/${encodeURIComponent(batch.traceId)}?token=${encodeURIComponent(token)}#task-${encodeURIComponent(t.id)}`;
          const canRerun = t.status === "completed" || t.status === "failed";
          return (
            <tr key={t.id}>
              <td style={{ ...valCellStyle, fontFamily: "ui-monospace, monospace" }}>
                {"·".repeat(depth * 2)}{isRoot ? <strong>{t.id}</strong> : t.id}
              </td>
              <td style={valCellStyle}>
                <span style={{ color: ts.color, background: ts.bg, padding: "1px 6px", borderRadius: 3 }}>{ts.label}</span>
              </td>
              <td style={valCellStyle}>{t.type}</td>
              <td style={{ ...valCellStyle, maxWidth: 280, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={t.label}>{t.label}</td>
              <td style={valCellStyle}>{t.attempt}</td>
              <td style={{ ...valCellStyle, maxWidth: 280, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={t.reportSummary ?? ""}>
                {t.reportSummary ?? "—"}
              </td>
              <td style={valCellStyle}>
                <a href={traceHref} target="_blank" rel="noreferrer" style={{ color: "#0b5fa5" }}>查看</a>
              </td>
              <td style={valCellStyle}>
                {canRerun
                  ? <button type="button" disabled={rerunBusy === t.id} style={btnStyle} onClick={() => void rerun(t.id)}>{rerunBusy === t.id ? "…" : "重跑"}</button>
                  : <span style={{ color: "#ccc" }}>—</span>}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

// ---------------------------------------------------------------------------
// 自检 Section（L3 Debug 入口）：手动触发，不轮询。跑完报告进新聊天 Session。
// 会话切换由后端两半写全（chat 索引 + view-state 全局指针）；链接再带
// ?session= 显式交接，避免「其它标签页 LWW 推回旧指针」时开错会话。
// ---------------------------------------------------------------------------

/** 修复工具 → 按钮文案（`toolHint.tool` 是唯一事实来源，前端不猜动作语义）。 */
const REPAIR_LABEL: Record<string, string> = {
  adopt_page: "认领（登记为页面）",
  archive_page: "归档（移入 archive/）",
  backfill_binding: "修复绑定",
};

/** 工具名 → 后端 repair 路由的 action；未支持的工具不给按钮（走聊天里的确认流程）。 */
function repairActionOf(tool: string): "adopt" | "archive" | null {
  if (tool === "adopt_page") return "adopt";
  if (tool === "archive_page") return "archive";
  return null;
}

/** 从 toolHint.args 里取出后端需要的参数（前端**只照抄探针给的参数**，不自己拼）。 */
function repairParamsOf(finding: DebugSelfcheckFinding): {
  action: "adopt" | "archive";
  nodeId: string;
  filenames: string[];
  setPrimary?: boolean;
} | null {
  const hint = finding.fix?.toolHint;
  if (!hint) return null;
  const action = repairActionOf(hint.tool);
  if (!action) return null;
  const args = hint.args ?? {};
  const nodeId = typeof args.nodeId === "string" ? args.nodeId : finding.evidence.nodeId;
  const filenames = Array.isArray(args.filenames)
    ? args.filenames.filter((f): f is string => typeof f === "string")
    : [];
  if (typeof nodeId !== "string" || nodeId.length === 0 || filenames.length === 0) return null;
  return { action, nodeId, filenames, ...(args.setPrimary === true ? { setPrimary: true } : {}) };
}

function SelfcheckView({ userId, token }: { userId: string; token: string }): React.ReactElement {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<DebugSelfcheckResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [repairNote, setRepairNote] = useState<string | null>(null);

  const run = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const r = await apiRunSelfcheck(token, userId);
      setResult(r);
    } catch (err) {
      setError(`自检失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  /**
   * 修盘一律先确认（零容忍约定）：确认框里必须同时给出①错在哪 ②修复方案 ③修复后效果。
   * 修前快照与复检由后端 `runRepairAction` 保证，回执里带 hash 与复检结论。
   */
  const repair = async (finding: DebugSelfcheckFinding): Promise<void> => {
    const params = repairParamsOf(finding);
    const tool = finding.fix?.toolHint?.tool ?? "";
    if (!params) {
      setError(
        `这条 finding 无法在本页执行（工具 ${tool || "未指定"} 暂不支持一键修复，或参数不完整），请按详情里的步骤人工处理。`,
      );
      return;
    }
    const plan =
      params.action === "adopt"
        ? "登记进 node.json 的 html_files（无损：不改变你看到的页面）"
        : "把文件移入 archive/ 并从 html_files 摘除（可恢复：archive/ 里仍可打开）";
    const confirmed = await confirmDialog({
      title: `即将执行「${REPAIR_LABEL[tool] ?? tool}」`,
      message:
        `① 错在哪：${finding.title}\n节点：${params.nodeId}\n文件：${params.filenames.join("、")}\n\n` +
        `② 修复方案：${plan}\n\n` +
        `③ 修复后效果：重跑 ${finding.fix?.recheck.probe ?? "A4"}，期望 ${finding.fix?.recheck.expect ?? "该节点差值为 0"}\n\n` +
        `修前会自动留 Git 快照（可回退）。继续？`,
      confirmLabel: "继续执行",
      tone: "warning",
    });
    if (!confirmed) return;

    setBusy(true);
    setError(null);
    setRepairNote(null);
    try {
      const r = await apiRepairSelfcheck(token, userId, params);
      setRepairNote(r.display);
      // 修完立刻重跑，让页面上的 finding 列表反映修复后的真实状态
      setResult(await apiRunSelfcheck(token, userId));
    } catch (err) {
      setError(`修复失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const findings = result?.report?.findings ?? [];

  return (
    <div>
      <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 6 }}>
        <button type="button" disabled={busy} style={btnStyle} onClick={() => void run()}>
          {busy ? "自检中…" : "运行自检"}
        </button>
        <span style={{ color: "#888", fontSize: 12 }}>
          A4 孤儿页 / A1 绑定失效 / D1 parent 悬空（只读探针，不动盘）
        </span>
      </div>
      {error && <div style={{ color: "#a52323" }}>{error}</div>}
      {repairNote && <div style={{ color: "#0b6b3a", marginBottom: 4 }}>修复回执：{repairNote}</div>}
      {result && (
        <div style={{ background: "#fff", border: "1px solid #ddd", borderRadius: 6, padding: "8px 10px" }}>
          <div>
            共 {result.summary.total} 条：info {result.summary.byLevel.info} / warn {result.summary.byLevel.warn} / error {result.summary.byLevel.error}
            ；有修复工具 {result.summary.withToolHint} 条{result.probeErrors > 0 && `；探针失败 ${result.probeErrors} 个（已跳过）`}。
          </div>
          <div style={{ marginTop: 4 }}>
            报告已投进聊天框新 Session <code>{shortId(result.sessionId)}</code>。
            <a
              href={buildSessionHintHref(result.sessionId)}
              target="_blank"
              rel="noreferrer"
              style={{ color: "#0b5fa5" }}
            >
              打开这个会话
            </a>
            （主界面默认恢复你上次看过的会话，走这个链接才直接落在报告上。）
          </div>
          {findings.length > 0 && (
            <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 6 }}>
              {findings.map((f, i) => {
                const params = repairParamsOf(f);
                return (
                  <div
                    key={`${f.checkId}-${i}`}
                    style={{ border: "1px solid #eee", borderRadius: 4, padding: "6px 8px", background: "#fafafa" }}
                  >
                    <div style={{ fontWeight: 600 }}>
                      [{f.checkId}/{f.level}] {f.title}
                    </div>
                    <div style={{ whiteSpace: "pre-wrap", color: "#444", margin: "4px 0" }}>{f.detail}</div>
                    {f.evidence.route && (
                      <a
                        href={f.evidence.route}
                        target="_blank"
                        rel="noreferrer"
                        style={{ color: "#0b5fa5", fontSize: 12 }}
                      >
                        查看证据页 {f.evidence.diskFile ?? ""}
                      </a>
                    )}
                    <div style={{ marginTop: 4, display: "flex", gap: 8, alignItems: "center" }}>
                      {f.fix?.toolHint && params && (
                        <button
                          type="button"
                          disabled={busy}
                          style={btnStyle}
                          onClick={() => void repair(f)}
                        >
                          {REPAIR_LABEL[f.fix.toolHint.tool] ?? f.fix.toolHint.tool}
                        </button>
                      )}
                      {f.fix?.toolHint && !params && (
                        <span style={{ color: "#8a6d3b", fontSize: 12 }}>
                          该工具不支持一键修复（{f.fix.toolHint.tool}），请按上面的步骤处理
                        </span>
                      )}
                      {!f.fix?.toolHint && f.fix?.manualGuide && (
                        <span style={{ color: "#8a6d3b", fontSize: 12 }}>需人工：{f.fix.manualGuide}</span>
                      )}
                      {f.fix && (
                        <span style={{ color: "#888", fontSize: 12 }}>
                          复检：重跑 {f.fix.recheck.probe}，期望 {f.fix.recheck.expect}
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function LocksTable({ locks, now }: { locks: DebugLockEntry[]; now: number }): React.ReactElement {
  if (locks.length === 0) return <Empty>无锁历史（尚无任何写操作发生过）</Empty>;
  return (
    <table style={tableStyle}>
      <thead>
        <tr>{["userId", "持有", "holder会话", "持有时长", "队列长度"].map((h) => <th key={h} style={thStyle}>{h}</th>)}</tr>
      </thead>
      <tbody>
        {locks.map((l) => {
          const holdSec = l.acquiredAt === null ? null : Math.max(0, Math.round((now - l.acquiredAt) / 1000));
          return (
            <tr key={l.userId}>
              <td style={valCellStyle}>{l.userId}</td>
              <td style={valCellStyle}>{l.holding ? "✓ 持有中" : "空闲"}</td>
              <td style={valCellStyle}>{l.holderSessionId ? shortId(l.holderSessionId) : "—"}</td>
              <td style={valCellStyle}>{fmtSec(holdSec)}</td>
              <td style={valCellStyle}>{l.queueLength}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function VersionLlmGrid({ dataVersion, llm }: { dataVersion: DebugDataVersionInfo | null; llm: DebugLlmConfigInfo | null }): React.ReactElement {
  return (
    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
      <div>
        <h3 style={subHStyle}>数据 / 包裹版本</h3>
        {dataVersion ? (
          <table style={tableStyle}><tbody>
            <tr><td style={keyCellStyle}>CURRENT_DATA_VERSION</td><td style={valCellStyle}>{dataVersion.currentDataVersion}</td></tr>
            <tr><td style={keyCellStyle}>detectedDataVersion</td><td style={valCellStyle}>{dataVersion.detectedDataVersion}{dataVersion.migrationFailed ? "（迁移已回退）" : ""}</td></tr>
            <tr><td style={keyCellStyle}>CURRENT_FORMAT_VERSION</td><td style={valCellStyle}>{dataVersion.currentFormatVersion}</td></tr>
            <tr><td style={keyCellStyle}>migrationFailed</td><td style={valCellStyle}>{String(dataVersion.migrationFailed)}</td></tr>
          </tbody></table>
        ) : <Skeleton />}
      </div>
      <div>
        <h3 style={subHStyle}>有效 LLM 配置（脱敏）</h3>
        {llm ? (
          <table style={tableStyle}><tbody>
            <tr><td style={keyCellStyle}>userId</td><td style={valCellStyle}>{llm.userId}</td></tr>
            <tr><td style={keyCellStyle}>protocol</td><td style={valCellStyle}>{llm.protocol}</td></tr>
            <tr><td style={keyCellStyle}>provider</td><td style={valCellStyle}>{llm.provider || "—"}</td></tr>
            <tr><td style={keyCellStyle}>model</td><td style={valCellStyle}>{llm.model || "—"}</td></tr>
            <tr><td style={keyCellStyle}>baseUrl</td><td style={valCellStyle}>{llm.baseUrl || "—"}</td></tr>
            <tr><td style={keyCellStyle}>max_tokens</td><td style={valCellStyle}>{llm.maxTokens ?? "—"}</td></tr>
            <tr><td style={keyCellStyle}>api_key</td><td style={valCellStyle}>{llm.apiKeySet ? `已设置 (${llm.apiKeyRedacted})` : "未设置"}</td></tr>
          </tbody></table>
        ) : <Skeleton />}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Shared table styles
// ---------------------------------------------------------------------------

const tableStyle: React.CSSProperties = { borderCollapse: "collapse", width: "100%", fontSize: 12 };
const thStyle: React.CSSProperties = { textAlign: "left", padding: "4px 8px", borderBottom: "1px solid #ccc", color: "#666", fontWeight: 600 };
const keyCellStyle: React.CSSProperties = { padding: "3px 8px", color: "#888", whiteSpace: "nowrap", verticalAlign: "top" };
const valCellStyle: React.CSSProperties = { padding: "3px 8px", color: "#222", wordBreak: "break-all" };
const subHStyle: React.CSSProperties = { fontSize: 12, margin: "0 0 4px", color: "#666" };
