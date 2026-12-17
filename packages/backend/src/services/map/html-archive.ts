/**
 * html-archive.ts — 页面归档机制（`nodes/{id}/archive/`）的纯 fs helper 与计划函数。
 *
 * 动机（plan/bug追踪/bug-update_node-隐式新建页面导致绑定漂移.md §2.8-C）：
 * "一个节点可以有多个页面"唯一的真实价值是**已分享的旧链接不 404**；但文件留在顶层就会参与
 * "展示页派生规则"（`pickPrimaryHtmlFile`：规范名优先，否则字母序），使"用户看到哪一页"变得隐式、脆弱。
 * 归档 = 把旧页移进 `nodes/{id}/archive/`：**退出派生规则**（`findHtmlFiles` 只扫顶层），
 * 而页面路由的 fallback（`routes/pages.ts`）保证**老 URL 仍 200**。
 *
 * 设计文档：plan/tmp/2026-09-19-html-archive-design.md（§4.1/§4.2/§4.3）
 *
 * 命名决策：**有意不用 `_archive/`**。`_` 前缀在本工程是"系统级、工具不可写"的语义
 * （`_trash`/`_orphan`/`_inbox`），而归档页是**页面路由要主动服务**的用户历史内容——语义相反。
 */
import fse from "fs-extra";
import path from "node:path";
import { pickBoundOrDerivedPrimary, type BoundPrimaryView } from "./html-files.js";

/** 归档子目录名。 */
export const HTML_ARCHIVE_DIR = "archive";

export function archiveDirOf(nodeDir: string): string {
  return path.join(nodeDir, HTML_ARCHIVE_DIR);
}

/** 非递归列出 `archive/` 下的 .html（排序）；目录不存在时返回空数组。 */
export async function findArchivedHtmlFiles(nodeDir: string): Promise<string[]> {
  try {
    const files = await fse.readdir(archiveDirOf(nodeDir));
    return files.filter((f) => f.toLowerCase().endsWith(".html")).sort();
  } catch {
    return [];
  }
}

export async function pathExistsInArchive(nodeDir: string, filename: string): Promise<boolean> {
  return fse.pathExists(path.join(archiveDirOf(nodeDir), filename));
}

/** 归档前预检：把 `filename` 移走之后，用户看到的页面会不会变？ */
export interface ArchivePlan {
  filename: string;
  /** 源文件是否在**顶层**（只有顶层页面才参与派生规则） */
  isTopLevel: boolean;
  /** 源不在顶层，但 `archive/` 里已经有同名文件 ⇒ 幂等 no-op */
  alreadyArchived: boolean;
  currentPrimary: string | null;
  nextPrimary: string | null;
  /** 归档是否会改变"用户看到的页面"（含"归档唯一页面 ⇒ nextPrimary 为 null"） */
  bindingChanges: boolean;
}

/**
 * 纯函数：推导归档后的展示页。
 *
 * ⚠️ **必须按"真实展示页"判定**（`pickBoundOrDerivedPrimary`：有效绑定优先，失效/缺席才回落派生
 * 规则），不能用纯派生规则 `pickPrimaryHtmlFile`——否则"有效绑定 ≠ 派生规则"时守卫会**双向出错**：
 *  · 归档一个与显示页无关的备份 ⇒ 被误判成换页而拒绝（T-U9）；
 *  · 归档真正的显示页 ⇒ 派生规则看不出变化而被放行，用户的页面**静默被换掉**（T-U10）。
 *
 * `boundPrimary` 缺省 `null`（= 无绑定 ⇒ 与派生规则等价），因此老调用点行为不变。
 * `archivedFiles` 只需传 `archive/` 里的文件名（用于 `alreadyArchived` 判定）。
 */
export function planArchive(
  files: readonly string[],
  nodeId: string,
  filename: string,
  archivedFiles: readonly string[] = [],
  boundPrimary: string | null = null,
): ArchivePlan {
  const view: BoundPrimaryView = { primary_html_file: boundPrimary };
  const currentPrimary = pickBoundOrDerivedPrimary(view, files, nodeId);
  const isTopLevel = files.includes(filename);
  const nextPrimary = pickBoundOrDerivedPrimary(
    view,
    files.filter((f) => f !== filename),
    nodeId,
  );
  return {
    filename,
    isTopLevel,
    alreadyArchived: !isTopLevel && archivedFiles.includes(filename),
    currentPrimary,
    nextPrimary,
    bindingChanges: currentPrimary !== nextPrimary,
  };
}

export interface PrimaryPageArchiveInfo {
  nodeId: string;
  filename: string;
  currentPrimary: string | null;
  nextPrimary: string | null;
}

/** 单个页面归档的结果（`MapService.archiveHtmlFile[s]` 的返回项）。 */
export interface ArchivePageResult {
  nodeId: string;
  filename: string;
  /** false = 幂等 no-op（已归档）或源缺失 */
  archived: boolean;
  skipReason?: "already-archived" | "source-missing";
  /** 归档后的**顶层**页面清单 */
  htmlFiles: string[];
  primaryBefore: string | null;
  primaryAfter: string | null;
}

/**
 * 归档会改变"用户看到的页面"时抛出（默认拒绝）。
 *
 * 为什么新开一个错误类而不是复用 `BindingChangeError`：后者的文案是**写侧**口径
 * （"写入「after」会把…，请声明 allowBindingChange"），而归档是**移走**语义，
 * 需要给出不同且可执行的下一步建议（"先把新的展示页写到顶层，再归档它"）。
 */
export class PrimaryPageArchiveError extends Error {
  readonly info: PrimaryPageArchiveInfo;

  constructor(info: PrimaryPageArchiveInfo) {
    const after = info.nextPrimary ?? "（无页面）";
    super(
      `归档「${info.filename}」会把节点 ${info.nodeId} 的显示页从 ${info.currentPrimary ?? "（无页面）"} 换成 ${after}。` +
        `请先把新的展示页写到顶层（update_node + switch_display_page），再归档「${info.currentPrimary ?? info.filename}」；` +
        `或显式声明 allowBindingChange。`,
    );
    this.name = "PrimaryPageArchiveError";
    this.info = info;
  }
}
