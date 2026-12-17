/** 汇总 rename-stats JSONL：重试次数与 EPERM 持续时长分布（临时诊断，不入库）。 */
import fs from "node:fs";
import path from "node:path";

const prefix = process.argv[2] ?? "rename-stats";
const dir = path.resolve("plan/tmp/flake-probe");
const files = fs.readdirSync(dir).filter((f) => f.startsWith(prefix));
const recs = [];
for (const f of files) {
  for (const line of fs.readFileSync(path.join(dir, f), "utf-8").split("\n")) {
    if (line.trim()) recs.push(JSON.parse(line));
  }
}
const episodes = recs.filter((r) => r.retries > 0);
const ok = episodes.filter((r) => r.ok);
const spans = episodes.map((r) => r.spanMs).sort((a, b) => a - b);
const retries = episodes.map((r) => r.retries).sort((a, b) => a - b);
function pct(arr, p) {
  if (!arr.length) return null;
  const i = Math.min(arr.length - 1, Math.ceil((p / 100) * arr.length) - 1);
  return arr[i];
}
console.log(JSON.stringify({
  files: files.length,
  totalWriteOps: recs.length,
  episodesWithRetry: episodes.length,
  episodesFailed: episodes.length - ok.length,
  ratePer1000Ops: ((episodes.length / recs.length) * 1000).toFixed(2),
  spanMs: { min: spans[0] ?? null, p50: pct(spans, 50), p90: pct(spans, 90), p95: pct(spans, 95), p99: pct(spans, 99), max: spans.at(-1) ?? null },
  retries: { min: retries[0] ?? null, p50: pct(retries, 50), p90: pct(retries, 90), max: retries.at(-1) ?? null },
  over50ms: spans.filter((s) => s > 50).length,
  over200ms: spans.filter((s) => s > 200).length,
  over1000ms: spans.filter((s) => s > 1000).length,
  histogram: Object.entries(
    spans.reduce((acc, s) => {
      const b = s <= 20 ? "<=20ms" : s <= 50 ? "21-50ms" : s <= 100 ? "51-100ms" : s <= 200 ? "101-200ms" : s <= 500 ? "201-500ms" : s <= 1500 ? "501-1500ms" : ">1500ms";
      acc[b] = (acc[b] ?? 0) + 1;
      return acc;
    }, {}),
  ),
}, null, 2));
