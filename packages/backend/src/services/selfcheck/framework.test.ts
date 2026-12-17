/**
 * selfcheck/framework.test.ts — 默认装配 + runner fail-open + report 三节。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { MapService } from "../map-service.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import { _clearSelfcheckRegistry, getRepairs, listProbes } from "./registry.js";
import { runProbes } from "./runner.js";
import { buildReport, renderMarkdownReport } from "./report.js";
import { registerDefaultSelfchecks } from "./index.js";
import { A4_PROBE } from "./probes/a4-orphan-pages.js";
import type { SelfcheckProbe } from "./types.js";

const TEST_DIR = path.join(process.cwd(), "data-test-selfcheck-fw");
const USER = "user1";

describe("selfcheck 默认装配与运行器", () => {
  beforeEach(async () => {
    _clearSelfcheckRegistry();
    await removeDirWithRetry(TEST_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    _clearSelfcheckRegistry();
  });

  it("默认装配含 A4/A1/D1 探针 + 各自修复映射", () => {
    registerDefaultSelfchecks();
    const ids = listProbes().map((p) => p.id);
    assert.ok(ids.includes("A4"));
    assert.ok(ids.includes("A1"));
    assert.ok(ids.includes("D1"));
    assert.ok(ids.includes("P1"), "学习计划引用探针随默认自检一起跑（整理节点后无需 LLM 记得调）");
    const repairs = getRepairs("A4");
    assert.equal(repairs.length, 2);
    const archive = repairs.find((r) => r.kind === "archive");
    assert.equal(archive?.toolName, "archive_page");
    assert.equal(archive?.needsSnapshot, true);
    const adopt = repairs.find((r) => r.kind === "adopt");
    assert.equal(adopt?.toolName, "adopt_page", "认领分支已有工具（无损：登记进 html_files）");
    assert.equal(adopt?.needsSnapshot, true);
    const backfill = getRepairs("A1").find((r) => r.kind === "backfill");
    assert.equal(backfill?.toolName, "backfill_binding");
    const reattach = getRepairs("D1").find((r) => r.kind === "reattach");
    assert.equal(reattach?.toolName, undefined);
    assert.ok((reattach?.manualGuide ?? "").includes("moveNode"));
    const p1manual = getRepairs("P1").find((r) => r.kind === "manual");
    assert.ok((p1manual?.manualGuide ?? "").includes("updatePlan"));
    assert.equal(p1manual?.needsConfirm, true);
  });

  it("runner fail-open：坏探针转 error finding，不阻断好探针", async () => {
    const bad: SelfcheckProbe = {
      id: "BAD",
      category: "test",
      level: "warn",
      title: "bad",
      readOnly: true,
      run: async () => {
        throw new Error("boom");
      },
    };
    const service = new MapService(TEST_DIR);
    await service.initUser(USER, [{ id: "math", label: "数学" }]);
    const result = await runProbes([bad, A4_PROBE], { dataDir: TEST_DIR, userId: USER });
    assert.equal(result.probeErrors, 1);
    assert.ok(result.findings.some((f) => f.checkId === "BAD" && f.level === "error"));
  });

  it("report 三节渲染：有工具 / 需判断 / 纯提示各归其位", async () => {
    const service = new MapService(TEST_DIR);
    await service.initUser(USER, [{ id: "math", label: "数学" }]);
    await service.addNode(USER, "math", {
      id: "demo",
      label: "demo",
      parent: "math",
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
      html_files: ["demo.html"],
    });
    const dir = path.join(TEST_DIR, USER, "nodes", "demo");
    await fse.ensureDir(dir);
    await fse.outputFile(path.join(dir, "demo.html"), "<h1>a</h1>");
    await fse.outputFile(path.join(dir, "demo-bak.html"), "<h1>b</h1>");

    const result = await runProbes([A4_PROBE], { dataDir: TEST_DIR, userId: USER });
    assert.equal(result.findings.length, 1);
    const report = buildReport(result.findings, { dataDir: TEST_DIR, userId: USER });
    assert.equal(report.summary.withToolHint, 1);
    const md = renderMarkdownReport(report);
    assert.ok(md.includes("## 1. 有修复工具"));
    assert.ok(md.includes("archive_page"));
    assert.ok(md.includes("重跑 A4"));
  });
});
