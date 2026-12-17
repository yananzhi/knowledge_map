// One-shot debug-turns sampler. Polls /api/debug/turns every 20s, prints a
// compact line per sample, and surfaces the review_animation subagent breakdown
// the moment it appears. Run with: node /tmp/poll-subagent.mjs
const TOKEN = "test123";
const URL = `http://127.0.0.1:3001/api/debug/turns?token=${TOKEN}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fmt(ms) {
  if (ms == null) return "—";
  const s = ms / 1000;
  return s >= 60 ? `${Math.floor(s / 60)}m${Math.round(s % 60)}s` : `${Math.round(s)}s`;
}

async function sample(iter) {
  let j;
  try {
    const r = await fetch(URL);
    j = await r.json();
  } catch {
    console.log(`iter ${iter}: (fetch failed)`);
    return;
  }
  const t = j.turns && j.turns[0];
  if (!t) {
    // maybe completed — show lastCompleted if present
    const lc = j.lastCompleted;
    if (lc) {
      console.log(`iter ${iter}: [completed] trace=${lc.traceId.slice(0, 14)} phase=${lc.phase} total=${fmt(lc.aggregate?.totalElapsedMs)} waitLLM=${fmt(lc.aggregate?.waitingLlmMs)} tool=${fmt(lc.aggregate?.executingToolMs)}`);
      for (const s of lc.timeline || []) {
        if (s.toolName === "review_animation" && s.subagent) {
          const sa = s.subagent;
          const tot = sa.subagentLlmMs + sa.subagentToolMs;
          const pct = (x) => (tot > 0 ? `${Math.round((x / tot) * 100)}%` : "—");
          console.log(`    ↳ review_animation breakdown: steps=${sa.stepCount} LLM=${fmt(sa.subagentLlmMs)}(${pct(sa.subagentLlmMs)}) TOOL=${fmt(sa.subagentToolMs)}(${pct(sa.subagentToolMs)})`);
          if (sa.perStepMs && sa.perStepMs.length) {
            console.log(`      per-step: ${sa.perStepMs.map((p) => `#${p.step}(L${Math.round(p.llmMs / 1000)}s/T${Math.round(p.toolMs / 1000)}s)`).join(" ")}`);
          }
        }
      }
    } else {
      console.log(`iter ${iter}: (no active turn, no lastCompleted)`);
    }
    return;
  }
  const tl = t.timeline || [];
  let ra = "";
  for (const s of tl) {
    if (s.toolName === "review_animation" && s.subagent) {
      const sa = s.subagent;
      ra = ` | review_anim: steps=${sa.stepCount} LLM=${fmt(sa.subagentLlmMs)} TOOL=${fmt(sa.subagentToolMs)}`;
    } else if (s.toolName === "review_animation") {
      ra = ` | review_anim: (running, no breakdown yet) dur=${fmt(s.ended ? s.durationMs : Date.now() - s.startAt)}`;
    }
  }
  console.log(`iter ${iter}: phase=${t.phase} round=${t.roundIndex} cur=${t.currentToolName} elapsed=${t.elapsedSec}s segs=${tl.length}${ra}`);
}

const iters = parseInt(process.argv[2] || "54", 10);
for (let i = 1; i <= iters; i++) {
  await sample(i);
  if (i < iters) await sleep(20);
}
console.log("=== DONE POLLING ===");
