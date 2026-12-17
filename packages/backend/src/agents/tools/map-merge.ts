/**
 * map-merge.ts — `merge_nodes`（纯结构）与 `combine_pages`（内容整合）**共用的合并骨架**。
 *
 * 为什么拆开（§12.12-M3）：中文"合并"天然两义 ——「整理结构」与「把内容合成一页」。
 * 旧 `merge_nodes` 把两者混在一个工具里（`html` 只是**可选**参数），于是"用户说合并、
 * 模型不传 html"就静默产出一个多页节点，而 UI 只能显示一页 ⇒ 用户以为内容丢了。
 * 现在：
 *   · `merge_nodes`  = 只整理结构，各源页**原样保留**为多页面（≥2 页时须显式 `keep_pages`）；
 *   · `combine_pages` = 把各源页内容整合成**一页** `{merged_node_id}.html`（html 必填）。
 *
 * 共享的部分（校验 / 建节点 / 复制页面 / 收尾）都在这里，避免两条工具路径各写一遍漂移。
 */
import fse from "fs-extra";
import path from "node:path";
import { CURRENT_DATA_VERSION, type KnowledgeNode } from "@knowledge-world/shared";
import { logWarn } from "../../services/logger.js";
import { findHtmlFiles, type MapService } from "../../services/map-service.js";

export interface MergeRequest {
  node_ids: string[];
  merged_node_id: string;
  merged_node_label: string;
}

/** 通过校验的合并计划。 */
export interface MergePlan {
  sourceNodes: KnowledgeNode[];
  parentId: string;
  mergedChildren: string[];
  mergedTags: string[];
  mergedRelations: string[];
  /** 各源节点类型一致时沿用（M4：不再把 `page:*` 硬写成 knowledge）。 */
  mergedNodeType: KnowledgeNode["node_type"];
}

export type MergePlanResult = { ok: true; plan: MergePlan } | { ok: false; display: string };

/**
 * 读源节点 + 校验（同一父节点、目标 ID 未被占用）+ 汇总子节点/标签/关联。
 * 失败时返回可直接回给模型的 `display`（与旧 merge_nodes 的文案保持一致）。
 */
export async function planMerge(
  mapService: MapService,
  userId: string,
  req: MergeRequest,
): Promise<MergePlanResult> {
  const sourceNodes: KnowledgeNode[] = [];
  for (const nid of req.node_ids) {
    try {
      sourceNodes.push(await mapService.readNode(userId, nid));
    } catch {
      return { ok: false, display: `源节点「${nid}」不存在` };
    }
  }

  const parentId = sourceNodes[0].parent;
  if (!parentId) {
    return { ok: false, display: "根级学科节点不能合并" };
  }
  for (const n of sourceNodes) {
    if (n.parent !== parentId) {
      return { ok: false, display: `节点「${n.id}」的父节点与其他不同，只能合并同一父节点下的兄弟节点` };
    }
  }

  try {
    await mapService.readNode(userId, req.merged_node_id);
    return { ok: false, display: `节点「${req.merged_node_id}」已存在` };
  } catch (err) {
    // expected: merged_node_id does not exist yet, proceed to merge
    logWarn("tools: merge — id does not exist (expected)", {
      userId,
      merged_node_id: req.merged_node_id,
      err: err instanceof Error ? err.message : String(err),
    });
  }

  const mergedChildren: string[] = [];
  const mergedTags: string[] = [];
  const mergedRelations: string[] = [];
  for (const n of sourceNodes) {
    for (const c of n.children) if (!mergedChildren.includes(c)) mergedChildren.push(c);
    for (const t of n.tags) if (!mergedTags.includes(t)) mergedTags.push(t);
    for (const r of n.relations) if (!mergedRelations.includes(r)) mergedRelations.push(r);
  }

  const sourceNodeType = sourceNodes[0].node_type ?? "knowledge";
  const mergedNodeType = sourceNodes.every((n) => (n.node_type ?? "knowledge") === sourceNodeType)
    ? sourceNodeType
    : "knowledge";

  return {
    ok: true,
    plan: { sourceNodes, parentId, mergedChildren, mergedTags, mergedRelations, mergedNodeType },
  };
}

/** 建合并节点（`html_files` 起步为空，页面由调用方按自己的语义写入）。 */
export async function createMergedNode(
  mapService: MapService,
  userId: string,
  req: MergeRequest,
  plan: MergePlan,
): Promise<void> {
  await mapService.addNode(userId, plan.parentId, {
    id: req.merged_node_id,
    label: req.merged_node_label,
    parent: plan.parentId,
    status: "unvisited",
    children: plan.mergedChildren,
    relations: plan.mergedRelations,
    level: plan.sourceNodes[0].level,
    grade: plan.sourceNodes[0].grade,
    tags: plan.mergedTags,
    node_type: plan.mergedNodeType,
    html_files: [],
    _version: CURRENT_DATA_VERSION,
  });
}

/**
 * 结构合并用：把各源节点的页面**按字节**复制进合并节点目录。
 * 同名不再静默跳过（唯一化重命名 `{base}-{n}.html`），且被占用名字（含目标目录里的历史
 * 孤儿页）也计入判断 —— 既不丢内容，也不静默覆盖。
 * 登记的 `html_files` 是**本次真正复制的文件清单**，不做目录重扫（重扫会把孤儿页升格为页面）。
 */
export async function copySourcePagesInto(
  mapService: MapService,
  userId: string,
  dataDir: string,
  req: MergeRequest,
  plan: MergePlan,
): Promise<{ copied: string[]; renamed: Array<{ from: string; to: string }> }> {
  const mergedDir = path.join(dataDir, userId, "nodes", req.merged_node_id);
  const usedNames = new Set<string>(await findHtmlFiles(mergedDir));
  const files: Array<{ filename: string; content: Buffer }> = [];
  const renamed: Array<{ from: string; to: string }> = [];

  for (const n of plan.sourceNodes) {
    const srcDir = path.join(dataDir, userId, "nodes", n.id);
    for (const hf of await findHtmlFiles(srcDir)) {
      let targetName = hf;
      if (usedNames.has(targetName)) {
        const base = hf.replace(/\.html$/i, "");
        let idx = 2;
        while (usedNames.has(`${base}-${idx}.html`)) idx++;
        targetName = `${base}-${idx}.html`;
        renamed.push({ from: `${n.id}/${hf}`, to: targetName });
      }
      usedNames.add(targetName);
      files.push({ filename: targetName, content: await fse.readFile(path.join(srcDir, hf)) });
    }
  }

  if (files.length > 0) {
    // 结构合并是有意保留多页面 ⇒ 显式声明，跳过数据层绑定不变量
    await mapService.addHtmlFiles(userId, req.merged_node_id, files, { allowBindingChange: true });
  }
  return { copied: files.map((f) => f.filename), renamed };
}

/** 收尾：源节点的子节点重挂到合并节点，源节点移入回收站（可恢复）。
 *  V15：指向源节点的软链接跟到合并节点（与学习计划直链联动同理；
 *  不跟则合并即制造悬空引用 —— readFullMap 只能灰显，无人认领）。 */
export async function finalizeMerge(
  mapService: MapService,
  userId: string,
  req: MergeRequest,
  plan: MergePlan,
): Promise<void> {
  for (const childId of plan.mergedChildren) {
    try {
      const child = await mapService.readNode(userId, childId);
      child.parent = req.merged_node_id;
      await mapService.writeNode(userId, child);
    } catch (err) {
      logWarn("tools: merge child reparent skipped", {
        userId,
        childId,
        merged_node_id: req.merged_node_id,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  // V15 link 跟随：源节点即将进 trash，其引用者改指合并节点
  for (const n of plan.sourceNodes) {
    try {
      const referrers = await mapService.findReferrers(userId, n.id);
      for (const r of referrers) {
        try {
          const link = await mapService.readNode(userId, r.linkId);
          link.link_target = req.merged_node_id;
          await mapService.writeNode(userId, link);
        } catch (err) {
          logWarn("tools: merge link relink skipped", {
            userId,
            linkId: r.linkId,
            merged_node_id: req.merged_node_id,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } catch (err) {
      logWarn("tools: merge link relink lookup failed", {
        userId,
        sourceId: n.id,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  for (const n of plan.sourceNodes) {
    await mapService.moveToTrash(userId, n.id);
  }
}
