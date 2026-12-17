/**
 * cache-hit-aggregate.test.ts — M7 Phase B（T5 口径 + T7 雏形）。
 *
 * 口径纯函数 `summarizeStepFinishRows`（services/cache-hit-aggregate.ts）：
 * - TC-M7-3：同批数字，legacy 行 vs agent 行（多归属字段）→ 逐字段相等
 * - TC-M7-4：无账单 → null；零命中 → 0；input=0 → null（分开三条）
 * - 坏行计数 + 单桶缺席 + uncached 派生（双桶俱全才计）
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  summarizeStepFinishRows,
  groupStepFinishRows,
  deriveTurnDurations,
  parseTraceLine,
  CALIBER_VERSION,
} from "./cache-hit-aggregate.js";

const LEGACY_ROWS = [
  { event: "step_finish", usage_cache_read: 60, usage_input_total: 100, usage_cache_source: "v2-flat", assembly_system_hash: "aa", assembly_tools_hash: "bb", assembly_prefix_hash: "p1" },
  { event: "step_finish", usage_cache_read: null, usage_input_total: 100, usage_cache_source: "absent", assembly_system_hash: "aa", assembly_tools_hash: "bb", assembly_prefix_hash: "p1" },
  { event: "step_finish", usage_cache_read: 30, usage_input_total: 50, usage_cache_source: "v3-nested", assembly_system_hash: "aa", assembly_tools_hash: "bb", assembly_prefix_hash: "p1" },
  { event: "step_finish", usage_cache_read: 0, usage_input_total: 50, usage_cache_source: "v2-flat", assembly_system_hash: "aa", assembly_tools_hash: "bb", assembly_prefix_hash: "p1" },
];

const AGENT_ROWS = LEGACY_ROWS.map((r, i) => ({
  ...r,
  ts: `2026-09-16T00:00:0${i}.000Z`,
  agent_id: i < 2 ? "s_s1" : "ag_task-x",
  agent_kind: i < 2 ? "main" : "subagent",
  session_id: "s_s1",
  parent_agent_id: i < 2 ? null : "s_s1",
  turn_trace_id: "t_turn1",
  turn: 1,
  span_id: `s_span${i}`,
  depth: i < 2 ? 0 : 2,
}));

describe("M7-B：口径纯函数（T5 定稿 + T7 雏形）", () => {
  it("TC-M7-3：同批数字新旧两路逐字段相等", () => {
    const fromLegacy = summarizeStepFinishRows(LEGACY_ROWS);
    const fromAgent = summarizeStepFinishRows(AGENT_ROWS);
    assert.deepEqual(fromAgent, fromLegacy);
    assert.equal(fromLegacy.requests, 4);
    assert.equal(fromLegacy.cacheRead, 90);
    assert.equal(fromLegacy.input, 300);
    assert.equal(fromLegacy.cache_rows, 3);
    assert.equal(fromLegacy.hitRate, 90 / 300);
  });

  it("TC-M7-3b：与 M1 报表脚本同 fixture 同值（含 prefixStable 退化口径）", () => {
    const s = summarizeStepFinishRows(LEGACY_ROWS);
    assert.equal(s.prefixStable, 1); // 全等 → 1
    assert.equal(s.parse_errors, 0);
  });

  it("TC-M7-4a：无有效账单 → hitRate === null（禁 0 冒充）", () => {
    const s = summarizeStepFinishRows([
      { event: "step_finish", usage_cache_read: null, usage_input_total: 100, usage_cache_source: "absent" },
      { event: "step_finish", usage_cache_read: null, usage_input_total: null, usage_cache_source: "absent" },
    ]);
    assert.equal(s.requests, 2);
    assert.equal(s.cache_rows, 0);
    assert.equal(s.hitRate, null);
  });

  it("TC-M7-4b：测得零命中 → hitRate === 0（与 null 区分）", () => {
    const s = summarizeStepFinishRows([
      { event: "step_finish", usage_cache_read: 0, usage_input_total: 50, usage_cache_source: "v2-flat" },
    ]);
    assert.equal(s.cache_rows, 1);
    assert.equal(s.hitRate, 0);
  });

  it("TC-M7-4c：input 总和为 0 → hitRate === null（禁除零）", () => {
    const s = summarizeStepFinishRows([
      { event: "step_finish", usage_cache_read: 0, usage_input_total: 0, usage_cache_source: "v2-flat" },
    ]);
    assert.equal(s.hitRate, null);
  });

  it("单桶缺席：只有 total 无 cacheRead → 不计 cache_rows 但计 requests/input", () => {
    const s = summarizeStepFinishRows([
      { event: "step_finish", usage_cache_read: null, usage_input_total: 80, usage_cache_source: "v2-flat" },
    ]);
    assert.equal(s.requests, 1);
    assert.equal(s.input, 80);
    assert.equal(s.cache_rows, 0);
    assert.equal(s.hitRate, null);
  });

  it("坏行：JSON 坏行计 parse_errors 且不中断", () => {
    const s = summarizeStepFinishRows([
      JSON.stringify(LEGACY_ROWS[0]),
      "this is not json",
      JSON.stringify({ event: "tool_call", tool_name: "x" }),
    ]);
    assert.equal(s.parse_errors, 1);
    assert.equal(s.requests, 1);
    assert.equal(s.cacheRead, 60);
  });

  it("T5：uncached_input 派生（双桶俱全才计；含缓存口径下恒 ≥ 0）", () => {
    const s = summarizeStepFinishRows(LEGACY_ROWS);
    // 行1: 100-60=40；行3: 50-30=20；行4: 50-0=50；行2 缺 cacheRead 不计
    assert.equal(s.uncachedInput, 110);
    assert.equal(s.uncached_rows, 3);
    assert.ok(s.uncachedInput >= 0);
  });

  it("parseTraceLine：坏行回 null，好行回对象", () => {
    assert.equal(parseTraceLine("nope{"), null);
    assert.deepEqual(parseTraceLine('{"a":1}'), { a: 1 });
    assert.equal(parseTraceLine(""), null);
  });

  it("CALIBER_VERSION 已标记（含缓存确认语义）", () => {
    assert.equal(CALIBER_VERSION, 1);
  });
});

describe("M12：deriveTurnDurations（墙钟派生）", () => {
  const D_ROWS = [
    { event: "step_finish", turn_trace_id: "k1", turn: 1, ts: "2026-09-20T00:00:00.000Z" },
    // 非 step_finish 行也计入（M12 要"全部 trace 行"首尾，groupStepFinishRows 只收 step_finish）
    { event: "stream_start", turn_trace_id: "k1", turn: 1, ts: "2026-09-20T00:00:05.000Z" },
    { event: "step_finish", turn_trace_id: "k2", turn: 2, ts: "2026-09-20T00:00:10.000Z" },
    { event: "step_finish", turn_trace_id: "k3", turn: 3 },
    { event: "step_finish", turn_trace_id: "k3", turn: 3, ts: "not-a-date" },
    { event: "step_finish", turn: 7, ts: "2026-09-20T00:00:20.000Z" },
    { event: "step_finish" },
  ];

  it("TC-M12-2：两行 ts 差 == duration；单行 ⇒ 0；无 ts/非法 ts ⇒ null", () => {
    const d = deriveTurnDurations(D_ROWS);
    assert.equal(d.get("k1"), 5000);
    assert.equal(d.get("k2"), 0);
    assert.equal(d.get("k3"), null);
    assert.equal(d.get("turn:7"), 0);
    assert.equal(d.get("unknown"), null);
  });

  it("TC-M12-2b：分组键与 groupStepFinishRows 同构", () => {
    const d = deriveTurnDurations(D_ROWS);
    const byTurnKeys = groupStepFinishRows(D_ROWS).byTurn.map((t) => t.key).sort();
    assert.deepEqual([...d.keys()].sort(), byTurnKeys);
  });

  it("TC-M12-2c：纯非 step_finish 键只进时长（不动聚合函数）", () => {
    const rows = [
      { event: "stream_start", turn_trace_id: "k9", turn: 9, ts: "2026-09-20T00:00:00.000Z" },
      { event: "stream_start", turn_trace_id: "k9", turn: 9, ts: "2026-09-20T00:00:03.000Z" },
    ];
    assert.equal(deriveTurnDurations(rows).get("k9"), 3000);
    assert.equal(groupStepFinishRows(rows).byTurn.length, 0);
  });
});
