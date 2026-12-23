#!/usr/bin/env node
/** Summarize timer artifacts for test-suite slimming decisions. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../../../..");
const ART = path.join(__dirname, "..", "artifacts");

const backend = JSON.parse(fs.readFileSync(path.join(ART, "backend-all.json"), "utf8")).results.map((r) => ({
  file: r.file.replace(/^packages\/backend\//, ""),
  ms: r.medianMs,
  ok: r.ok,
  pkg: "backend",
}));
const feJson = JSON.parse(fs.readFileSync(path.join(ART, "frontend-vitest.json"), "utf8"));
const frontend = feJson.testResults.map((r) => ({
  file: "packages/frontend/" + r.name.split("packages/frontend/").pop().split("\\").join("/"),
  ms: Math.round(r.endTime - r.startTime),
  tests: r.assertionResults?.length ?? 0,
  pkg: "frontend",
}));
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "scripts", "smoke.manifest.json"), "utf8"));
const smokeB = new Set(manifest.backend);
const smokeF = new Set(manifest.frontend);

function table(rows, label, n = 40) {
  const total = rows.reduce((s, r) => s + r.ms, 0);
  console.log(`\n=== ${label}: ${rows.length} files, sum ${(total / 1000).toFixed(1)}s ===`);
  let cum = 0;
  for (const r of rows.slice(0, n)) {
    cum += r.ms;
    console.log(
      `${String(Math.round(r.ms)).padStart(7)}ms ${((cum / total) * 100).toFixed(1).padStart(5)}% ` +
        `${r.pkg === "backend" ? (smokeB.has(r.file) ? "SMOKE" : "slow ") : smokeF.has(r.file) ? "SMOKE" : "slow "} ` +
        `${r.ok === false ? "FAIL " : ""}${r.file}` +
        (r.tests != null ? ` (${r.tests})` : ""),
    );
  }
  return total;
}

const bSorted = [...backend].sort((a, b) => b.ms - a.ms);
const fSorted = [...frontend].sort((a, b) => b.ms - a.ms);
table(bSorted, "backend all");
table(fSorted, "frontend all");
table(bSorted.filter((r) => smokeB.has(r.file)), "backend smoke manifest");
table(fSorted.filter((r) => smokeF.has(r.file)), "frontend smoke manifest");

const bFail = backend.filter((r) => !r.ok);
console.log(`\nbackend failures under measure: ${bFail.length}`, bFail.map((r) => r.file));

for (const [label, rows, total] of [
  ["backend", bSorted, backend.reduce((s, r) => s + r.ms, 0)],
  ["frontend", fSorted, frontend.reduce((s, r) => s + r.ms, 0)],
]) {
  console.log(`\n${label} thresholds:`);
  for (const t of [1000, 1500, 2000, 3000, 5000, 8000, 10000, 20000]) {
    const gt = rows.filter((r) => r.ms >= t);
    console.log(`  >=${t}ms: ${gt.length} files, sum ${(gt.reduce((s, r) => s + r.ms, 0) / 1000).toFixed(1)}s of ${(total / 1000).toFixed(1)}s`);
  }
}
