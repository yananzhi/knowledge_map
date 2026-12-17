import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { TurnRegistry } from "./turn-registry.js";

describe("TurnRegistry", () => {
  it("startTurn makes a turn visible in snapshot", () => {
    const r = new TurnRegistry();
    r.startTurn({
      traceId: "tr_1",
      userId: "alice",
      sessionId: "sess_a",
      userMessage: "帮我创建一个分数节点，并讲解三分之一",
      lockAcquiredAt: 1_000,
    });
    const snap = r.snapshot();
    assert.equal(snap.length, 1);
    assert.equal(snap[0].traceId, "tr_1");
    assert.equal(snap[0].userId, "alice");
    assert.equal(snap[0].phase, "waiting_llm");
    assert.equal(snap[0].roundIndex, 0);
    assert.equal(snap[0].currentToolName, null);
    // Short message is kept in full (not padded to 50).
    assert.equal(snap[0].userMessagePreview, "帮我创建一个分数节点，并讲解三分之一");
  });

  it("truncates user message preview to 50 chars", () => {
    const r = new TurnRegistry();
    const long = "一".repeat(120);
    r.startTurn({ traceId: "tr_2", userId: "u", sessionId: null, userMessage: long, lockAcquiredAt: 0 });
    const snap = r.snapshot();
    assert.equal(snap[0].userMessagePreview.length, 50);
  });

  it("updateTurn sets phase to executing_tool on tool-call", () => {
    const r = new TurnRegistry();
    r.startTurn({ traceId: "tr_3", userId: "u", sessionId: "s", userMessage: "hi", lockAcquiredAt: 0 });
    r.updateTurn("tr_3", { phase: "executing_tool", currentToolName: "edit_html" });
    const snap = r.snapshot();
    assert.equal(snap[0].phase, "executing_tool");
    assert.equal(snap[0].currentToolName, "edit_html");
  });

  it("updateTurn records last tool duration and returns to waiting_llm", () => {
    const r = new TurnRegistry();
    r.startTurn({ traceId: "tr_4", userId: "u", sessionId: "s", userMessage: "hi", lockAcquiredAt: 0 });
    r.updateTurn("tr_4", { phase: "executing_tool", currentToolName: "plan_intro_page" });
    r.updateTurn("tr_4", { phase: "waiting_llm", currentToolName: null, lastToolDurationMs: 1234 });
    const snap = r.snapshot();
    assert.equal(snap[0].phase, "waiting_llm");
    assert.equal(snap[0].lastToolDurationMs, 1234);
  });

  it("updateTurn can bump roundIndex on finish-step", () => {
    const r = new TurnRegistry();
    r.startTurn({ traceId: "tr_5", userId: "u", sessionId: "s", userMessage: "hi", lockAcquiredAt: 0 });
    r.updateTurn("tr_5", { roundIndex: 1, phase: "waiting_llm" });
    r.updateTurn("tr_5", { roundIndex: 2, phase: "waiting_llm" });
    const snap = r.snapshot();
    assert.equal(snap[0].roundIndex, 2);
  });

  it("queued phase is supported (before lock acquired)", () => {
    const r = new TurnRegistry();
    r.startTurn({ traceId: "tr_6", userId: "u", sessionId: "s", userMessage: "hi", lockAcquiredAt: null });
    r.updateTurn("tr_6", { phase: "queued" });
    const snap = r.snapshot();
    assert.equal(snap[0].phase, "queued");
    assert.equal(snap[0].lockAcquiredAt, null);
  });

  it("endTurn removes the turn from snapshot", () => {
    const r = new TurnRegistry();
    r.startTurn({ traceId: "tr_7", userId: "u", sessionId: "s", userMessage: "hi", lockAcquiredAt: 0 });
    assert.equal(r.snapshot().length, 1);
    r.endTurn("tr_7");
    assert.equal(r.snapshot().length, 0);
  });

  it("endTurn with unknown traceId is a no-op", () => {
    const r = new TurnRegistry();
    r.endTurn("does_not_exist");
    assert.equal(r.snapshot().length, 0);
  });

  it("multiple concurrent turns are tracked independently", () => {
    const r = new TurnRegistry();
    r.startTurn({ traceId: "tr_a", userId: "u1", sessionId: "s1", userMessage: "a", lockAcquiredAt: 1 });
    r.startTurn({ traceId: "tr_b", userId: "u2", sessionId: "s2", userMessage: "b", lockAcquiredAt: 2 });
    r.updateTurn("tr_a", { phase: "executing_tool", currentToolName: "search_nodes" });
    const snap = r.snapshot();
    assert.equal(snap.length, 2);
    const a = snap.find((s) => s.traceId === "tr_a");
    const b = snap.find((s) => s.traceId === "tr_b");
    assert.equal(a?.phase, "executing_tool");
    assert.equal(b?.phase, "waiting_llm");
    r.endTurn("tr_a");
    assert.equal(r.snapshot().length, 1);
    assert.equal(r.snapshot()[0].traceId, "tr_b");
  });

  it("snapshot returns a defensive copy (mutating result does not affect registry)", () => {
    const r = new TurnRegistry();
    r.startTurn({ traceId: "tr_8", userId: "u", sessionId: "s", userMessage: "hi", lockAcquiredAt: 0 });
    const snap = r.snapshot();
    snap[0].phase = "error";
    assert.equal(r.snapshot()[0].phase, "waiting_llm");
  });

  it("snapshot returns an empty array when no turns are running", () => {
    const r = new TurnRegistry();
    assert.deepEqual(r.snapshot(), []);
  });

  // --- steps and phaseTimings (from origin) ---

  it("startTurn initializes steps and phaseTimings", () => {
    const r = new TurnRegistry();
    r.startTurn({ traceId: "tr_t1", userId: "u", sessionId: "s", userMessage: "hi", lockAcquiredAt: 0 });
    const snap = r.snapshot();
    assert.deepEqual(snap[0].steps, []);
    assert.equal(snap[0].phaseTimings.lock_wait_ms, null);
    assert.equal(snap[0].phaseTimings.pre_commit_ms, null);
  });

  it("appendStepTiming accumulates per-step breakdowns", () => {
    const r = new TurnRegistry();
    r.startTurn({ traceId: "tr_t2", userId: "u", sessionId: "s", userMessage: "hi", lockAcquiredAt: 0 });
    r.appendStepTiming("tr_t2", {
      step_number: 0, total_ms: 5000, prepare_step_ms: null,
      llm_connect_ms: 320, llm_stream_receive_ms: 4600, tool_exec_ms: 80,
      stream_part_count: 120, finish_reason: "tool-calls",
    });
    r.appendStepTiming("tr_t2", {
      step_number: 1, total_ms: 3000, prepare_step_ms: 2,
      llm_connect_ms: 280, llm_stream_receive_ms: 2700, tool_exec_ms: 18,
      stream_part_count: 90, finish_reason: "stop",
    });
    const snap = r.snapshot();
    assert.equal(snap[0].steps.length, 2);
    assert.equal(snap[0].steps[0].llm_stream_receive_ms, 4600);
    assert.equal(snap[0].steps[1].finish_reason, "stop");
  });

  it("appendStepTiming is a no-op for unknown traceId", () => {
    const r = new TurnRegistry();
    r.appendStepTiming("unknown", {
      step_number: 0, total_ms: 1, prepare_step_ms: null, llm_connect_ms: null,
      llm_stream_receive_ms: null, tool_exec_ms: null, stream_part_count: 0,
      finish_reason: "stop",
    });
    assert.equal(r.snapshot().length, 0);
  });

  it("recordPhaseTiming sets a phase duration", () => {
    const r = new TurnRegistry();
    r.startTurn({ traceId: "tr_t3", userId: "u", sessionId: "s", userMessage: "hi", lockAcquiredAt: 0 });
    r.recordPhaseTiming("tr_t3", "pre_commit_ms", 42);
    assert.equal(r.snapshot()[0].phaseTimings.pre_commit_ms, 42);
  });

  it("getSteps returns a copy and null after endTurn", () => {
    const r = new TurnRegistry();
    r.startTurn({ traceId: "tr_t4", userId: "u", sessionId: "s", userMessage: "hi", lockAcquiredAt: 0 });
    r.appendStepTiming("tr_t4", {
      step_number: 0, total_ms: 100, prepare_step_ms: null, llm_connect_ms: null,
      llm_stream_receive_ms: 90, tool_exec_ms: 10, stream_part_count: 5,
    });
    const steps = r.getSteps("tr_t4");
    assert.ok(steps);
    assert.equal(steps!.length, 1);
    r.endTurn("tr_t4");
    assert.equal(r.getSteps("tr_t4"), null);
  });

  // --- timeline (per-phase segments) ---

  it("startTurn begins with a waiting_llm segment (in-progress)", () => {
    const r = new TurnRegistry();
    r.startTurn({ traceId: "tr_t1", userId: "u", sessionId: "s", userMessage: "hi", lockAcquiredAt: 0 });
    const snap = r.snapshot();
    assert.equal(snap[0].timeline.length, 1);
    assert.equal(snap[0].timeline[0].phase, "waiting_llm");
    assert.equal(snap[0].timeline[0].ended, false);
  });

  it("phase switch to executing_tool closes the waiting_llm segment and opens an executing_tool segment", () => {
    const r = new TurnRegistry();
    r.startTurn({ traceId: "tr_t2", userId: "u", sessionId: "s", userMessage: "hi", lockAcquiredAt: 0 });
    r.updateTurn("tr_t2", { phase: "executing_tool", currentToolName: "edit_html" });
    const snap = r.snapshot();
    const tl = snap[0].timeline;
    assert.equal(tl.length, 2);
    assert.equal(tl[0].phase, "waiting_llm");
    assert.equal(tl[0].ended, true);
    assert.ok(tl[0].durationMs >= 0);
    assert.equal(tl[1].phase, "executing_tool");
    assert.equal(tl[1].toolName, "edit_html");
    assert.equal(tl[1].ended, false);
  });

  it("a full round (wait→tool→wait) produces 3 segments", () => {
    const r = new TurnRegistry();
    r.startTurn({ traceId: "tr_t3", userId: "u", sessionId: "s", userMessage: "hi", lockAcquiredAt: 0 });
    r.updateTurn("tr_t3", { phase: "executing_tool", currentToolName: "plan_intro_page" });
    r.updateTurn("tr_t3", { phase: "waiting_llm", currentToolName: null, lastToolDurationMs: 500 });
    const tl = r.snapshot()[0].timeline;
    assert.equal(tl.length, 3);
    assert.equal(tl[0].phase, "waiting_llm");
    assert.equal(tl[1].phase, "executing_tool");
    assert.equal(tl[1].toolName, "plan_intro_page");
    assert.equal(tl[1].ended, true);
    assert.equal(tl[2].phase, "waiting_llm");
    assert.equal(tl[2].ended, false);
  });

  it("timeline segments are deep-copied (mutating snapshot does not affect registry)", () => {
    const r = new TurnRegistry();
    r.startTurn({ traceId: "tr_t4", userId: "u", sessionId: "s", userMessage: "hi", lockAcquiredAt: 0 });
    r.updateTurn("tr_t4", { phase: "executing_tool", currentToolName: "edit_html" });
    const snap = r.snapshot();
    snap[0].timeline[0].durationMs = 99999;
    snap[0].timeline.push({ phase: "executing_tool", startAt: 0, durationMs: 0, ended: true } as any);
    const tl2 = r.snapshot()[0].timeline;
    assert.equal(tl2.length, 2);
    assert.notEqual(tl2[0].durationMs, 99999);
  });

  // --- lastCompletedTurn ---

  it("endTurn moves the turn to lastCompleted with timeline sealed", () => {
    const r = new TurnRegistry();
    r.startTurn({ traceId: "tr_c1", userId: "u", sessionId: "s", userMessage: "hi", lockAcquiredAt: 0 });
    r.updateTurn("tr_c1", { phase: "executing_tool", currentToolName: "edit_html" });
    r.updateTurn("tr_c1", { phase: "done" });
    r.endTurn("tr_c1");
    assert.equal(r.snapshot().length, 0);
    const last = r.lastCompletedTurn();
    assert.ok(last, "lastCompleted should be set");
    assert.equal(last!.traceId, "tr_c1");
    assert.equal(last!.phase, "done");
    // Final segment sealed.
    const lastSeg = last!.timeline[last!.timeline.length - 1];
    assert.equal(lastSeg.ended, true);
    assert.ok(typeof last!.finishedAt === "number");
  });

  it("a second completed turn overwrites lastCompleted", () => {
    const r = new TurnRegistry();
    r.startTurn({ traceId: "tr_c2", userId: "u", sessionId: "s", userMessage: "first", lockAcquiredAt: 0 });
    r.endTurn("tr_c2");
    assert.equal(r.lastCompletedTurn()?.traceId, "tr_c2");
    r.startTurn({ traceId: "tr_c3", userId: "u", sessionId: "s", userMessage: "second", lockAcquiredAt: 0 });
    r.endTurn("tr_c3");
    assert.equal(r.lastCompletedTurn()?.traceId, "tr_c3");
  });

  it("lastCompletedTurn is null before any turn ends", () => {
    const r = new TurnRegistry();
    assert.equal(r.lastCompletedTurn(), null);
  });

  it("endTurn 收敛终态：非终态 phase 记 done（调试页不再误报等待中），error 保留", () => {
    const r = new TurnRegistry();
    r.startTurn({ traceId: "tr_stale", userId: "u", sessionId: "s", userMessage: "hi", lockAcquiredAt: 0 });
    r.updateTurn("tr_stale", { phase: "waiting_llm" });
    r.endTurn("tr_stale");
    assert.equal(r.lastCompletedTurn()?.phase, "done");
    r.startTurn({ traceId: "tr_err", userId: "u", sessionId: "s", userMessage: "hi", lockAcquiredAt: 0 });
    r.updateTurn("tr_err", { phase: "error" });
    r.endTurn("tr_err");
    assert.equal(r.lastCompletedTurn()?.phase, "error");
  });

  it("aggregateTimelineMs sums per-phase durations (waiting_llm vs executing_tool)", () => {
    const r = new TurnRegistry();
    r.startTurn({ traceId: "tr_agg", userId: "u", sessionId: "s", userMessage: "hi", lockAcquiredAt: 0 });
    r.updateTurn("tr_agg", { phase: "executing_tool", currentToolName: "edit_html" });
    r.updateTurn("tr_agg", { phase: "waiting_llm", currentToolName: null });
    r.updateTurn("tr_agg", { phase: "executing_tool", currentToolName: "search_nodes" });
    r.updateTurn("tr_agg", { phase: "done" });
    r.endTurn("tr_agg");
    const agg = r.lastCompletedTurnAggregate();
    assert.ok(agg);
    assert.ok(agg!.executingToolMs >= 0);
    assert.ok(agg!.waitingLlmMs >= 0);
    // The two executing segments + two waiting segments were all closed.
    assert.equal(agg!.segments, 4);
  });

  // --- subagent breakdown (review_animation internal LLM vs tool) ---

  it("attachSubagentBreakdown stores a breakdown on the latest executing_tool segment", () => {
    const r = new TurnRegistry();
    r.startTurn({ traceId: "tr_sub1", userId: "u", sessionId: "s", userMessage: "hi", lockAcquiredAt: 0 });
    r.updateTurn("tr_sub1", { phase: "executing_tool", currentToolName: "review_animation" });
    r.attachSubagentBreakdown("tr_sub1", {
      toolName: "review_animation",
      subagentLlmMs: 300_000,
      subagentToolMs: 78_000,
      stepCount: 18,
      perStepMs: [{ step: 0, llmMs: 16_000, toolMs: 4_000 }],
    });
    const snap = r.snapshot();
    const seg = snap[0].timeline[snap[0].timeline.length - 1];
    assert.equal(seg.phase, "executing_tool");
    assert.equal(seg.toolName, "review_animation");
    assert.ok(seg.subagent);
    assert.equal(seg.subagent!.subagentLlmMs, 300_000);
    assert.equal(seg.subagent!.subagentToolMs, 78_000);
    assert.equal(seg.subagent!.stepCount, 18);
  });

  it("attachSubagentBreakdown is a no-op for unknown traceId", () => {
    const r = new TurnRegistry();
    r.attachSubagentBreakdown("nope", {
      toolName: "review_animation", subagentLlmMs: 1, subagentToolMs: 1, stepCount: 1, perStepMs: [],
    });
    assert.equal(r.snapshot().length, 0);
  });

  it("subagent breakdown survives into lastCompleted after endTurn", () => {
    const r = new TurnRegistry();
    r.startTurn({ traceId: "tr_sub2", userId: "u", sessionId: "s", userMessage: "hi", lockAcquiredAt: 0 });
    r.updateTurn("tr_sub2", { phase: "executing_tool", currentToolName: "review_animation" });
    r.attachSubagentBreakdown("tr_sub2", {
      toolName: "review_animation", subagentLlmMs: 200_000, subagentToolMs: 50_000, stepCount: 10, perStepMs: [],
    });
    r.updateTurn("tr_sub2", { phase: "done" });
    r.endTurn("tr_sub2");
    const last = r.lastCompletedTurn();
    const seg = last!.timeline.find((s) => s.toolName === "review_animation");
    assert.ok(seg?.subagent);
    assert.equal(seg!.subagent!.subagentLlmMs, 200_000);
  });

  // --- recentCompletedTurns (ring buffer, max 3) ---

  it("recentCompletedTurns is empty before any turn ends", () => {
    const r = new TurnRegistry();
    assert.deepEqual(r.recentCompletedTurns(), []);
  });

  it("endTurn prepends to recentCompletedTurns (newest first)", () => {
    const r = new TurnRegistry();
    r.startTurn({ traceId: "tr_r1", userId: "u", sessionId: "s", userMessage: "first", lockAcquiredAt: 0 });
    r.endTurn("tr_r1");
    r.startTurn({ traceId: "tr_r2", userId: "u", sessionId: "s", userMessage: "second", lockAcquiredAt: 0 });
    r.endTurn("tr_r2");
    const recent = r.recentCompletedTurns();
    assert.equal(recent.length, 2);
    assert.equal(recent[0].traceId, "tr_r2");
    assert.equal(recent[1].traceId, "tr_r1");
    assert.ok(typeof recent[0].finishedAt === "number");
    // lastCompletedTurn stays compatible (newest).
    assert.equal(r.lastCompletedTurn()?.traceId, "tr_r2");
  });

  it("recentCompletedTurns keeps at most 3, dropping the oldest", () => {
    const r = new TurnRegistry();
    for (const id of ["tr_k1", "tr_k2", "tr_k3", "tr_k4"]) {
      r.startTurn({ traceId: id, userId: "u", sessionId: "s", userMessage: id, lockAcquiredAt: 0 });
      r.endTurn(id);
    }
    const recent = r.recentCompletedTurns();
    assert.equal(recent.length, 3);
    assert.deepEqual(recent.map((t) => t.traceId), ["tr_k4", "tr_k3", "tr_k2"]);
  });

  it("recentCompletedTurns returns a defensive copy", () => {
    const r = new TurnRegistry();
    r.startTurn({ traceId: "tr_d1", userId: "u", sessionId: "s", userMessage: "hi", lockAcquiredAt: 0 });
    r.endTurn("tr_d1");
    const recent = r.recentCompletedTurns();
    recent[0].traceId = "mutated";
    recent.pop();
    const again = r.recentCompletedTurns();
    assert.equal(again.length, 1);
    assert.equal(again[0].traceId, "tr_d1");
  });
});
