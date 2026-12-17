/**
 * html-adopt.ts — 「认领页面」的纯规划层（无 fs，与 html-archive.ts 对称）。
 *
 * 认领（adopt）：磁盘顶层有一个**未登记**的 html 文件，把它登记进 `node.json.html_files`。
 * 这是 A4 孤儿页的**无损**修复分支（归档是有损的丢弃分支）：
 * 孤儿页最常见的成因是"该登记没登记"（写入成功但 node.json 没跟上 / 导入复制了文件没登记 /
 * 归档只摘了一半），不是"废弃副本"。默认走无损那一侧。
 *
 * 铁律（与归档的 `PrimaryPageArchiveError` 同构）：
 *  · **认领永不换页**。写绑定只在"被认领文件就是当前展示页"时发生——读侧本来就从磁盘回落
 *    显示它，写绑定只是把这个回落显式化，用户看到的页面一个像素都不变。
 *  · 显式要求 `setPrimary` 而展示页不在认领清单里 ⇒ `refused`（fail-closed，交给调用方拒绝）。
 */

import {
  pickBoundOrDerivedPrimary,
  type BoundPrimaryView,
} from "./html-files.js";
import { isReachablePageFilename } from "./page-filename.js";

/** 单个文件的磁盘/登记状态快照（判定用，不含任何写动作）。 */
export interface AdoptPlan {
  readonly filename: string;
  /** 该文件在**顶层**（只有顶层文件参与派生规则；`archive/` 里的不算）。 */
  readonly onDisk: boolean;
  /** 已经登记过 ⇒ 不是孤儿，认领是 no-op，调用方应拒绝。 */
  readonly alreadyRegistered: boolean;
  /** 文件名能被页面路由服务（否则认领进来也打不开）。 */
  readonly reachableName: boolean;
  /** 是不是**真实展示页**（有效绑定优先，失效/缺席才回落派生规则）。 */
  readonly isDisplayPage: boolean;
}

function displayPageOf(
  files: readonly string[],
  nodeId: string,
  boundPrimary: string | null | undefined,
): string | null {
  const view: BoundPrimaryView = { primary_html_file: boundPrimary ?? null };
  return pickBoundOrDerivedPrimary(view, files, nodeId);
}

/** 判定一个候选文件能不能被认领（纯函数，不抛错；拒绝理由由调用方给文案）。 */
export function planAdopt(args: {
  /** 磁盘顶层 html 文件（`findHtmlFiles` 的结果）。 */
  files: readonly string[];
  nodeId: string;
  filename: string;
  /** 当前 `node.html_files`。 */
  registered: readonly string[];
  /** 当前 `node.primary_html_file`（可空）。 */
  boundPrimary?: string | null;
}): AdoptPlan {
  const display = displayPageOf(args.files, args.nodeId, args.boundPrimary);
  return {
    filename: args.filename,
    onDisk: args.files.includes(args.filename),
    alreadyRegistered: args.registered.includes(args.filename),
    reachableName: isReachablePageFilename(args.filename),
    isDisplayPage: display === args.filename,
  };
}

export interface AdoptBindingDecision {
  /** 是否把 `primary_html_file` 写成 `nextPrimary`。 */
  readonly writeBinding: boolean;
  readonly nextPrimary: string | null;
  /** `setPrimary: true` 但展示页不在认领清单里 ⇒ 调用方必须拒绝（否则就是换页）。 */
  readonly refused: boolean;
}

/**
 * 认领动作对 `primary_html_file` 的影响（纯函数）。
 *
 * `setPrimary` 三态：
 *  · `true`  —— 显式要求把绑定写成展示页；展示页不在认领清单里 ⇒ refused。
 *  · `false` —— 永不写绑定。
 *  · 省略   —— auto：仅当**当前没有有效绑定**、且展示页就在认领清单里时写（修半迁移状态）。
 */
export function planAdoptBinding(args: {
  files: readonly string[];
  nodeId: string;
  /** 本次要认领的文件名。 */
  adopted: readonly string[];
  boundPrimary?: string | null;
  setPrimary?: boolean;
}): AdoptBindingDecision {
  const display = displayPageOf(args.files, args.nodeId, args.boundPrimary);
  const displayAdopted = display !== null && args.adopted.includes(display);
  if (args.setPrimary === true) {
    return displayAdopted
      ? { writeBinding: true, nextPrimary: display, refused: false }
      : { writeBinding: false, nextPrimary: null, refused: true };
  }
  if (args.setPrimary === false) {
    return { writeBinding: false, nextPrimary: null, refused: false };
  }
  const bound = args.boundPrimary;
  const hasValidBound = typeof bound === "string" && bound.length > 0 && args.files.includes(bound);
  if (!hasValidBound && displayAdopted) {
    return { writeBinding: true, nextPrimary: display, refused: false };
  }
  return { writeBinding: false, nextPrimary: null, refused: false };
}

/** 一次认领的结果（按节点聚合：认领是全有或全无的，见 {@link PageAdoptError}）。 */
export interface AdoptPageResult {
  readonly nodeId: string;
  /** 本次成功登记的文件名（去重 + 排序）。 */
  readonly filenames: readonly string[];
  /** 认领后的顶层登记清单。 */
  readonly htmlFiles: readonly string[];
  /** 认领前的展示页（真实规则：绑定优先，回落派生）。 */
  readonly primaryBefore: string | null;
  /** 认领后的展示页——必须与 `primaryBefore` 相等（认领永不换页）。 */
  readonly primaryAfter: string | null;
  /** 是否把 `primary_html_file` 显式写成了展示页。 */
  readonly bindingWritten: boolean;
}

/** 认领被拒绝的原因（路由/工具据此给可执行文案）。 */
export type AdoptRejectReason =
  | "source-missing"
  | "already-registered"
  | "unreachable-name"
  | "primary-not-adopted";

export interface PageAdoptErrorInfo {
  readonly nodeId: string;
  readonly filename: string;
  readonly reason: AdoptRejectReason;
}

/**
 * 认领被拒绝时抛出（默认拒绝，不静默跳过）。
 *
 * 与归档的宽容语义（`archiveHtmlFiles` 对"已归档/源缺失"返回 skipReason 而不抛）不同：
 * 归档要兼容历史迁移脚本，认领是全新入口，**全有或全无**——先全校验再动手，
 * 避免"一半文件登记、一半没登记"的中间态又生出一条新的不一致。
 */
export class PageAdoptError extends Error {
  readonly info: PageAdoptErrorInfo;

  constructor(info: PageAdoptErrorInfo) {
    const why: Record<AdoptRejectReason, string> = {
      "source-missing": "文件不在节点目录顶层",
      "already-registered": "文件已经登记在 html_files 里（不是孤儿，无需认领）",
      "unreachable-name": "文件名不符合页面路由规则（认领后也打不开，请先人工改名）",
      "primary-not-adopted": "展示页不在认领清单里，写绑定会换页（认领不允许换页）",
    };
    super(`拒绝认领「${info.filename}」（节点 ${info.nodeId}）：${why[info.reason]}`);
    this.name = "PageAdoptError";
    this.info = info;
  }
}
