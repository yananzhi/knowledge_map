/**
 * selfcheck/probes/a4-orphan-pages.ts — A4 孤儿页探针（L0 纯读）。
 *
 * 判定：某节点目录顶层 *.html（不含 archive/ 子目录）减去 `node.json.html_files` 登记，
 * 差值非空 ⇒ 该节点有孤儿页。**但"孤儿"有两种身份，修复动作正好相反**，故按身份分组出 finding：
 *
 *  · **认领（adopt，无损）**：磁盘顶层有、登记里没有，而它**就是当前展示页**（有效绑定/派生规则
 *    选中它），或者整个节点一个页面都没登记（登记机制整个没落地）⇒ 登记进 html_files 即可，
 *    用户看到的页面不变。孤儿页最常见的成因就是这种"该登记没登记"。
 *  · **归档（archive，丢弃留底）**：节点已有登记页面，这个孤儿是多余的副本/旧版 ⇒ 移入 archive/。
 *  · **人工（manual）**：名字非法（页面路由会 400）**且是展示页** ⇒ 两个工具都不该碰
 *    （认领进来也打不开，归档又等于换页），只能人工改名/换页。
 *
 * 合并产物节点（analogy-thinking / money-management）的**归档**分支降级为 B（第二页可能是内容页，
 * 归档等于隐藏内容，必须人工判断后再动）；认领分支永远无损，不降级。
 *
 * 一个节点最多出 3 条 finding（认领 / 归档 / 人工各一条）：一条 toolHint 只能装一种语义，
 * 混装会让 LLM 把"登记"和"丢弃"当成同一件事。
 */

import fse from "fs-extra";
import path from "node:path";
import { MapService } from "../../map-service.js";
import { findHtmlFiles, pickBoundOrDerivedPrimary } from "../../map/html-files.js";
import { isReachablePageFilename } from "../../map/page-filename.js";
import { MERGED_PRODUCT_NODE_IDS } from "../../map/html-archive-migration.js";
import { registerProbe } from "../registry.js";
import type { ProbeContext, SelfcheckFinding, SelfcheckProbe } from "../types.js";

export const A4_PROBE_ID = "A4";
export const A4_ARCHIVE_TOOL_NAME = "archive_page";
export const A4_ADOPT_TOOL_NAME = "adopt_page";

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

/** 一个孤儿的身份 ⇒ 该派给哪个工具（`manual` = 不给工具，转人工）。 */
export type OrphanIdentity = "adopt" | "archive" | "manual";

/**
 * 判定孤儿的身份（纯函数，便于单测与复用）。
 *  `registeredCount === 0` ⇒ 整个节点都没登记过，磁盘上的页面都是"待纳管"，一律认领。
 */
export function classifyOrphan(args: {
  filename: string;
  displayPage: string | null;
  registeredCount: number;
}): OrphanIdentity {
  const isDisplay = args.displayPage === args.filename;
  const reachable = isReachablePageFilename(args.filename);
  if (isDisplay) return reachable ? "adopt" : "manual";
  if (!reachable) return "archive";
  return args.registeredCount === 0 ? "adopt" : "archive";
}

function labelPart(label?: string): string {
  return label ? `（${label}）` : "";
}

function routesFor(userId: string, nodeId: string, files: readonly string[]): string {
  const reachable = files.filter((f) => isReachablePageFilename(f));
  if (reachable.length === 0) return "（文件名非法，无可用路由）";
  return reachable.map((f) => `/api/pages/${userId}/${nodeId}/${f}`).join("、");
}

function registeredLine(registered: readonly string[]): string {
  return `登记（node.json html_files）：${registered.length > 0 ? registered.join("、") : "（空）"}。`;
}

/** 认领类 detail：说清"为什么这是认领而不是丢弃"，并给出下一步。 */
export function buildAdoptDetail(args: {
  nodeId: string;
  label?: string;
  adopted: readonly string[];
  registered: readonly string[];
  displayPage: string | null;
  userId: string;
}): string {
  const wholeNodeUnregistered = args.registered.length === 0;
  const why = wholeNodeUnregistered
    ? "该节点一个页面都没登记（登记环节整个没落地），磁盘上的页面全是待纳管的"
    : `其中 ${args.displayPage ?? "（未知）"} 是当前展示页却没有登记（登记残缺）`;
  return [
    `孤儿页（认领类）：节点 ${args.nodeId}${labelPart(args.label)} 磁盘顶层有 ${args.adopted.length} 个未登记页面：${args.adopted.join("、")}。`,
    registeredLine(args.registered),
    `为什么建议认领：${why}——这些文件已在磁盘上，读侧展示的就是它们，认领只是把"没登记"补上，用户看到的页面不变（认领永不换页）。`,
    `证据路由：${routesFor(args.userId, args.nodeId, args.adopted)}。`,
    "下一步：确认这些页面确实属于该节点后用 adopt_page 认领（只登记进 html_files，主页面不动）；复检重跑 A4，该节点差值应为 0。",
  ].join("\n");
}

/** 归档类 detail：强调这是"丢弃留底"，并要求先确认是副本。 */
export function buildArchiveDetail(args: {
  nodeId: string;
  label?: string;
  orphans: readonly string[];
  registered: readonly string[];
  isMergedProduct: boolean;
  userId: string;
}): string {
  const lines = [
    `孤儿页（归档类）：节点 ${args.nodeId}${labelPart(args.label)} 磁盘顶层有 ${args.orphans.length} 个未登记页面：${args.orphans.join("、")}。`,
    registeredLine(args.registered),
    `当前展示页：${args.registered.length > 0 ? "见上方登记清单（这些文件都不是展示页）" : "（无登记，见认领类 finding）"}。`,
    `证据路由：${routesFor(args.userId, args.nodeId, args.orphans)}。`,
  ];
  if (args.isMergedProduct) {
    lines.push("注意：该节点是合并产物，第二页可能是内容页而非副本，归档等于隐藏内容，归属/去留必须人工判断后再归档。");
  } else {
    lines.push("下一步：确认均为废弃副本后，用 archive_page 归档（文件移入 archive/ 留底，主页面不动）；复检重跑 A4，该节点差值应为 0。");
  }
  return lines.join("\n");
}

/** 人工类 detail：说清"为什么工具都不碰"，并给出可执行的手册步骤。 */
export function buildManualDetail(args: {
  nodeId: string;
  label?: string;
  files: readonly string[];
  userId: string;
}): string {
  return [
    `孤儿页（需人工）：节点 ${args.nodeId}${labelPart(args.label)} 的展示页文件名不合法：${args.files.join("、")}。`,
    `页面路由只接受 字母/数字/下划线/连字符 + 单个点 + 扩展名（如 ${args.nodeId}.html），含多个点或其它字符的文件名一律 400，所以这个页面通过 URL 根本打不开。`,
    `证据路由：${routesFor(args.userId, args.nodeId, args.files)}。`,
    "下一步（工具故意不接）：把文件改名成合法名（推荐规范名）并同步登记，或改用另一个合法页面做展示页；改名必须在同一次写操作里连登记一起改，否则会留下新的孤儿记录。",
  ].join("\n");
}

/** 组装一条 A4 finding 的公共部分（evidence.extra 里同时给分组结果，便于回执与调试）。 */
function buildFinding(args: {
  level: "warn";
  title: string;
  detail: string;
  nodeId: string;
  diskFile: string;
  userId: string;
  reachable: boolean;
  groups: { adoptFiles: readonly string[]; archiveFiles: readonly string[]; manualFiles: readonly string[] };
  registered: readonly string[];
  displayPage: string | null;
  isMergedProduct: boolean;
  fix: SelfcheckFinding["fix"];
}): SelfcheckFinding {
  return {
    checkId: A4_PROBE_ID,
    level: args.level,
    title: args.title,
    detail: args.detail,
    evidence: {
      nodeId: args.nodeId,
      diskFile: args.diskFile,
      ...(args.reachable ? { route: `/api/pages/${args.userId}/${args.nodeId}/${args.diskFile}` } : {}),
      extra: {
        orphanFiles: [...args.groups.adoptFiles, ...args.groups.archiveFiles, ...args.groups.manualFiles],
        adoptFiles: [...args.groups.adoptFiles],
        archiveFiles: [...args.groups.archiveFiles],
        manualFiles: [...args.groups.manualFiles],
        registeredFiles: [...args.registered],
        displayPage: args.displayPage,
        isMergedProduct: args.isMergedProduct,
      },
    },
    ...(args.fix ? { fix: args.fix } : {}),
  };
}

export async function runA4Probe(ctx: ProbeContext): Promise<SelfcheckFinding[]> {
  const service = new MapService(ctx.dataDir);
  const userDir = path.join(ctx.dataDir, ctx.userId);
  const findings: SelfcheckFinding[] = [];
  for (const nodeId of await listNodeIds(userDir)) {
    let label: string | undefined;
    let registered: string[] = [];
    let boundPrimary: string | null = null;
    try {
      const node = await service.readNode(ctx.userId, nodeId);
      label = node.label;
      registered = [...(node.html_files ?? [])];
      boundPrimary = node.primary_html_file ?? null;
    } catch {
      continue;
    }
    const diskTop = await findHtmlFiles(service.nodeDir(ctx.userId, nodeId));
    const registeredSet = new Set(registered);
    const orphans = diskTop.filter((f) => !registeredSet.has(f));
    if (orphans.length === 0) continue;

    // 展示页判定必须与读侧同源（有效绑定优先，失效/缺席回落派生）——否则会把备份页误判成展示页。
    const displayPage = pickBoundOrDerivedPrimary({ primary_html_file: boundPrimary }, diskTop, nodeId);
    const adoptFiles: string[] = [];
    const archiveFiles: string[] = [];
    const manualFiles: string[] = [];
    for (const f of orphans) {
      const identity = classifyOrphan({ filename: f, displayPage, registeredCount: registered.length });
      if (identity === "adopt") adoptFiles.push(f);
      else if (identity === "archive") archiveFiles.push(f);
      else manualFiles.push(f);
    }
    const isMergedProduct = (MERGED_PRODUCT_NODE_IDS as readonly string[]).includes(nodeId);
    const groups = { adoptFiles, archiveFiles, manualFiles };
    const recheck = {
      probe: A4_PROBE_ID,
      expect: `节点 ${nodeId} 磁盘顶层 html 与 html_files 差值为 0`,
    };

    if (adoptFiles.length > 0) {
      const diskFile = adoptFiles[0];
      findings.push(
        buildFinding({
          level: "warn",
          title: "孤儿页：页面未登记（认领即可，无损）",
          detail: buildAdoptDetail({
            nodeId,
            label,
            adopted: adoptFiles,
            registered,
            displayPage,
            userId: ctx.userId,
          }),
          nodeId,
          diskFile,
          userId: ctx.userId,
          reachable: isReachablePageFilename(diskFile),
          groups,
          registered,
          displayPage,
          isMergedProduct,
          fix: {
            fixability: "A",
            toolHint: {
              tool: A4_ADOPT_TOOL_NAME,
              args: {
                nodeId,
                filenames: [...adoptFiles],
                // 只有在"展示页就在认领清单里"时才允许显式写绑定（认领永不换页）
                ...(adoptFiles.includes(displayPage ?? "") ? { setPrimary: true } : {}),
              },
            },
            recheck,
          },
        }),
      );
    }

    if (archiveFiles.length > 0) {
      const diskFile = archiveFiles[0];
      findings.push(
        buildFinding({
          level: "warn",
          title: "孤儿页：磁盘有多余 html 未登记（归档清理）",
          detail: buildArchiveDetail({ nodeId, label, orphans: archiveFiles, registered, isMergedProduct, userId: ctx.userId }),
          nodeId,
          diskFile,
          userId: ctx.userId,
          reachable: isReachablePageFilename(diskFile),
          groups,
          registered,
          displayPage,
          isMergedProduct,
          fix: {
            fixability: isMergedProduct ? "B" : "A",
            toolHint: {
              tool: A4_ARCHIVE_TOOL_NAME,
              args: { nodeId, filenames: [...archiveFiles] },
            },
            recheck,
          },
        }),
      );
    }

    if (manualFiles.length > 0) {
      const diskFile = manualFiles[0];
      findings.push(
        buildFinding({
          level: "warn",
          title: "孤儿页：展示页文件名非法，需人工改名",
          detail: buildManualDetail({ nodeId, label, files: manualFiles, userId: ctx.userId }),
          nodeId,
          diskFile,
          userId: ctx.userId,
          reachable: isReachablePageFilename(diskFile),
          groups,
          registered,
          displayPage,
          isMergedProduct,
          fix: {
            fixability: "B",
            manualGuide:
              "把非法文件名改成合法名（推荐规范名 {nodeId}.html）并同步登记 html_files / primary_html_file，" +
              "改名与登记必须在同一次操作内完成，否则会留下新的孤儿记录；复检重跑 A4 差值应为 0。",
            recheck,
          },
        }),
      );
    }
  }
  return findings;
}

export const A4_PROBE: SelfcheckProbe = {
  id: A4_PROBE_ID,
  category: "绑定",
  level: "warn",
  title: "页面无节点登记（孤儿页）",
  readOnly: true,
  run: runA4Probe,
};

export function registerA4Probe(): void {
  registerProbe(A4_PROBE);
}
