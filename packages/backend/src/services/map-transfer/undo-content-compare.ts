import fse from "fs-extra";
import path from "node:path";
import { remapHtmlUrls, remapNotePackageLinks } from "../share/remap.js";
import type { MapStructureNode } from "../map-structure/structure.js";
import { remapTransferHtmlUrls } from "./html-remap.js";
import {
  collectNotePackage,
  computeNotePackageDigest,
} from "../notes/note-package.js";

export interface UndoContentDivergence {
  readonly sourceId: string;
  readonly targetId: string;
  readonly reason: string;
}

interface ObjectPairInput {
  readonly source_id: string;
  readonly target_id: string;
  readonly pages?: Record<string, string> | undefined;
}

export interface UndoContentCompareOptions {
  readonly userId?: string;
  readonly externalRefs?: "keep" | "drop";
}

function sortedJoin(values: readonly unknown[]): string {
  return [...values].map((v) => String(v)).sort().join("\n");
}

async function comparePair(
  mapsDir: string,
  sourceMapId: string,
  targetMapId: string,
  object: ObjectPairInput,
  idMap: ReadonlyMap<string, string>,
  sourceNodes: Readonly<Record<string, MapStructureNode>>,
  targetNodes: Readonly<Record<string, MapStructureNode>>,
  options?: UndoContentCompareOptions,
): Promise<string | null> {
  const source = sourceNodes[object.source_id];
  const target = targetNodes[object.target_id];
  // 目标缺失 → 跳过（交由调用方的缺失检查报 OPERATION_CONFLICT，语义更准）；
  // 源缺失 → 无其他检查兜底，必须拦。
  if (!target) return null;
  if (!source) return "源节点缺失，无法校验";

  for (const field of ["label", "level", "node_type"] as const) {
    if (JSON.stringify(source[field] ?? null) !== JSON.stringify(target[field] ?? null)) {
      return `字段 ${field} 不一致`;
    }
  }
  if (sortedJoin(source.tags ?? []) !== sortedJoin(target.tags ?? [])) return "标签不一致";
  if (sortedJoin(source.html_files ?? []) !== sortedJoin(target.html_files ?? [])) {
    return "页面清单不一致";
  }

  const expectedChildren: string[] = [];
  for (const child of source.children ?? []) {
    const mapped = idMap.get(child);
    if (!mapped) return `子节点 ${child} 不在原操作内`;
    expectedChildren.push(mapped);
  }
  if (sortedJoin(expectedChildren) !== sortedJoin(target.children ?? [])) return "子节点不一致";

  // 页面字节：复制写入时重写页内 URL（remapHtmlUrls），比对前对源做同样变换。
  const sourceDir = path.join(mapsDir, sourceMapId, "nodes", object.source_id);
  const targetDir = path.join(mapsDir, targetMapId, "nodes", object.target_id);
  const realSourceNote = source.node_type === "page:note" && !source.is_link;
  const realTargetNote = target.node_type === "page:note" && !target.is_link;
  if (realSourceNote !== realTargetNote) return "笔记类型或链接状态不一致";
  if (realSourceNote && realTargetNote) {
    try {
      const sourceNote = await collectNotePackage(sourceDir);
      const targetNote = await collectNotePackage(targetDir);
      const expectedSource = options?.userId
        ? remapNotePackageLinks(sourceNote, idMap, {
            rewriteUrl: (url) => remapTransferHtmlUrls(url, new Map(idMap), {
              userId: options.userId!,
              sourceMapId,
              targetMapId,
              sourceNodeId: object.source_id,
              externalRefs: options.externalRefs ?? "keep",
            }, "note.md"),
          }).notePackage
        : sourceNote;
      if (computeNotePackageDigest(expectedSource) !== computeNotePackageDigest(targetNote)) {
        return "笔记正文或图片内容不一致";
      }
    } catch {
      return "笔记正文或图片无法读取";
    }
  }
  const pages = object.pages ?? {};
  for (const file of source.html_files ?? []) {
    const targetFile = pages[file] ?? file;
    let sourceBytes: Buffer;
    let targetBytes: Buffer;
    try {
      sourceBytes = await fse.readFile(path.join(sourceDir, file));
      targetBytes = await fse.readFile(path.join(targetDir, targetFile));
    } catch {
      return `页面 ${file} 缺失`;
    }
    const expected = remapHtmlUrls(sourceBytes.toString("utf-8"), new Map(idMap), targetMapId);
    if (expected !== targetBytes.toString("utf-8")) return `页面 ${file} 内容不一致`;
  }
  const expectedFiles = new Set((source.html_files ?? []).map((file) => pages[file] ?? file));
  for (const file of target.html_files ?? []) {
    if (!expectedFiles.has(file)) return `副本多出页面 ${file}`;
  }
  return null;
}

/**
 * P2-1：copy-undo 内容级比对。
 *
 * 快照非 recorded（无 Git / 提交失败）时，用“副本 == 源”验证两边自原操作后
 * 未被外部改过，替代原来的只告警。语义复刻 git-head 门：源、目标任一侧改过
 * 都判不一致（保守但安全，且与有 Git 时的行为一致——git 门同样拦两侧提交）。
 *
 * 比对走快照语义（与复制写入同一 lens）：节点字段取 readMapStructure 结果
 *（schema 归一化 + html_files 磁盘派生），页面字节取磁盘（源先经 remapHtmlUrls
 * 变换，与写入路径一致）。
 *
 * 比对面：label/level/node_type/tags/html 文件清单/子节点（经 id 映射）/
 * 页面字节/笔记正文与引用图片摘要。跳过：id/parent（跨图必然不同）、status（复制策略按 F07.2 重置）、
 * relations（包外关系按策略断开）、guidance、mastery/wrongbook/quiz
 *（复制本就不带个人记录）、link_target、primary_html_file（派生字段）。
 *
 * 源缺失/损坏按不一致处理（fail-closed）；目标缺失则跳过，
 * 交由调用方的缺失检查报 OPERATION_CONFLICT（语义更准）。
 */
export async function findCopyContentDivergences(
  mapsDir: string,
  sourceMapId: string,
  targetMapId: string,
  objects: readonly ObjectPairInput[],
  sourceNodes: Readonly<Record<string, MapStructureNode>>,
  targetNodes: Readonly<Record<string, MapStructureNode>>,
  options: UndoContentCompareOptions = {},
): Promise<UndoContentDivergence[]> {
  const divergences: UndoContentDivergence[] = [];
  const idMap = new Map(objects.map((o) => [o.source_id, o.target_id] as const));
  for (const object of objects) {
    const reason = await comparePair(
      mapsDir,
      sourceMapId,
      targetMapId,
      object,
      idMap,
      sourceNodes,
      targetNodes,
      options,
    );
    if (reason) {
      divergences.push({ sourceId: object.source_id, targetId: object.target_id, reason });
    }
  }
  return divergences;
}
