import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// 仓库根 scripts（tsx 相对解析有歧义，用 import.meta.url 绝对定位）。
// test 文件在 packages/backend/src/agents/，到仓库根需上跳 4 级。
const SCRIPT_URL = pathToFileURL(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "scripts", "cache-hit-report.mjs"),
).href;
const { summarizeTraceDir } = (await import(SCRIPT_URL)) as {
  summarizeTraceDir: (dir: string) => {
    sessions: unknown[];
    summary: {
      requests: number; cacheRead: number; input: number; hitRate: number | null;
      cache_rows: number; parse_errors: number; m0_entry: string;
    };
  };
};

describe("cache-hit-report: summarizeTraceDir (TC4)", () => {
  let dir = "";

  beforeEach(async () => {
    dir = await fse.mkdtemp(path.join(os.tmpdir(), "m1-report-"));
    const t1 = [
      JSON.stringify({ event: "step_finish", usage_cache_read: 60, usage_input_total: 100, usage_cache_source: "v2-flat", assembly_system_hash: "aa", assembly_tools_hash: "bb", assembly_prefix_hash: "p1" }),
      JSON.stringify({ event: "step_finish", usage_cache_read: null, usage_input_total: 100, usage_cache_source: "absent", assembly_system_hash: "aa", assembly_tools_hash: "bb", assembly_prefix_hash: "p1" }),
      "{not json",
    ].join("\n");
    const t2 = [
      JSON.stringify({ event: "step_finish", usage_cache_read: 30, usage_input_total: 50, usage_cache_source: "v3-nested", assembly_system_hash: "aa", assembly_tools_hash: "bb", assembly_prefix_hash: "p1" }),
      JSON.stringify({ event: "step_finish", usage_cache_read: 0, usage_input_total: 50, usage_cache_source: "v2-flat", assembly_system_hash: "aa", assembly_tools_hash: "bb", assembly_prefix_hash: "p1" }),
    ].join("\n");
    await fse.writeFile(path.join(dir, "t_1.jsonl"), t1, "utf8");
    await fse.writeFile(path.join(dir, "t_2.jsonl"), t2, "utf8");
  });

  afterEach(async () => {
    await fse.remove(dir);
  });

  it("TC4: 精确计数", () => {
    const report = summarizeTraceDir(dir);
    const m = report.summary;
    assert.equal(m.requests, 4);
    assert.equal(m.cacheRead, 90);
    assert.equal(m.input, 300);
    assert.strictEqual(m.hitRate, 0.3);
    assert.equal(m.cache_rows, 3);
    assert.equal(m.parse_errors, 1);
    assert.equal(m.m0_entry, "A");
  });
});
