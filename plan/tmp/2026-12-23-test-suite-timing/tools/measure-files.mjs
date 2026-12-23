#!/usr/bin/env node
/**
 * Per-file wall-time measurement for backend/frontend test files.
 * Runs each test file in its own process with bounded concurrency and writes JSON.
 *
 * Usage:
 *   node measure-files.mjs --pkg backend|frontend|all [--scope all|manifest|slow]
 *     [--concurrency 8] [--rounds 1] [--out path] [--filter substr]
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "../../../..");
const BACKEND = path.join(PROJECT_ROOT, "packages", "backend");
const FRONTEND = path.join(PROJECT_ROOT, "packages", "frontend");
const MANIFEST = path.join(PROJECT_ROOT, "scripts", "smoke.manifest.json");

const argv = process.argv.slice(2);
function arg(name, dflt) {
  const i = argv.indexOf(`--${name}`);
  return i !== -1 ? argv[i + 1] : dflt;
}
const pkgArg = arg("pkg", "all");
const scope = arg("scope", "all");
const concurrency = parseInt(arg("concurrency", "8"), 10);
const rounds = parseInt(arg("rounds", "1"), 10);
const filter = arg("filter", "");
const outPath = arg("out", path.join(__dirname, "timings.json"));

function walk(dir, out, re, excludeSubstr = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    const rel = path.relative(PROJECT_ROOT, full).split(path.sep).join("/");
    if (e.isDirectory()) {
      if (rel.includes("node_modules") || excludeSubstr.some((x) => rel.includes(x))) continue;
      walk(full, out, re, excludeSubstr);
    } else if (re.test(e.name)) out.push(rel);
  }
  return out;
}

function discover() {
  const result = [];
  const manifest = JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
  if (pkgArg === "all" || pkgArg === "backend") {
    const all = walk(path.join(BACKEND, "src"), [], /\.test\.ts$/, ["/src/test-real"]).sort();
    const files = scope === "all" ? all
      : scope === "manifest" ? manifest.backend
      : all.filter((f) => !new Set(manifest.backend).has(f.replace(/^packages\/backend\//, "")));
    for (const f of files) result.push({ pkg: "backend", file: f });
  }
  if (pkgArg === "all" || pkgArg === "frontend") {
    const all = walk(path.join(FRONTEND, "src"), [], /\.test\.(ts|tsx)$/).sort();
    const fe = (f) => f.replace(/^packages\/frontend\//, "");
    const files = scope === "all" ? all
      : scope === "manifest" ? manifest.frontend.map((f) => `packages/frontend/${f}`)
      : all.filter((f) => !new Set(manifest.frontend).has(fe(f)));
    for (const f of files) result.push({ pkg: "frontend", file: f });
  }
  return filter ? result.filter((r) => r.file.includes(filter)) : result;
}

function runTimed(cmd, args, cwd, timeoutMs = 600000) {
  return new Promise((resolve) => {
    const start = Date.now();
    const child = spawn(cmd, args, { cwd, env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"], shell: false });
    let tail = "";
    const onData = (d) => { tail = (tail + d.toString()).slice(-2000); };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { child.kill("SIGKILL"); } catch {} }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ms: Date.now() - start, code, timedOut, tail });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ms: Date.now() - start, code: 1, timedOut: false, tail: String(err) });
    });
  });
}

function runOne(entry) {
  if (entry.pkg === "backend") {
    const rel = entry.file.replace(/^packages\/backend\//, "");
    return runTimed(process.execPath, ["--import", "tsx", "--test", "--test-reporter=dot", rel], BACKEND);
  }
  const rel = entry.file.replace(/^packages\/frontend\//, "");
  const vitest = path.join(FRONTEND, "node_modules", "vitest", "vitest.mjs");
  const vitestBin = fs.existsSync(vitest) ? vitest : path.join(PROJECT_ROOT, "node_modules", "vitest", "vitest.mjs");
  return runTimed(process.execPath, [vitestBin, "run", rel, "--reporter=dot", "--poolOptions.forks.maxForks=1", "--poolOptions.forks.minForks=1"], FRONTEND);
}

async function runPool(entries, n) {
  const results = new Array(entries.length);
  let next = 0;
  let done = 0;
  async function worker() {
    while (true) {
      const idx = next++;
      if (idx >= entries.length) return;
      const e = entries[idx];
      const per = [];
      for (let r = 0; r < rounds; r++) {
        const res = await runOne(e);
        per.push(res);
        if (res.code !== 0) {
          process.stderr.write(`[warn] ${e.file} round ${r + 1} exit ${res.code}${res.timedOut ? " TIMEOUT" : ""}\n`);
        }
      }
      const ms = per.map((p) => p.ms);
      const sorted = [...ms].sort((a, b) => a - b);
      const median = sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : Math.round((sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2);
      results[idx] = { ...e, medianMs: median, runsMs: ms, ok: per.every((p) => p.code === 0), tail: per.find((p) => p.code !== 0)?.tail };
      done++;
      if (done % 20 === 0 || done === entries.length) process.stdout.write(`\r${done}/${entries.length}`);
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, n) }, worker));
  process.stdout.write("\n");
  return results;
}

const entries = discover();
console.log(`Measuring ${entries.length} files (rounds=${rounds}, concurrency=${concurrency}, scope=${scope})`);
const started = Date.now();
const results = await runPool(entries, concurrency);
results.sort((a, b) => b.medianMs - a.medianMs);
const out = { meta: { startedAt: new Date(started).toISOString(), rounds, concurrency, scope, pkg: pkgArg, elapsedMs: Date.now() - started, count: entries.length }, results };
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
console.log(`Total wall: ${((Date.now() - started) / 1000).toFixed(1)}s -> ${outPath}`);
for (const r of results.slice(0, 25)) {
  console.log(`${String(r.medianMs).padStart(7)}ms  ${r.pkg.padEnd(8)} ${r.file}${r.ok ? "" : "  FAIL"}`);
}
