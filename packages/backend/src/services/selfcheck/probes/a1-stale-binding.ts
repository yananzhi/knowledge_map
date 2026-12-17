/**
 * selfcheck/probes/a1-stale-binding.ts — A1 显式绑定失效探针（L0 纯读）。
 *
 * 判定（`map/html-files.ts:isBoundPrimaryStale` 同语）：
 * `primary_html_file` 非空且不在磁盘顶层 html 里 ⇒ 每节点一条 finding。
 *
 * 读侧已回落派生显示页（用户仍可打开节点），自检是让人看见 + 可进第二层。
 * 修（第二层，探针不管执行）：把绑定指回派生页（`backfill_binding` 工具；
 * 换绑到别的页转 B 人工定）。注意现成 `backfillPrimaryHtmlFileForNode` 只处理
 * null 情形，stale 情形由 backfill_binding 工具实现时一并覆盖。
 */

import fse from "fs-extra";
import path from "node:path";
import { MapService } from "../../map-service.js";
import { findHtmlFiles, isBoundPrimaryStale, pickBoundOrDerivedPrimary } from "../../map/html-files.js";
import { registerProbe } from "../registry.js";
import type { ProbeContext, SelfcheckFinding, SelfcheckProbe } from "../types.js";

export const A1_PROBE_ID = "A1";
export const A1_BACKFILL_TOOL_NAME = "backfill_binding";

async function listNodeIds(userDir: string): Promise<string[]> {
  const nodesDir = path.join(userDir, "nodes");
  let entries: string[] = [];
  try {
    entries = await fse.readdir(nodesDir);
  } catch {
    return [];
  }
  const ids: string[] = [];
  for (const name of entries) {
    if (name.startsWith("_")) continue;
    try {
      const stat = await fse.stat(path.join(nodesDir, name));
      if (!stat.isDirectory()) continue;
    } catch {
      continue;
    }
    if (await fse.pathExists(path.join(nodesDir, name, "node.json"))) ids.push(name);
  }
  return ids.sort();
}

export async function runA1Probe(ctx: ProbeContext): Promise<SelfcheckFinding[]> {
  const service = new MapService(ctx.dataDir);
  const userDir = path.join(ctx.dataDir, ctx.userId);
  const findings: SelfcheckFinding[] = [];
  for (const nodeId of await listNodeIds(userDir)) {
    let label: string | undefined;
    let bound: string | null = null;
    let diskTop: string[] = [];
    try {
      const node = await service.readNode(ctx.userId, nodeId);
      label = node.label;
      bound = node.primary_html_file;
      diskTop = await findHtmlFiles(service.nodeDir(ctx.userId, nodeId));
      if (!isBoundPrimaryStale(node, diskTop)) continue;
    } catch {
      continue;
    }
    const derived = pickBoundOrDerivedPrimary({ primary_html_file: null }, diskTop, nodeId);
    const labelPart = label ? `（${label}）` : "";
    findings.push({
      checkId: A1_PROBE_ID,
      level: "warn",
      title: "显式绑定失效：primary_html_file 指向不存在的文件",
      detail:
        `绑定失效：节点 ${nodeId}${labelPart} 的 node.json primary_html_file="${bound}"，` +
        `但磁盘顶层没有该文件（顶层：${diskTop.length > 0 ? diskTop.join("、") : "（空）"}）。` +
        `读侧已回落派生显示页（当前看到的是 ${derived ?? "（无页）"}），用户仍可打开。` +
        `下一步：确认后用 backfill_binding 把绑定指回派生页；想换绑到别的页转人工定。`,
      evidence: {
        nodeId,
        diskFile: bound ?? undefined,
        route: `/api/pages/${ctx.userId}/${nodeId}/${derived ?? ""}`,
        extra: { bound, diskTopFiles: [...diskTop], derived },
      },
      fix: {
        fixability: "A",
        toolHint: {
          tool: A1_BACKFILL_TOOL_NAME,
          args: { nodeId },
        },
        recheck: { probe: A1_PROBE_ID, expect: `节点 ${nodeId} primary_html_file 有效（在磁盘顶层存在）` },
      },
    });
  }
  return findings;
}

export const A1_PROBE: SelfcheckProbe = {
  id: A1_PROBE_ID,
  category: "绑定",
  level: "warn",
  title: "显式绑定失效",
  readOnly: true,
  run: runA1Probe,
};

export function registerA1Probe(): void {
  registerProbe(A1_PROBE);
}
