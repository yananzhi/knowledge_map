/**
 * trace-agent-file.test.ts — M7 Phase A（T1/T2）事实层与归属层。
 *
 * - TC-M7-1：header 懒写 + 幂等（串行/并发双 header 互斥）
 * - TC-M7-2：主 + 2 子写入 → header 谱系 + 索引 + readTraceLog 合并
 * - TC-M7-6：纯 legacy 文件 → readTraceLog 照常返回（兼容）
 * - TC-M7-8：删索引 → 兜底扫描仍可读；rebuild 脚本重建一致
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { execFileSync } from "node:child_process";
import {
  appendTraceLog,
  readTraceLog,
  readTraceIndex,
  readAgentFile,
  TRACE_INDEX_FILE,
} from "./trace.js";
import { removeDirWithRetry } from "../_test-utils.js";

const TEST_DIR = path.join(process.cwd(), `data-test-m7-t1-${process.pid}-${Date.now()}`);
const USER = "u1";

describe("M7-T1：agent 文件 + header 懒写", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("TC-M7-1：同一 agent 连续写只有首行 header；归属字段随行", async () => {
    await appendTraceLog(TEST_DIR, USER, "t_turn1", { event: "request" }, {
      agentId: "s_sess1", kind: "main", sessionId: "s_sess1", turn: 1,
    });
    await appendTraceLog(TEST_DIR, USER, "t_turn1", { event: "done" }, {
      agentId: "s_sess1", kind: "main", sessionId: "s_sess1", turn: 1,
    });
    const raw = await fse.readFile(
      path.join(TEST_DIR, USER, "traces", "agents", "s_sess1.jsonl"), "utf-8");
    const rows = raw.split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l));
    assert.equal(rows.length, 3, "header + 2 事件行");
    assert.equal(rows[0].type, "trace_header");
    assert.equal(rows[0].agent_id, "s_sess1");
    assert.equal(rows[0].kind, "main");
    assert.equal(rows[0].session_id, "s_sess1");
    assert.equal(rows[0].parent_agent_id, null);
    assert.equal(rows[1].agent_id, "s_sess1");
    assert.equal(rows[1].session_id, "s_sess1");
    assert.equal(rows[1].turn, 1);
    assert.equal(rows[1].turn_trace_id, "t_turn1");
    // legacy turn 文件不得出现（单写新布局）
    assert.equal(await fse.pathExists(path.join(TEST_DIR, USER, "traces", "t_turn1.jsonl")), false);
  });

  it("TC-M7-1b：并发 append 不产生两条 header", async () => {
    await Promise.all(Array.from({ length: 10 }, (_, i) =>
      appendTraceLog(TEST_DIR, USER, "t_c", { event: `e${i}` }, {
        agentId: "ag_task1", kind: "subagent", sessionId: "s_sess1",
        parentAgentId: "s_sess1", taskId: "task1",
      })));
    const rows = await readAgentFile(TEST_DIR, USER, "ag_task1");
    assert.equal(rows.length, 10, "10 事件行（header 已过滤）");
    const raw = await fse.readFile(
      path.join(TEST_DIR, USER, "traces", "agents", "ag_task1.jsonl"), "utf-8");
    const headers = raw.split("\n").filter((l) => l.includes('"trace_header"'));
    assert.equal(headers.length, 1, `只许一条 header，实际 ${headers.length}`);
  });

  it("TC-M7-2：主 + 2 子 → 谱系正确 + 索引 + 合并读", async () => {
    const turnId = "t_turn9";
    await appendTraceLog(TEST_DIR, USER, turnId, { event: "request" }, {
      agentId: "s_s9", kind: "main", sessionId: "s_s9", turn: 3,
    });
    await appendTraceLog(TEST_DIR, USER, turnId, { event: "subagent_start" }, {
      agentId: "ag_task-a", kind: "subagent", sessionId: "s_s9",
      parentAgentId: "s_s9", taskId: "task-a",
    });
    await appendTraceLog(TEST_DIR, USER, turnId, { event: "subagent_start" }, {
      agentId: "ag_task-b", kind: "subagent", sessionId: "s_s9",
      parentAgentId: "s_s9", taskId: "task-b",
    });
    // header 谱系
    const rawA = await fse.readFile(
      path.join(TEST_DIR, USER, "traces", "agents", "ag_task-a.jsonl"), "utf-8");
    const headerA = JSON.parse(rawA.split("\n")[0]);
    assert.equal(headerA.parent_agent_id, "s_s9");
    assert.equal(headerA.root_session_id, "s_s9");
    assert.equal(headerA.task_id, "task-a");
    // 索引三行（同一 turn 三个 agent）
    const index = await readTraceIndex(TEST_DIR, USER);
    assert.equal(index.filter((r) => r["turn_trace_id"] === turnId).length, 3);
    // 合并读：三行全回
    const merged = await readTraceLog(TEST_DIR, USER, turnId);
    assert.equal(merged.length, 3);
    assert.ok(merged.every((r) => r["turn_trace_id"] === turnId));
  });

  it("TC-M7-6：纯 legacy 文件照常读（兼容，不回落 404 逻辑）", async () => {
    const traceId = "t_legacy1";
    await fse.ensureDir(path.join(TEST_DIR, USER, "traces"));
    await fse.writeFile(path.join(TEST_DIR, USER, "traces", `${traceId}.jsonl`),
      `${JSON.stringify({ ts: "2026-01-01T00:00:00.000Z", event: "request" })}\n` +
      `${JSON.stringify({ ts: "2026-01-01T00:00:01.000Z", event: "done" })}\n`, "utf-8");
    const rows = await readTraceLog(TEST_DIR, USER, traceId);
    assert.equal(rows.length, 2);
    assert.equal(rows[0]["event"], "request");
  });

  it("TC-M7-8：删索引 → 兜底扫描仍可读；rebuild 脚本重建一致", async () => {
    const turnId = "t_rebuild1";
    await appendTraceLog(TEST_DIR, USER, turnId, { event: "request" }, {
      agentId: "s_sr", kind: "main", sessionId: "s_sr", turn: 1,
    });
    await appendTraceLog(TEST_DIR, USER, turnId, { event: "subagent_start" }, {
      agentId: "ag_rt", kind: "subagent", sessionId: "s_sr",
      parentAgentId: "s_sr", taskId: "rt",
    });
    const before = await readTraceIndex(TEST_DIR, USER);
    assert.ok(before.length >= 2, "索引应有行");
    // 删索引 → 兜底扫描仍返回两行
    await fse.remove(path.join(TEST_DIR, USER, "traces", TRACE_INDEX_FILE));
    assert.deepEqual(await readTraceIndex(TEST_DIR, USER), []);
    const fallback = await readTraceLog(TEST_DIR, USER, turnId);
    assert.equal(fallback.length, 2, "兜底扫描应找回两行");
    // rebuild 脚本重建 → 行数一致
    const script = path.join(process.cwd(), "..", "..", "scripts", "rebuild-trace-index.mjs");
    const out = execFileSync(process.execPath, [script, "--dir", TEST_DIR, "--user", USER], { encoding: "utf-8" });
    assert.match(out, /rows=2/);
    const after = await readTraceIndex(TEST_DIR, USER);
    assert.equal(after.filter((r) => r["turn_trace_id"] === turnId).length, 2);
    // 幂等：再跑一次行数不变
    execFileSync(process.execPath, [script, "--dir", TEST_DIR, "--user", USER], { encoding: "utf-8" });
    assert.equal((await readTraceIndex(TEST_DIR, USER)).length, after.length);
  });

  it("TC-M7-8b：索引损坏（坏行）→ 读索引跳过坏行 + 回落不 500", async () => {
    await appendTraceLog(TEST_DIR, USER, "t_idxbad", { event: "request" }, {
      agentId: "s_ib", kind: "main", sessionId: "s_ib", turn: 1,
    });
    await fse.appendFile(path.join(TEST_DIR, USER, "traces", TRACE_INDEX_FILE),
      "this is not json\n", "utf-8");
    const rows = await readTraceLog(TEST_DIR, USER, "t_idxbad");
    assert.equal(rows.length, 1, "坏索引行不得影响正常读");
  });
});
