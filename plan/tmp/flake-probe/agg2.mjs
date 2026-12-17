/** 旧策略下会失败的次数估算 + 关键分位（临时诊断，不入库）。
 *  旧实现：for attempt 0..4（共 5 次 rename，4 次重试，每次固定 10ms）→
 *  第 5 次尝试约在首次失败后 40ms；失败即抛。故「持续 >40ms」≈ 旧策略耗尽。 */
import fs from "node:fs";
import path from "node:path";

const prefix = process.argv[2] ?? "rename-stats";
const dir = path.resolve("plan/tmp/flake-probe");
const files = fs.readdirSync(dir).filter((f) => f.startsWith(prefix));
const eps = [];
for (const f of files) {
  for (const line of fs.readFileSync(path.join(dir, f), "utf-8").split("\n")) {
    if (!line.trim()) continue;
    const r = JSON.parse(line);
    if (r.retries > 0) eps.push(r);
  }
}
const spans = eps.map((e) => e.spanMs).sort((a, b) => a - b);
const q = (p) => spans[Math.min(spans.length - 1, Math.ceil((p / 100) * spans.length) - 1)];
console.log(JSON.stringify({
  processes: files.length,
  retryEpisodes: eps.length,
  spreads: { p50: q(50), p90: q(90), p95: q(95), p99: q(99), max: spans.at(-1) },
  detail: {
    "retries>=4 (旧策略第5次尝试仍在失败)": eps.filter((e) => e.retries >= 4).length,
    "retries>=5 (旧策略必然已抛)": eps.filter((e) => e.retries >= 5).length,
    "span>40ms (≈旧策略耗尽窗口)": eps.filter((e) => e.spanMs > 40).length,
    "span>50ms (旧窗口已超)": eps.filter((e) => e.spanMs > 50).length,
    "span>200ms": eps.filter((e) => e.spanMs > 200).length,
    "span>1500ms (新预算仍会失败)": eps.filter((e) => e.spanMs > 1500).length,
  },
  retryHistogram: eps.reduce((a, e) => { const k = `retries=${e.retries}`; a[k] = (a[k] ?? 0) + 1; return a; }, {}),
}, null, 2));
