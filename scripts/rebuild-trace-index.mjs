#!/usr/bin/env node
/**
 * rebuild-trace-index.mjs — M7-T2：扫 agents/*.jsonl 的 header 行 + 各行 turn_trace_id，
 * 重建 traces/_index.jsonl（turn_trace_id → agent 文件解析）。
 *
 * 用法：node scripts/rebuild-trace-index.mjs --dir <dataDir> --user <userId>
 * 纯 Node ESM，零第三方依赖。坏行跳过；幂等（重建结果与内容一致，多跑不变）。
 */
import fs from "node:fs";
import path from "node:path";

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--dir" && argv[i + 1]) out.dir = argv[++i];
    else if (argv[i] === "--user" && argv[i + 1]) out.user = argv[++i];
  }
  return out;
}

function main() {
  const { dir, user } = parseArgs(process.argv);
  if (!dir || !user) {
    process.stderr.write("用法：node scripts/rebuild-trace-index.mjs --dir <dataDir> --user <userId>\n");
    process.exit(2);
  }
  const tracesDir = path.join(dir, user, "traces");
  const agentsDir = path.join(tracesDir, "agents");
  /** key = turn_trace_id \u0000 agent_id → 行（去重，保第一行 ts） */
  const seen = new Map();
  let files = 0;
  let badLines = 0;
  let agentsEntries = [];
  try {
    agentsEntries = fs.readdirSync(agentsDir, { withFileTypes: true });
  } catch {
    process.stdout.write("no agents dir, nothing to rebuild\n");
    return;
  }
  for (const entry of agentsEntries) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
    files++;
    const agentId = entry.name.slice(0, -".jsonl".length);
    let content;
    try {
      content = fs.readFileSync(path.join(agentsDir, entry.name), "utf-8");
    } catch {
      continue;
    }
    for (const line of content.split("\n")) {
      if (line.trim() === "") continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        badLines++;
        continue;
      }
      if (row.type === "trace_header" || typeof row.turn_trace_id !== "string") continue;
      const key = `${row.turn_trace_id} ${agentId}`;
      if (!seen.has(key)) {
        seen.set(key, {
          turn_trace_id: row.turn_trace_id,
          agent_id: row.agent_id ?? agentId,
          session_id: row.session_id ?? null,
          turn: row.turn ?? null,
          ts: typeof row.ts === "string" ? row.ts : new Date().toISOString(),
        });
      }
    }
  }
  const rows = [...seen.values()].sort((a, b) =>
    a.turn_trace_id < b.turn_trace_id ? -1 : a.turn_trace_id > b.turn_trace_id ? 1 : 0);
  try {
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(
      path.join(tracesDir, "_index.jsonl"),
      rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length > 0 ? "\n" : ""),
      "utf-8",
    );
  } catch (e) {
    process.stderr.write(`write index failed: ${e.message}\n`);
    process.exit(1);
  }
  process.stdout.write(`rebuilt: files=${files} rows=${rows.length} badLines=${badLines}\n`);
}

main();
