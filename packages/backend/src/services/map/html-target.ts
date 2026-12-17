/** 页面写入目标的**单一事实来源**。
 *
 *  背景（bug：`update_node` 隐式新建页面导致绑定漂移）：
 *  数据模型里没有「节点↔页面绑定」字段，"用户看到哪个页面"是读时派生的
 *  ——`{nodeId}.html` 优先，否则磁盘文件名字母序第一个（`pickPrimaryHtmlFile`）。
 *  而写侧缺省回落 `{nodeId}.html`，于是「更新既有页面」会顺手新建一个规范名文件，
 *  恰好命中读侧最高优先级 ⇒ **用户看到的页面被静默换掉**。
 *
 *  本模块把"这次写入会落到哪个文件、会不会改变用户看到的页面"抽成纯推导，
 *  由三处共用，避免规则漂移：
 *    · `update_node` / `merge_nodes` / `add_intermediate_node`（决定写哪个文件）
 *    · guard（决定拦不拦）
 *    · `MapService.addHtmlFile`（数据层兜底不变量）
 *
 *  注意判定范围：**不是只有写规范名才会抢绑定**。当节点没有规范名文件时，
 *  任何"排序在现有主文件之前"的新文件名同样会成为新的主文件（现网
 *  `test-cases/36` / `tools.test.ts` 的 fraction-exercise vs fraction-intro 即此形态）。
 *  所以判定用的是 `bindingChanges`（写前/写后主文件对比），而不是"是否等于规范名"。
 */
import { normalizeHtmlFileName } from "../../agents/path-guard.js";
import { findHtmlFiles, pickPrimaryHtmlFile } from "./html-files.js";

export interface HtmlWriteTarget {
  /** 本次实际要写入的文件名（含 .html） */
  filename: string;
  /** 磁盘上不存在该文件 ⇒ 本次会新增一个页面文件 */
  isNewFile: boolean;
  /** 写入前用户看到的页面（null = 该节点当前没有页面） */
  currentPrimary: string | null;
  /** 写入后用户看到的页面（null = 写入后仍无页面） */
  nextPrimary: string | null;
  /** 写入是否会改变用户看到的页面。首次建页（currentPrimary === null）不算"改变"。 */
  bindingChanges: boolean;
}

export interface ResolveHtmlWriteTargetOpts {
  nodeDir: string;
  nodeId: string;
  /** 工具参数的 html_filename（可带或不带 .html 后缀）；缺省 = 复用当前主文件 */
  htmlFilename?: string;
  /** 已枚举的磁盘 html 列表（调用方已在手时传入，避免重复 readdir） */
  diskFiles?: string[];
}

/**
 * 推导本次页面写入的目标。
 *
 * 缺省规则（无 html_filename）：**复用当前主文件**，节点无页面时才用 `{nodeId}.html`。
 * 这与"更新页面"这个动作本身的语义一致——更新就更新用户正在看的那个页面；
 * 想新增第二页必须显式传 `html_filename`。
 */
export async function resolveHtmlWriteTarget(
  opts: ResolveHtmlWriteTargetOpts,
): Promise<HtmlWriteTarget> {
  const diskFiles = opts.diskFiles ?? await findHtmlFiles(opts.nodeDir);
  const currentPrimary = pickPrimaryHtmlFile(diskFiles, opts.nodeId);

  const hasExplicitName =
    typeof opts.htmlFilename === "string" && opts.htmlFilename.trim() !== "";
  const filename = hasExplicitName
    ? normalizeHtmlFileName(opts.htmlFilename, opts.nodeId)
    : (currentPrimary ?? `${opts.nodeId}.html`);

  const isNewFile = !diskFiles.includes(filename);
  // 模拟写后状态：磁盘列举是排序过的（findHtmlFiles），新增文件参与字母序
  const nextFiles = isNewFile ? [...diskFiles, filename].sort() : [...diskFiles];
  const nextPrimary = pickPrimaryHtmlFile(nextFiles, opts.nodeId);

  return {
    filename,
    isNewFile,
    currentPrimary,
    nextPrimary,
    bindingChanges:
      currentPrimary !== null && nextPrimary !== null && currentPrimary !== nextPrimary,
  };
}

/**
 * 面向模型/用户的写入结果说明（阶段 4：可观测性）。
 *
 * 本次事故之所以拖了三轮对话，是因为**没有任何一处告诉模型/用户"绑定被换了"**
 * （回执只说"学习页面已更新"）。凡真的新增了页面，回执必须说出新增了哪个文件、
 * 以及"用户看到的页面"有没有变。
 */
export function describeHtmlWriteOutcome(target: HtmlWriteTarget): string {
  if (!target.isNewFile) return `更新页面 ${target.filename}`;
  if (target.currentPrimary === null) {
    return `新增页面 ${target.filename}（该节点此前没有页面）`;
  }
  if (target.bindingChanges) {
    return `新增页面 ${target.filename}；⚠️ 节点显示页面已由 ${target.currentPrimary} 切换为 ${target.nextPrimary}`;
  }
  return `新增页面 ${target.filename}（显示页面仍为 ${target.currentPrimary}）`;
}

export interface BindingChangeInfo {
  nodeId: string;
  /** 写入前用户看到的页面 */
  before: string;
  /** 写入后用户看到的页面 */
  after: string;
}

/** 数据层不变量被违反时抛出：一次写入改变了用户看到的页面，而调用方没有显式声明。 */
export class BindingChangeError extends Error {
  readonly info: BindingChangeInfo;

  constructor(info: BindingChangeInfo) {
    super(
      `写入「${info.after}」会把节点 ${info.nodeId} 的用户可见页面从 ${info.before} 换成 ${info.after}。` +
        `如确需切换，请显式声明 allowBindingChange。`,
    );
    this.name = "BindingChangeError";
    this.info = info;
  }
}
