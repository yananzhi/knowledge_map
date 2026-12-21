/**
 * cache-hit-report-groupby.test.mjs — M7 T10：--group-by 锁定测试 + 改前回归。
 *
 * - 默认输出 === --group-by trace 输出（逐字节一致，T10 验收）
 * - --group-by session 把 agents/ 两文件并到同一会话组；legacy 文件进 unattributed
 * - T10 回归：改动前脚本（fixtures/ 固化的 Phase C 前版本）与当前默认输出逐字节一致
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "cache-hit-report.mjs");
/**
 * 改前脚本 = Phase C 提交 b543b1b 的父版本。
 * 2.2.0 发版时历史被压缩重写，b543b1b 沦为悬空对象：本地对象库还在（测试能过），
 * 干净克隆 / CI 里不存在（`git show b543b1b^` 必失败），故固化为 fixture。
 */
const PRE_PHASE_C = path.join(HERE, "fixtures", "cache-hit-report.pre-phase-c.mjs");
const NODE = process.execPath;

function fin(cr, it, extra = {}) {
  return JSON.stringify({
    event: "step_finish", usage_cache_read: cr, usage_input_total: it,
    usage_cache_source: "v2-flat", ...extra,
  });
}

function header(agentId, sessionId, parent) {
  return JSON.stringify({
    ts: "2026-09-16T00:00:00.000Z", type: "trace_header", header_version: 1,
    agent_id: agentId, kind: agentId.startsWith("ag_") ? "subagent" : "main",
    session_id: sessionId, parent_agent_id: parent, root_session_id: sessionId,
  });
}

function run(dir, extraArgs = []) {
  return execFileSync(NODE, [SCRIPT, "--dir", dir, "--format", "json", ...extraArgs], { encoding: "utf8" });
}

describe("M7-T10：--group-by", () => {
  let dir;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "m7-t10-"));
    const agents = path.join(dir, "agents");
    fs.mkdirSync(agents, { recursive: true });
    fs.writeFileSync(path.join(agents, "s_1.jsonl"),
      `${header("s_1", "s_1", null)}\n${fin(60, 100)}\n`);
    fs.writeFileSync(path.join(agents, "ag_task-1.jsonl"),
      `${header("ag_task-1", "s_1", "s_1")}\n${fin(30, 50)}\n`);
    fs.writeFileSync(path.join(dir, "t_old.jsonl"), `${fin(1, 2)}\n`);
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("默认输出与 --group-by trace 逐字节一致", () => {
    assert.equal(run(dir), run(dir, ["--group-by", "trace"]));
  });

  it("--group-by session：同会话合并，legacy 进 unattributed", () => {
    const body = JSON.parse(run(dir, ["--group-by", "session"]));
    const names = body.sessions.map((s) => s.session).sort();
    assert.deepEqual(names, ["s_1", "unattributed"]);
    const s1 = body.sessions.find((s) => s.session === "s_1");
    assert.equal(s1.requests, 2);
    assert.equal(s1.cacheRead, 90);
  });

  it("--group-by agent：按 agent 文件分行", () => {
    const body = JSON.parse(run(dir, ["--group-by", "agent"]));
    const names = body.sessions.map((s) => s.session).sort();
    assert.deepEqual(names, ["ag_task-1", "s_1", "t_old"]);
  });

  it("T10 回归：改前脚本默认输出与当前逐字节一致", () => {
    // 改前版本已固化为 fixtures/ 下的文件，不再从 git 历史取（悬空对象在干净克隆里不存在）。
    // 注意：旧脚本 main 守卫要求文件名以 cache-hit-report.mjs 结尾，另存必须保留该后缀
    const oldPath = path.join(dir, "old-cache-hit-report.mjs");
    fs.copyFileSync(PRE_PHASE_C, oldPath);
    for (const format of ["table", "json"]) {
      const oldOut = execFileSync(NODE, [oldPath, "--dir", dir, "--format", format], { encoding: "utf8" });
      const newOut = execFileSync(NODE, [SCRIPT, "--dir", dir, "--format", format], { encoding: "utf8" });
      assert.equal(newOut, oldOut, `format=${format} 默认输出与改前逐字节一致`);
    }
  });
});
