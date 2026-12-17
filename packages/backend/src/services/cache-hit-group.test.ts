/**
 * cache-hit-group.test.ts — M7 Phase C（T7）：分组纯函数 + TC-M7-13。
 *
 * `groupStepFinishRows`（cache-hit-aggregate.ts 扩展）：按 agent / turn 分组，
 * 每组复用 `summarizeStepFinishRows`（口径锁定）+ output 求和；
 * `prefixStableRate`：turn 代表值相邻比较（<2 个 → null）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  groupStepFinishRows,
  prefixStableRate,
} from "./cache-hit-aggregate.js";

function row(agent: string, turnTrace: string, turn: number, cr: number | null, it: number | null, prefix: string | null) {
  return {
    event: "step_finish", agent_id: agent, turn_trace_id: turnTrace, turn,
    usage_cache_read: cr, usage_input_total: it, usage_cache_source: "v2-flat",
    usage_output: 5, assembly_prefix_hash: prefix,
  };
}

describe("M7-C：T7 分组纯函数", () => {
  it("按 agent 分组：主/子行分离，汇总 + output 求和", () => {
    const g = groupStepFinishRows([
      row("s_1", "t_1", 1, 60, 100, "p1"),
      row("s_1", "t_1", 1, 0, 50, "p1"),
      row("ag_x", "t_1", 1, 30, 50, "p9"),
    ]);
    assert.equal(g.byAgent.length, 2);
    const main = g.byAgent.find((a) => a.agentId === "s_1")!;
    assert.equal(main.summary.requests, 2);
    assert.equal(main.summary.cacheRead, 60);
    assert.equal(main.output, 10);
    const sub = g.byAgent.find((a) => a.agentId === "ag_x")!;
    assert.equal(sub.summary.requests, 1);
    assert.equal(sub.summary.hitRate, 30 / 50);
  });

  it("按 turn 分组：代表 prefix 取组内首个非空", () => {
    const g = groupStepFinishRows([
      row("s_1", "t_1", 1, 60, 100, null),
      row("s_1", "t_1", 1, 0, 50, "p1"),
      row("s_1", "t_2", 2, 10, 20, "p1"),
    ]);
    assert.equal(g.byTurn.length, 2);
    assert.equal(g.byTurn[0].turn, 1);
    assert.equal(g.byTurn[0].prefixHash, "p1");
    assert.equal(g.byTurn[0].prefixHit, null); // 首轮无前驱
    assert.equal(g.byTurn[1].prefixHit, true);
  });

  it("TC-M7-13a：同会话 2 turn 同 prefix → prefixStableRate 非 null（=1）", () => {
    const g = groupStepFinishRows([
      row("s_1", "t_1", 1, 60, 100, "p1"),
      row("s_1", "t_2", 2, 10, 20, "p1"),
    ]);
    const rate = prefixStableRate(g.byTurn.map((t) => t.prefixHash));
    assert.equal(rate, 1);
  });

  it("TC-M7-13b：单 turn 会话 → prefixStableRate 为 null", () => {
    const g = groupStepFinishRows([row("s_1", "t_1", 1, 60, 100, "p1")]);
    assert.equal(prefixStableRate(g.byTurn.map((t) => t.prefixHash)), null);
  });

  it("prefixStableRate：分歧与空值（[a,b,a]→0；含 null 跳过）", () => {
    assert.equal(prefixStableRate(["a", "b", "a"]), 0);
    assert.equal(prefixStableRate(["a", null, "a"]), 1);
    assert.equal(prefixStableRate([null]), null);
    assert.equal(prefixStableRate([]), null);
  });

  it("无归属行：缺 agent_id/turn_trace_id 不抛错（unknown 组）", () => {
    const g = groupStepFinishRows([
      { event: "step_finish", usage_cache_read: 1, usage_input_total: 2, usage_cache_source: "v2-flat" },
    ]);
    assert.equal(g.byAgent.length, 1);
    assert.equal(g.byAgent[0].agentId, "unknown");
    assert.equal(g.byTurn.length, 1);
  });
});
