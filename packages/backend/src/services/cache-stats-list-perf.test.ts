/**
 * cache-stats-list-perf.test.ts — debug 页 cache-hit 太慢的复现测试。
 *
 * 生产现象：GET /api/debug/cache-hit 单次 35s+（16 会话），且每次必重建。
 * 根因：listSessionSummaries 对每个会话各做一次“quickScan 全量读 + rebuild 全量读”，
 * 即 O(会话数 × 文件数) 次整文件读 + JSON.parse。
 *
 * 本用例按 fse.readFile 调用次数断言单遍扫描上界：
 * 旧实现 2×S×F 次（S=会话数，F=文件数）必超；修后约 F 次。
 */
import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { appendTraceLog } from "../agents/trace.js";
import { listSessionSummaries } from "./cache-stats-service.js";
import { removeDirWithRetry } from "../_test-utils.js";

const TEST_DIR = path.join(process.cwd(), `data-test-list-perf-${process.pid}-${Date.now()}`);
const USER = "u_perf";
const SESSIONS = ["s_perf_1", "s_perf_2", "s_perf_3", "s_perf_4"];
const FILES_PER_SESSION = 6;
const ROWS_PER_FILE = 20;
const TOTAL_FILES = SESSIONS.length * FILES_PER_SESSION;

function finishRow(sessionId: string, turn: number, n: number) {
  return {
    event: "step_finish", step_number: n, finish_reason: "stop",
    usage_cache_read: 60, usage_input_total: 100, usage_cache_source: "v2-flat",
    usage_output: 5, assembly_prefix_hash: "p1",
    turn_trace_id: `t_${sessionId}_${turn}`, turn,
    session_id: sessionId,
  };
}

async function seed() {
  for (const s of SESSIONS) {
    for (let f = 0; f < FILES_PER_SESSION; f++) {
      const agentId = `perf_${s}_${f}`;
      for (let r = 0; r < ROWS_PER_FILE; r++) {
        await appendTraceLog(TEST_DIR, USER, `t_${s}_${f}`,
          finishRow(s, f + 1, r + 1),
          { agentId, kind: "main", sessionId: s, parentAgentId: null });
      }
    }
  }
}

describe("listSessionSummaries 扫描复杂度", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => {
    mock.restoreAll();
    await removeDirWithRetry(TEST_DIR);
  });

  it("全量列表只做单遍 trace 扫描（fse.readFile 调用 ≤ 文件数 + 会话数 + 余量）", async () => {
    await seed();
    const spy = mock.method(fse, "readFile");
    let list;
    try {
      list = await listSessionSummaries(TEST_DIR, USER);
    } finally {
      mock.restoreAll();
    }
    // 正确性：每会话 requests = 文件数 × 每文件行数
    assert.equal(list.sessions.length, SESSIONS.length);
    for (const row of list.sessions) {
      assert.equal(row.requests, FILES_PER_SESSION * ROWS_PER_FILE);
    }
    // 复杂度：旧实现每会话各读全量一次 = 2×S×F + 归属 F = 216 次；单遍应约 F = 24 次。
    const bound = TOTAL_FILES + SESSIONS.length + 8;
    assert.ok(
      spy.mock.callCount() <= bound,
      `listSessionSummaries 读了 ${spy.mock.callCount()} 次整文件（上界 ${bound}），仍是 O(会话数×文件数) 重复扫描`,
    );

    // 水位未动时直接复用派生文件：updated_at 不变（旧实现每次全量重建，updated_at 必变）。
    const firstUpdated = new Map(list.sessions.map((s) => [s.session_id, s.updated_at]));
    const spy2 = mock.method(fse, "readFile");
    let second;
    try {
      second = await listSessionSummaries(TEST_DIR, USER);
    } finally {
      mock.restoreAll();
    }
    for (const row of second.sessions) {
      assert.equal(row.updated_at, firstUpdated.get(row.session_id), "水位未动应复用缓存，不重建");
      assert.equal(row.requests, FILES_PER_SESSION * ROWS_PER_FILE);
    }
    assert.ok(
      spy2.mock.callCount() <= bound,
      `复用路径读了 ${spy2.mock.callCount()} 次整文件（上界 ${bound}）`,
    );
  });
});
