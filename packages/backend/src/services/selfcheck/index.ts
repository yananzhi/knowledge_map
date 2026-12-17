/**
 * selfcheck/index.ts — 默认装配：探针 + 修复映射一次注册。
 *
 * 首批：A4 两条修复分支（认领 adopt_page 无损 / 归档 archive_page 丢弃留底）、A1 backfill_binding、
 * D1 走手册。后续新增检查项在此追加即可，不动框架。
 */

import { registerProbe, registerRepair } from "./registry.js";
import { A4_PROBE } from "./probes/a4-orphan-pages.js";
import { A1_PROBE } from "./probes/a1-stale-binding.js";
import { D1_PROBE } from "./probes/d1-dangling-parent.js";
import { P1_PROBE } from "./probes/p1-plan-links.js";

export function registerDefaultSelfchecks(): void {
  registerProbe(A4_PROBE);
  registerProbe(A1_PROBE);
  registerProbe(D1_PROBE);
  registerProbe(P1_PROBE);
  registerRepair({
    checkId: "A4",
    kind: "adopt",
    toolName: "adopt_page",
    needsConfirm: true,
    needsSnapshot: true,
  });
  registerRepair({
    checkId: "A4",
    kind: "archive",
    toolName: "archive_page",
    needsConfirm: true,
    needsSnapshot: true,
  });
  registerRepair({
    checkId: "A1",
    kind: "backfill",
    toolName: "backfill_binding",
    needsConfirm: true,
    needsSnapshot: true,
  });
  registerRepair({
    checkId: "D1",
    kind: "reattach",
    manualGuide:
      "接回或清理二选一，需确认+修前快照：用 moveNode 接回真实父节点" +
      "（候选父由 LLM 按 label/relations 相似推荐），或用 batchPermanentDelete 清理废弃节点" +
      "（orphan_adopt 工具落地后转自动）。",
    needsConfirm: true,
    needsSnapshot: true,
  });
  registerRepair({
    checkId: "P1",
    kind: "manual",
    manualGuide:
      "按 finding 定位到学习计划条目，在知识地图找到正确节点后调 updatePlan 重写该条目的 " +
      "node_id（或清空走读时自动重解析）；改前先确认，改后重跑 P1 复检。",
    needsConfirm: true,
    needsSnapshot: true,
  });
}

export { listProbes, getProbe, getRepairs, validateFinding } from "./registry.js";
export { runProbes } from "./runner.js";
export { buildReport, renderMarkdownReport } from "./report.js";
