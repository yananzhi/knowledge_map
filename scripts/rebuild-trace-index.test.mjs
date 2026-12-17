/**
 * rebuild-trace-index.test.mjs — M7 T11：删 _index.jsonl → 重建脚本产出映射一致 + 幂等。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "rebuild-trace-index.mjs");
const NODE = process.execPath;

function header(agentId, sessionId) {
  return JSON.stringify({
    ts: "2026-09-16T00:00:00.000Z", type: "trace_header", header_version: 1,
    agent_id: agentId, kind: "main", session_id: sessionId,
    parent_agent_id: null, root_session_id: sessionId,
  });
}

function row(traceId, sessionId, turn, agentId) {
  return JSON.stringify({
    ts: "2026-09-16T00:01:00.000Z", event: "step_finish",
    turn_trace_id: traceId, session_id: sessionId, turn,
    agent_id: agentId, usage_cache_read: 1, usage_input_total: 2, usage_cache_source: "v2-flat",
  });
}

describe("M7-T11：索引重建", () => {
  let dir;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "m7-t11-"));
    const agents = path.join(dir, "u1", "traces", "agents");
    fs.mkdirSync(agents, { recursive: true });
    fs.writeFileSync(path.join(agents, "s_1.jsonl"),
      `${header("s_1", "s_1")}\n${row("t_a", "s_1", 1, "s_1")}\n${row("t_b", "s_1", 2, "s_1")}\nNOT_JSON\n`);
    fs.writeFileSync(path.join(agents, "ag_x.jsonl"),
      `${header("ag_x", "s_1")}\n${row("t_a", "s_1", 1, "ag_x")}\n`);
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function run() {
    return execFileSync(NODE, [SCRIPT, "--dir", dir, "--user", "u1"], { encoding: "utf8" });
  }

  function readIndex() {
    return fs.readFileSync(path.join(dir, "u1", "traces", "_index.jsonl"), "utf8");
  }

  it("删 index → 重建映射一致（turn×agent 去重，坏行跳过）", () => {
    const out = run();
    assert.match(out, /files=2 rows=3 badLines=1/);
    const rows = readIndex().trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(rows.length, 3);
    const keys = rows.map((r) => `${r.turn_trace_id}/${r.agent_id}`).sort();
    assert.deepEqual(keys, ["t_a/ag_x", "t_a/s_1", "t_b/s_1"]);
    assert.ok(rows.every((r) => r.session_id === "s_1"));
  });

  it("幂等：重跑字节一致", () => {
    run();
    const once = readIndex();
    const out2 = run();
    assert.match(out2, /rows=3/);
    assert.equal(readIndex(), once);
  });
});
