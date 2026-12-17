import { readFileSync } from "node:fs";
const d = JSON.parse(readFileSync("scripts/tmp/review-summary.json", "utf-8"));
const R = d.reviews;
console.log("=== total:", R.length);
// verdict x finish x edits
const withEdits = R.filter((r) => r.edits > 0);
console.log("with edits>0:", withEdits.length, "| edits total:", R.reduce((a, r) => a + r.edits, 0));
console.log("unknown/steps-exhausted with edits>0:", R.filter((r) => (r.verdict === "unknown" || r.verdict === "steps-exhausted") && r.edits > 0).length);
console.log("unknown/steps-exhausted with edits=0:", R.filter((r) => (r.verdict === "unknown" || r.verdict === "steps-exhausted") && r.edits === 0).length);
console.log("passed with edits>0 (should be 0):", R.filter((r) => r.verdict === "passed" && r.edits > 0).length);
// search args abuse
const searches = R.flatMap((r) => r.search_args.map((s) => ({ ...s, ts: r.ts })));
console.log("\n=== search_html calls:", searches.length);
console.log("max_matches>10:", searches.filter((s) => s.max > 10).length, "max_matches>20:", searches.filter((s) => s.max > 20).length, "max_matches=50:", searches.filter((s) => s.max === 50).length);
console.log("context_lines>5:", searches.filter((s) => s.ctx > 5).length);
const reads = R.flatMap((r) => r.read_args);
console.log("read_html_range calls:", reads.length, "span>100:", reads.filter((s) => s.span > 100).length, "span>150:", reads.filter((s) => s.span > 150).length);
// slowest
console.log("\n=== top5 slowest:");
[...R].sort((a, b) => b.dur_ms - a.dur_ms).slice(0, 5).forEach((r) =>
  console.log(` ${r.ts} ${r.type} steps=${r.steps} dur=${(r.dur_ms / 1000).toFixed(0)}s in_tok=${r.in_tok} edits=${r.edits} verdict=${r.verdict} finish=${r.finish} maxconn=${r.max_connect_ms} node=${r.node} problem=${r.problem.slice(0, 60)}`));
// biggest input
console.log("\n=== top5 input tokens:");
[...R].sort((a, b) => b.in_tok - a.in_tok).slice(0, 5).forEach((r) =>
  console.log(` ${r.ts} ${r.type} steps=${r.steps} in_tok=${r.in_tok} dur=${(r.dur_ms / 1000).toFixed(0)}s verdict=${r.verdict} node=${r.node}`));
// edits=0 + finish tool-calls: pure search loops
console.log("\n=== search-loop-no-conclusion (finish=tool-calls, edits=0):");
R.filter((r) => r.finish === "tool-calls" && r.edits === 0).forEach((r) =>
  console.log(` ${r.ts} ${r.type} steps=${r.steps} dur=${(r.dur_ms / 1000).toFixed(0)}s in_tok=${r.in_tok} tools=${r.tools.length} node=${r.node} problem=${r.problem.slice(0, 70)}`));
// issues excerpts
console.log("\n=== issues verdicts excerpts:");
R.filter((r) => r.verdict === "issues").forEach((r) => {
  console.log(`--- ${r.ts} ${r.type} node=${r.node} edits=${r.edits} cats=${r.cats.join("/")}`);
  console.log(`    problem: ${r.problem.slice(0, 100)}`);
  console.log(`    excerpt: ${r.excerpt.slice(0, 400)}`);
});
// unknown tails (what was it doing when cut off)
console.log("\n=== unknown/steps-exhausted tails:");
R.filter((r) => r.verdict === "unknown" || r.verdict === "steps-exhausted").forEach((r) => {
  console.log(`--- ${r.ts} ${r.type} edits=${r.edits} steps=${r.steps} finish=${r.finish} node=${r.node}`);
  console.log(`    tail: ${r.text_tail.slice(0, 300)}`);
});
