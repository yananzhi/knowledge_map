/**
 * Process-level registry of in-flight agent turns, for the debug dashboard.
 *
 * WHY: before this, there was no way to answer "which turn is the backend
 * running right now, and which step is it on?" in real time. The agent-flow
 * loop tracks roundIndex / current tool / phase in local variables that are
 * destroyed when the turn ends. trace logs are post-hoc (you need the traceId
 * first). This registry is the live, queryable snapshot.
 *
 * PER-PHASE TIMELINE: every turn also carries a `timeline` of segments
 * (waiting_llm / executing_tool), appended at each phase switch and sealed
 * (durationMs fixed) when the next segment opens. The last segment is
 * "in-progress" — its durationMs is recomputed live at snapshot time. This
 * lets the debug page show "等LLM 4.2s → plan_intro_page 1.1s → 等LLM 3.8s →"
 * while a turn is running, and answer "is the time going to LLM waits or to
 * tool execution?" without post-hoc trace parsing.
 *
 * LAST COMPLETED TURN: when a turn ends it is NOT deleted immediately — it
 * moves to a single `lastCompleted` slot (kept until the next turn finishes
 * or the process restarts). The user often sends a message, then switches to
 * the debug tab AFTER it already finished; this slot preserves the full
 * timeline + total duration so they can still read it.
 *
 * HOW IT'S FED: callers (chat route, agent-flow) invoke startTurn / updateTurn
 * / endTurn at natural boundaries. The registry never blocks, never throws on
 * unknown traceIds, and holds everything in memory — same reset-on-restart
 * semantics as MapService.lockState. No persistence, no on-disk schema bump.
 *
 * Concurrency: turns are indexed by traceId (unique via generateTraceId), so
 * multiple in-flight turns — across users or sessions — never collide.
 */

/** Coarse-grained phase of a single agent turn. */
import type { StepTimingBreakdown, TurnPhaseTimings } from "../../agents/turn-timing-types.js";

export type TurnPhase =
  | "queued"          // waiting to acquire the per-user write lock (behind another turn)
  | "waiting_llm"     // streaming text from the LLM / between tool calls
  | "executing_tool"  // a tool call is in flight (tool-call seen, tool-result not yet)
  | "post_processing" // agent loop done, committing / generating title / guidance
  | "done"            // terminal — moved to lastCompleted
  | "error";          // terminal — moved to lastCompleted

/** A single phase segment in a turn's timeline. */
export interface PhaseSegment {
  phase: Exclude<TurnPhase, "queued" | "done" | "error" | "post_processing">;
  /** Only for executing_tool: which tool. */
  toolName?: string;
  /** Epoch ms when this segment started. */
  startAt: number;
  /** Duration in ms. For sealed segments this is fixed; for the open (last)
   *  segment of a live turn, snapshot() recomputes it as now - startAt. */
  durationMs: number;
  /** false = still in progress (only the last segment of a live turn). */
  ended: boolean;
  /** Only for executing_tool segments backed by a sub-agent (e.g.
   *  review_page): a breakdown of the sub-agent's internal time into
   *  LLM-wait vs tool-execution, so we can tell whether a slow tool call was
   *  actually the LLM thinking inside the sub-agent. Null until the sub-agent
   *  reports its timing via attachSubagentBreakdown. */
  subagent?: SubagentBreakdown;
}

/** Per-step timing inside a sub-agent (one LLM round = one step). */
export interface SubagentStepTiming {
  step: number;
  llmMs: number;
  toolMs: number;
  /** P3: 本步工具结果字符总数（回灌进 LLM 上下文的量；台账 input 规模口径）。 */
  toolResultChars?: number;
  /** Time from step start to first LLM delta (first-byte / TTFT latency).
   *  High connectMs points to proxy first-byte delay. */
  connectMs?: number;
  /** Time from first delta to end of LLM output (stream receive time).
   *  High recvMs points to output explosion or slow streaming. */
  recvMs?: number;
}

/** Breakdown of a sub-agent tool's internal time. Attached to the parent
 *  turn's executing_tool segment so the debug page can show, for a slow
 *  review_page call, how much was LLM vs internal tool execution. */
export interface SubagentBreakdown {
  /** Parent tool name (e.g. "review_page"). */
  toolName: string;
  /** Total ms the sub-agent spent waiting on / receiving LLM output. */
  subagentLlmMs: number;
  /** Total ms the sub-agent spent executing its own internal tools
   *  (search_html / read_html_range / edit_html). */
  subagentToolMs: number;
  /** Number of LLM rounds the sub-agent ran. */
  stepCount: number;
  /** Optional per-step breakdown. */
  perStepMs?: SubagentStepTiming[];
}

/** A single turn's live snapshot, as returned by {@link TurnRegistry.snapshot}. */
export interface TurnSnapshot {
  traceId: string;
  userId: string;
  sessionId: string | null;
  /** First 50 chars of the user message — enough to identify the turn, no PII flood. */
  userMessagePreview: string;
  /** Epoch ms when the turn started (queued or lock-acquired, whichever came first). */
  startedAt: number;
  phase: TurnPhase;
  /** 0-based round index within this turn (incremented on each finish-step). */
  roundIndex: number;
  currentToolName: string | null;
  lastToolDurationMs: number | null;
  /** Epoch ms when the write lock was acquired, or null while still queued. */
  lockAcquiredAt: number | null;
  /** Per-step fine-grained timing breakdowns, appended as each step finishes.
   *  Lets /api/debug/turns and trace.jsonl answer "where did the time go".
   *  The big one is steps[].llm_stream_receive_ms (token emission time). */
  steps: StepTimingBreakdown[];
  /** Turn-level phase ms (filled incrementally by chat route mark points).
   *  Null = phase not yet reached/measured. */
  phaseTimings: TurnPhaseTimings;
  /** Per-phase segments, in order. Last segment is open/in-progress while live. */
  timeline: PhaseSegment[];
}

/** A completed turn, preserved in the lastCompleted slot. */
export interface CompletedTurn extends TurnSnapshot {
  /** Epoch ms when the turn ended. */
  finishedAt: number;
}

/** Aggregate phase durations for a timeline — answers "LLM vs tool". */
export interface TimelineAggregate {
  segments: number;
  /** Total ms in waiting_llm segments (main-agent LLM waits). */
  waitingLlmMs: number;
  /** Total ms in executing_tool segments, INCLUDING sub-agent internal LLM time.
   *  For the breakdown, see subagentLlmMs / effectiveToolMs. */
  executingToolMs: number;
  /** Total ms that sub-agents (e.g. review_page) spent waiting on their
   *  internal LLM. This is a subset of executingToolMs — the sub-agent's LLM
   *  time is counted as "tool execution" from the main agent's perspective,
   *  but it is actually LLM waiting, not real tool work. */
  subagentLlmMs: number;
  /** executingToolMs minus subagentLlmMs — the time spent on actual tool
   *  computation (file I/O, HTML generation, etc.), not sub-agent LLM. */
  effectiveToolMs: number;
  totalMs: number;
  /** Per-tool cumulative ms. */
  perToolMs: Record<string, number>;
}

interface StartTurnInput {
  traceId: string;
  userId: string;
  sessionId: string | null;
  userMessage: string;
  /** null if the turn is starting in the queued state (lock not yet acquired). */
  lockAcquiredAt: number | null;
}

interface UpdateTurnPatch {
  phase?: TurnPhase;
  roundIndex?: number;
  currentToolName?: string | null;
  lastToolDurationMs?: number | null;
  lockAcquiredAt?: number | null;
}

const PREVIEW_LEN = 50;

/** 最近完成环形缓冲上限（Debug 页“最近完成”区展示用）。 */
export const RECENT_COMPLETED_CAP = 3;

/** Phases that are "in the timeline" (have segments). Terminal/queued phases
 *  do not get their own segments — queued lives only as the top-level phase
 *  field, and done/error seal the timeline. */
function isTimelinePhase(p: TurnPhase): p is PhaseSegment["phase"] {
  return p === "waiting_llm" || p === "executing_tool";
}

export class TurnRegistry {
  private readonly turns = new Map<string, TurnSnapshot>();
  private lastCompleted: CompletedTurn | null = null;
  /** 最近完成的 turn（最新在前，上限 RECENT_COMPLETED_CAP）。lastCompleted 恒为 [0]。 */
  private readonly recentCompleted: CompletedTurn[] = [];

  /** Record the start of a turn. Subsequent updates address it by traceId. */
  startTurn(input: StartTurnInput): void {
    const now = Date.now();
    const initialPhase: TurnPhase = input.lockAcquiredAt === null ? "queued" : "waiting_llm";
    const snapshot: TurnSnapshot = {
      traceId: input.traceId,
      userId: input.userId,
      sessionId: input.sessionId,
      userMessagePreview: input.userMessage.slice(0, PREVIEW_LEN),
      startedAt: now,
      phase: initialPhase,
      roundIndex: 0,
      currentToolName: null,
      lastToolDurationMs: null,
      lockAcquiredAt: input.lockAcquiredAt,
      steps: [],
      phaseTimings: {
        lock_wait_ms: null,
        pre_commit_ms: null,
        agent_flow_ms: null,
        post_commit_ms: null,
        replay_log_ms: null,
      },
      timeline: [],
    };
    // Open the first waiting_llm segment as soon as we're not queued.
    if (initialPhase === "waiting_llm") {
      snapshot.timeline.push({ phase: "waiting_llm", startAt: now, durationMs: 0, ended: false });
    }
    this.turns.set(input.traceId, snapshot);
  }

  /** Patch a turn's live state. No-op if the traceId is unknown (turn ended).
   *  On a phase change that maps to a timeline phase, seals the current
   *  segment and opens a new one. */
  updateTurn(traceId: string, patch: UpdateTurnPatch): void {
    const t = this.turns.get(traceId);
    if (!t) return;

    // Update lock acquisition: a queued turn acquiring the lock opens its first
    // waiting_llm segment.
    if (patch.lockAcquiredAt !== undefined && patch.lockAcquiredAt !== null && t.lockAcquiredAt === null) {
      t.lockAcquiredAt = patch.lockAcquiredAt;
      if (t.phase === "queued") {
        t.phase = "waiting_llm";
        t.timeline.push({ phase: "waiting_llm", startAt: Date.now(), durationMs: 0, ended: false });
      }
    }

    if (patch.phase !== undefined && patch.phase !== t.phase) {
      const prev = t.phase;
      const next = patch.phase;
      // Seal the current open segment (if it is a timeline phase).
      this.sealOpenSegment(t);
      t.phase = next;
      // Open a new segment if next is a timeline phase.
      if (isTimelinePhase(next)) {
        t.timeline.push({
          phase: next,
          toolName: patch.currentToolName ?? (next === "executing_tool" ? (t.currentToolName ?? undefined) : undefined),
          startAt: Date.now(),
          durationMs: 0,
          ended: false,
        });
      }
      void prev;
    }

    if (patch.currentToolName !== undefined) t.currentToolName = patch.currentToolName;
    if (patch.lastToolDurationMs !== undefined) t.lastToolDurationMs = patch.lastToolDurationMs;
    if (patch.roundIndex !== undefined) t.roundIndex = patch.roundIndex;
  }

  /** Append a step's fine-grained timing breakdown (called on each finish-step
   *  via the "step_timing" lifecycle event). No-op if the turn ended. */
  appendStepTiming(traceId: string, breakdown: StepTimingBreakdown): void {
    const t = this.turns.get(traceId);
    if (!t) return;
    t.steps.push(breakdown);
  }

  /** Record a turn-level phase duration (called by chat route at mark points:
   *  preCommit / bumpRevision / postCommit / replayLog). No-op if unknown. */
  recordPhaseTiming(traceId: string, key: keyof TurnPhaseTimings, ms: number): void {
    const t = this.turns.get(traceId);
    if (!t) return;
    t.phaseTimings[key] = ms;
  }

  /** Read a turn's accumulated step breakdowns (for writing turn_timing to
   *  trace.jsonl at turn end). Returns null if the turn is gone. */
  getSteps(traceId: string): StepTimingBreakdown[] | null {
    const t = this.turns.get(traceId);
    return t ? [...t.steps] : null;
  }

  /** Read a turn's phase timings (for trace.jsonl at turn end). */
  getPhaseTimings(traceId: string): TurnPhaseTimings | null {
    const t = this.turns.get(traceId);
    return t ? { ...t.phaseTimings } : null;
  }

  /** Attach a sub-agent's internal timing breakdown to the most recent
   *  executing_tool segment of the given turn. Used by review_page (and
   *  any future sub-agent tool) to report how its own wall-clock time split
   *  between LLM waits and internal tool execution — so a slow "tool" call can
   *  be diagnosed as "actually the LLM inside the sub-agent". No-op if the
   *  turn is unknown or has no executing_tool segment. */
  attachSubagentBreakdown(traceId: string, breakdown: SubagentBreakdown): void {
    const t = this.turns.get(traceId);
    if (!t) return;
    // Find the last executing_tool segment — that's the sub-agent call in flight.
    for (let i = t.timeline.length - 1; i >= 0; i--) {
      if (t.timeline[i].phase === "executing_tool") {
        t.timeline[i].subagent = breakdown;
        return;
      }
    }
  }

  /** Seal the last open segment (fix its durationMs, mark ended). */
  private sealOpenSegment(t: TurnSnapshot): void {
    if (t.timeline.length === 0) return;
    const seg = t.timeline[t.timeline.length - 1];
    if (!seg.ended) {
      seg.durationMs = Math.max(0, Date.now() - seg.startAt);
      seg.ended = true;
    }
  }

  /** Finalize a turn and move it to the lastCompleted slot. No-op if already
   *  gone. The turn's final open segment is sealed; a non-terminal phase
   *  (e.g. waiting_llm when the loop exits without a final updateTurn) is
   *  converged to done so the debug page never reports a finished turn as
   *  still waiting. An explicit error phase is preserved. */
  endTurn(traceId: string): void {
    const t = this.turns.get(traceId);
    if (!t) return;
    this.turns.delete(traceId);
    this.sealOpenSegment(t);
    if (t.phase !== "done" && t.phase !== "error") t.phase = "done";
    const finishedAt = Date.now();
    const completed: CompletedTurn = { ...t, timeline: t.timeline.map((s) => ({ ...s })), finishedAt };
    // 同一对象进两槽：读侧（lastCompletedTurn/recentCompletedTurns）每次都拷贝，
    // 外部不可见共享，无需为两槽各拷一次 timeline。
    this.lastCompleted = completed;
    this.recentCompleted.unshift(completed);
    if (this.recentCompleted.length > RECENT_COMPLETED_CAP) {
      this.recentCompleted.length = RECENT_COMPLETED_CAP;
    }
  }

  /** All currently-live turns. Returns a defensive copy, with the open
   *  segment's durationMs recomputed live. */
  snapshot(): TurnSnapshot[] {
    const now = Date.now();
    return Array.from(this.turns.values(), (t) => {
      const timeline = t.timeline.map((s) => ({ ...s }));
      if (timeline.length > 0) {
        const last = timeline[timeline.length - 1];
        if (!last.ended) last.durationMs = Math.max(0, now - last.startAt);
      }
      return { ...t, timeline };
    });
  }

  /** The most recently completed turn, or null. Single-slot (the next
   *  completion overwrites it). Returns a defensive copy. */
  lastCompletedTurn(): CompletedTurn | null {
    if (!this.lastCompleted) return null;
    return { ...this.lastCompleted, timeline: this.lastCompleted.timeline.map((s) => ({ ...s })) };
  }

  /** Recently completed turns, newest first (max RECENT_COMPLETED_CAP).
   *  Returns a defensive copy. */
  recentCompletedTurns(): CompletedTurn[] {
    return this.recentCompleted.map((t) => ({ ...t, timeline: t.timeline.map((s) => ({ ...s })) }));
  }

  /** Aggregate the last completed turn's timeline into waiting-vs-executing
   *  totals. Null if no turn has completed. */
  lastCompletedTurnAggregate(): (TimelineAggregate & { finishedAt: number; totalElapsedMs: number }) | null {
    const last = this.lastCompleted;
    if (!last) return null;
    return { ...aggregateTimeline(last.timeline, last.finishedAt), finishedAt: last.finishedAt, totalElapsedMs: Math.max(0, last.finishedAt - last.startedAt) };
  }
}

/** Sum a timeline into per-phase totals. */
function aggregateTimeline(timeline: PhaseSegment[], now: number): TimelineAggregate {
  let waitingLlmMs = 0;
  let executingToolMs = 0;
  let subagentLlmMs = 0;
  const perToolMs: Record<string, number> = {};
  for (let i = 0; i < timeline.length; i++) {
    const seg = timeline[i];
    const dur = seg.ended ? seg.durationMs : Math.max(0, now - seg.startAt);
    if (seg.phase === "waiting_llm") waitingLlmMs += dur;
    else if (seg.phase === "executing_tool") {
      executingToolMs += dur;
      const name = seg.toolName ?? "unknown";
      perToolMs[name] = (perToolMs[name] ?? 0) + dur;
      // Extract sub-agent internal LLM time from the tool segment
      if (seg.subagent) {
        subagentLlmMs += seg.subagent.subagentLlmMs;
      }
    }
  }
  return {
    segments: timeline.length,
    waitingLlmMs,
    executingToolMs,
    subagentLlmMs,
    effectiveToolMs: executingToolMs - subagentLlmMs,
    totalMs: waitingLlmMs + executingToolMs,
    perToolMs,
  };
}

/**
 * Process-level singleton. Shared between the chat route (startTurn/endTurn),
 * agent-flow (updateTurn phase transitions), and the debug routes (snapshot).
 * In-memory only — resets on backend restart, same as the write-lock state.
 */
export const turnRegistry = new TurnRegistry();
