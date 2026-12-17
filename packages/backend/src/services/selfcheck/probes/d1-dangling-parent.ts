/**
 * selfcheck/probes/d1-dangling-parent.ts — D1 parent 悬空探针（L0 纯读）。
 *
 * 判定：`node.parent` 非空且指向不存在的节点 id ⇒ 每节点一条 finding。
 *
 * ⚠️ 刻意不复用 `MapService.detectOrphans`：它会写 `_orphan.json`
 * （`map-service.ts:1617 writeOrphan`），违反 L0 禁写盘铁律。此处只读重实现
 * “扫描 + parent 检查”的一半，`_orphan.json` 是否同步不管（D6 已否决单独立项）。
 *
 * 修（第二层）：接回哪必须 LLM/人工判断（候选父按 label/relations 相似定，
 * `orphan_adopt` 落地前走手册），高危，需确认 + 修前快照。
 */

import fse from "fs-extra";
import path from "node:path";
import { MapService } from "../../map-service.js";
import { registerProbe } from "../registry.js";
import type { ProbeContext, SelfcheckFinding, SelfcheckProbe } from "../types.js";

export const D1_PROBE_ID = "D1";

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

export async function runD1Probe(ctx: ProbeContext): Promise<SelfcheckFinding[]> {
  const service = new MapService(ctx.dataDir);
  const userDir = path.join(ctx.dataDir, ctx.userId);
  const ids = await listNodeIds(userDir);
  const idSet = new Set(ids);
  const parents = new Map<string, { parent: string; label?: string }>();
  for (const nodeId of ids) {
    try {
      const node = await service.readNode(ctx.userId, nodeId);
      if (node.parent && !idSet.has(node.parent)) {
        parents.set(nodeId, { parent: node.parent, label: node.label });
      }
    } catch {
      continue;
    }
  }
  return [...parents.entries()].map(([nodeId, info]) => ({
    checkId: D1_PROBE_ID,
    level: "error" as const,
    title: "parent 悬空：指向不存在的节点",
    detail:
      `树断裂：节点 ${nodeId}（${info.label ?? "无label"}）的 node.json parent="${info.parent}"，` +
      `但全图无此节点（位置：nodes/${nodeId}/node.json parent 字段）。` +
      `该节点在 readFullMap 中不可达，页面与计划直链可能连带失效。`,
    evidence: {
      nodeId,
      extra: { missingParent: info.parent },
    },
    fix: {
      fixability: "B" as const,
      manualGuide:
        `接回或清理（二选一，需确认+修前快照）：1）用 moveNode 把 ${nodeId} 接回一个真实父节点` +
        `（候选父由 LLM 按 label/relations 相似推荐，orphan_adopt 落地后转自动）；` +
        `2）确认是废弃节点则用 batchPermanentDelete 清掉。复检重跑 D1 应为 0 悬空。`,
      recheck: { probe: D1_PROBE_ID, expect: `节点 ${nodeId} parent 指向存在的节点或已清理` },
    },
  }));
}

export const D1_PROBE: SelfcheckProbe = {
  id: D1_PROBE_ID,
  category: "树",
  level: "error",
  title: "parent 指向不存在节点",
  readOnly: true,
  run: runD1Probe,
};

export function registerD1Probe(): void {
  registerProbe(D1_PROBE);
}
