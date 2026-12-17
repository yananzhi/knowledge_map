/**
 * cache-stats-service.test.ts — M7 Phase C（T6）：派生层自愈语义。
 *
 * - TC-M7-5：删派生文件 → 读时自愈（与删前一致）；ver=999 → 丢弃重建；
 *   坏 JSON → 移 `.bak.<stamp>` + 重建；事实新增行 → 水位落后懒补
 * - TC-M7-12：无会话 turn 的 usage 进 `_no-session` 桶，不混入用户会话
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { appendTraceLog } from "../agents/trace.js";
import {
  rebuildSessionStats,
  readSessionStats,
  CACHE_STATS_VER,
  statsFilePath,
} from "./cache-stats-service.js";
import { removeDirWithRetry } from "../_test-utils.js";

const TEST_DIR = path.join(process.cwd(), `data-test-m7-t6-${process.pid}-${Date.now()}`);
const USER = "u1";
const SESSION = "s_t6";

function finish(cr: number | null, it: number | null, extra?: Record<string, unknown>) {
  return {
    event: "step_finish", step_number: 1, finish_reason: "stop",
    usage_cache_read: cr, usage_input_total: it, usage_cache_source: "v2-flat",
    usage_output: 5, assembly_prefix_hash: "p1", ...extra,
  };
}

async function seedMain() {
  await appendTraceLog(TEST_DIR, USER, "t_1",
    finish(60, 100, { turn_trace_id: "t_1", turn: 1 }),
    { agentId: SESSION, kind: "main", sessionId: SESSION, parentAgentId: null });
  await appendTraceLog(TEST_DIR, USER, "t_1",
    finish(0, 50, { turn_trace_id: "t_1", turn: 1 }),
    { agentId: SESSION, kind: "main", sessionId: SESSION, parentAgentId: null });
}

describe("M7-T6：派生层 cache-stats", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("rebuild：汇总 = 行求和，ver 标记，seq 水位", async () => {
    await seedMain();
    const view = await rebuildSessionStats(TEST_DIR, USER, SESSION);
    assert.equal(view.ver, CACHE_STATS_VER);
    assert.equal(view.session_id, SESSION);
    assert.equal(view.totals.requests, 2);
    assert.equal(view.totals.cacheRead, 60);
    assert.equal(view.totals.input, 150);
    assert.equal(view.hitRate, 60 / 150);
    assert.equal(view.agents.length, 1);
    assert.equal(view.agents[0].agent_id, SESSION);
    assert.equal(view.agents[0].usage_recorded, true);
    assert.equal(view.turns.length, 1);
    assert.equal(view.turns[0].turn, 1);
    assert.equal(view.seq.trace_files, 1);
    assert.equal(view.seq.events, 3); // header + 2 行
  });

  it("TC-M7-5a：删派生文件 → 读时自愈，结果与删前一致", async () => {
    await seedMain();
    const before = await rebuildSessionStats(TEST_DIR, USER, SESSION);
    await fse.remove(statsFilePath(TEST_DIR, USER, SESSION));
    const after = await readSessionStats(TEST_DIR, USER, SESSION);
    assert.deepEqual(
      { ...after, updated_at: null },
      { ...before, updated_at: null },
    );
  });

  it("TC-M7-5b：ver=999 → 丢弃重建（不抛错，不沿用旧值）", async () => {
    await seedMain();
    await rebuildSessionStats(TEST_DIR, USER, SESSION);
    const file = statsFilePath(TEST_DIR, USER, SESSION);
    const bad = { ...(await fse.readJson(file)), ver: 999, totals: { requests: 4242 } };
    await fse.writeJson(file, bad);
    const view = await readSessionStats(TEST_DIR, USER, SESSION);
    assert.equal(view.ver, CACHE_STATS_VER);
    assert.equal(view.totals.requests, 2);
  });

  it("TC-M7-5c：坏 JSON → 移 .bak.<stamp> + 重建", async () => {
    await seedMain();
    await rebuildSessionStats(TEST_DIR, USER, SESSION);
    const file = statsFilePath(TEST_DIR, USER, SESSION);
    await fse.writeFile(file, "{broken json");
    const view = await readSessionStats(TEST_DIR, USER, SESSION);
    assert.equal(view.totals.requests, 2);
    const dir = path.dirname(file);
    const leftovers = (await fse.readdir(dir)).filter((f) => f.startsWith(`${SESSION}.json.bak.`));
    assert.equal(leftovers.length, 1, "坏文件应被移走备份");
  });

  it("TC-M7-5d：事实新增行 → 水位落后读时懒补", async () => {
    await seedMain();
    const before = await rebuildSessionStats(TEST_DIR, USER, SESSION);
    assert.equal(before.totals.requests, 2);
    await appendTraceLog(TEST_DIR, USER, "t_2",
      finish(30, 60, { turn_trace_id: "t_2", turn: 2 }),
      { agentId: SESSION, kind: "main", sessionId: SESSION, parentAgentId: null });
    const after = await readSessionStats(TEST_DIR, USER, SESSION);
    assert.equal(after.totals.requests, 3);
    assert.equal(after.turns.length, 2);
  });

  it("TC-M7-12：无会话 turn 进 _no-session 桶，不混入用户会话", async () => {
    // 无会话回落：agentId = ag_<traceId>，header 无 session_id
    await appendTraceLog(TEST_DIR, USER, "t_nosess",
      finish(10, 40, { turn_trace_id: "t_nosess" }),
      { agentId: "ag_t_nosess", kind: "subagent", sessionId: null, parentAgentId: null });
    const bucket = await rebuildSessionStats(TEST_DIR, USER, "_no-session");
    assert.equal(bucket.totals.requests, 1);
    assert.equal(bucket.totals.cacheRead, 10);
    const userView = await rebuildSessionStats(TEST_DIR, USER, SESSION);
    assert.equal(userView.totals.requests, 0);
    assert.equal(userView.hitRate, null);
  });
});

describe("M12：时长派生 + 版本 2", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  // 显式 ts（appendTraceLog 允许调用方覆盖 ts；不用它内部 new Date，避免同毫秒 duration=0）
  const T0 = "2026-09-20T00:00:00.000Z";
  const T10 = "2026-09-20T00:00:10.000Z";
  const T30 = "2026-09-20T00:00:30.000Z";

  async function seedThreeTurns() {
    await appendTraceLog(TEST_DIR, USER, "t_1",
      finish(60, 100, { turn: 1, ts: T0 }),
      { agentId: SESSION, kind: "main", sessionId: SESSION, parentAgentId: null });
    await appendTraceLog(TEST_DIR, USER, "t_1",
      finish(0, 50, { turn: 1, ts: T30 }),
      { agentId: SESSION, kind: "main", sessionId: SESSION, parentAgentId: null });
    await appendTraceLog(TEST_DIR, USER, "t_2",
      finish(10, 40, { turn: 2, ts: T10 }),
      { agentId: SESSION, kind: "main", sessionId: SESSION, parentAgentId: null });
    // turn 3：无 ts 行（ts: undefined 在 JSON 序列化时被丢弃 ⇒ 行无 ts）
    await appendTraceLog(TEST_DIR, USER, "t_3",
      finish(5, 20, { turn: 3, ts: undefined }),
      { agentId: SESSION, kind: "main", sessionId: SESSION, parentAgentId: null });
  }

  it("TC-M12-1：ver1 旧文件读端自动重算为 ver2，时长依事实 ts 派生", async () => {
    await seedThreeTurns();
    await rebuildSessionStats(TEST_DIR, USER, SESSION);
    const file = statsFilePath(TEST_DIR, USER, SESSION);
    const stale = { ...(await fse.readJson(file)), ver: 1 };
    await fse.writeJson(file, stale);
    const view = await readSessionStats(TEST_DIR, USER, SESSION);
    assert.equal(view.ver, 2);
    assert.equal(view.turns[0].duration_ms, 30000);
    assert.equal(view.totals.wall_ms, 30000);
  });

  it("TC-M12-3：wall_ms 为已知轮之和（含 0 轮；全 null ⇒ null）", async () => {
    await seedThreeTurns();
    const view = await rebuildSessionStats(TEST_DIR, USER, SESSION);
    assert.equal(view.turns.length, 3);
    assert.equal(view.turns[0].duration_ms, 30000);
    assert.equal(view.turns[1].duration_ms, 0);
    assert.equal(view.turns[2].duration_ms, null);
    assert.equal(view.totals.wall_ms, 30000);
  });

  it("TC-M12-3-null：全轮无 ts ⇒ wall_ms === null", async () => {
    await appendTraceLog(TEST_DIR, USER, "t_9",
      finish(5, 20, { turn: 9, ts: undefined }),
      { agentId: SESSION, kind: "main", sessionId: SESSION, parentAgentId: null });
    const view = await rebuildSessionStats(TEST_DIR, USER, SESSION);
    assert.equal(view.turns[0].duration_ms, null);
    assert.equal(view.totals.wall_ms, null);
  });

  it("TC-M12-3b：turns[].output 为该轮 usage_output 之和", async () => {
    await seedThreeTurns();
    const view = await rebuildSessionStats(TEST_DIR, USER, SESSION);
    assert.equal(view.turns[0].output, 10); // 5 + 5
    assert.equal(view.turns[1].output, 5);
    assert.equal(view.turns[2].output, 5);
  });
});
